import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HubError } from '../../types.js';
import { cleanDetail } from '../activity/clean.js';
import { rawToolResult, type FeatureFactory, type FeatureHost, type TurnContext } from '../feature.js';
import { ASK_TOOL, ASK_WAIT_MS } from './ask.js';
import type { AllowedCommand, CommandRequest } from './types.js';
import { commandWarnings } from './warnings.js';

const PROGRESS_MS = 20_000;
const MAX_COMMAND = 10_000;
const MAX_INPUT = 20_000;
const MAX_NOTE = 1_000;
const MAX_OPEN = 20;
const MAX_LISTED = 200;
const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor']);
/** The hub's own server: its tools are already allowed, and never the owner's. */
const OWN_SERVER = 'mcp__hub-turn__';
const STATUSES = ['pending', 'allowed', 'denied', 'expired'];

type Answer = { allow: true } | { allow: false; message: string };

interface Turn {
  ctx: TurnContext;
  open: Set<string>;
  /** Calls the owner said no to in this turn. */
  refused: Set<string>;
  over: boolean;
}

interface Open {
  turn: Turn;
  key: string;
  settle(answer: Answer): void;
}

interface Row {
  id: string;
  room_id: string;
  message_id: string;
  agent_id: string;
  kind: CommandRequest['kind'];
  command: string;
  why: string | null;
  cwd: string;
  warnings: string;
  status: CommandRequest['status'];
  scope: CommandRequest['scope'];
  note: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

function toRequest(r: Row): CommandRequest {
  return {
    id: r.id,
    roomId: r.room_id,
    messageId: r.message_id,
    agentId: r.agent_id,
    kind: r.kind,
    command: r.command,
    why: r.why,
    cwd: r.cwd,
    warnings: JSON.parse(r.warnings) as CommandRequest['warnings'],
    status: r.status,
    scope: r.scope,
    note: r.note,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
  };
}

const ASK_RULE =
  'In this room you can run commands that need permission: just run the command. The hub shows the owner exactly what you want to run, and waits for the answer, which can take long. Run one command at a time, say in its description what it is for, and prefer simple, separate commands the owner can judge. If the owner says no, do not try to reach the same result another way: say what you could not do.';

/** Commands an agent asks the owner to run. See docs/contract/commands.md. */
export function makeCommands(host: FeatureHost, waitMs = ASK_WAIT_MS, progressMs = PROGRESS_MS): ReturnType<FeatureFactory> {
  host.db.exec(`
    CREATE TABLE IF NOT EXISTS command_requests (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      command TEXT NOT NULL,
      why TEXT,
      cwd TEXT NOT NULL,
      warnings TEXT NOT NULL,
      status TEXT NOT NULL,
      scope TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS command_requests_room ON command_requests(room_id, seq);
  `);
  const now = () => new Date().toISOString();
  // Nothing waits for requests a previous run left open.
  host.db.prepare("UPDATE command_requests SET status = 'expired', decided_at = ? WHERE status = 'pending'").run(now());

  /** Turns that may ask now, by room: a room runs one turn at a time. */
  const turns = new Map<string, Turn>();
  const open = new Map<string, Open>();
  /** Calls allowed in a room, in memory only: they end when the hub restarts. */
  const allowed: (AllowedCommand & { key: string })[] = [];

  const get = (id: string): CommandRequest | null => {
    const r = host.db.prepare('SELECT * FROM command_requests WHERE id = ?').get(id) as Row | undefined;
    return r ? toRequest(r) : null;
  };

  /** Ends an open request, once. Returns false if it was no longer open. */
  const decide = (id: string, status: 'allowed' | 'denied' | 'expired', scope: CommandRequest['scope'], note: string | null, answer: Answer): boolean => {
    const o = open.get(id);
    if (!o) return false;
    open.delete(id);
    o.turn.open.delete(id);
    try {
      const done = host.db.prepare("UPDATE command_requests SET status = ?, scope = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(status, scope, note, now(), id);
      if (!done.changes) answer = { allow: false, message: 'This request is no longer open.' }; // its room is gone
    } catch (err) {
      o.settle({ allow: false, message: 'The hub could not store the answer, so the command does not run.' });
      throw err;
    }
    o.settle(answer);
    const r = get(id);
    if (r) host.emit({ type: 'command-request.updated', request: r }, r.roomId, { appWide: true });
    return true;
  };

  const expireAll = (t: Turn, why: string) => {
    for (const id of [...t.open]) decide(id, 'expired', null, null, { allow: false, message: why });
  };

  /** Why this turn may not ask now, checked for each call and again when the owner answers. */
  const closedReason = (t: Turn): string | null => {
    if (t.over || t.ctx.signal.aborted) return 'This turn is over.';
    try {
      const room = host.room(t.ctx.roomId);
      if (room.commands !== 'ask') return 'The owner turned off asking for commands in this room.';
      if (room.access !== 'edit' && room.projectPath) return 'This room is now read-only.';
      if (!host.agent(t.ctx.agentId)) return 'This agent was deleted.';
      if (host.ownerAway(t.ctx.roomId)) return 'The owner is away, so nobody can answer. Go on without this command.';
      return null;
    } catch {
      return 'This room was deleted.';
    }
  };

  /** Checks one tool call and, if a person must decide, waits for the owner. */
  const ask = async (t: Turn, tool: string, input: Record<string, unknown>, signal: AbortSignal, progress: (m: string) => void): Promise<Answer> => {
    const no = (message: string): Answer => ({ allow: false, message });
    const closed = closedReason(t);
    if (closed) return no(closed);
    let kind: CommandRequest['kind'];
    let command: string;
    if (SHELLS.has(tool)) {
      if (typeof input.command !== 'string' || !input.command.trim()) return no('Only a shell command can be shown to the owner.');
      if (input.dangerouslyDisableSandbox) return no("Commands may not leave the owner's sandbox here. Run it without dangerouslyDisableSandbox.");
      kind = 'command';
      command = input.command;
      if (command.length > MAX_COMMAND) return no(`This command is over ${MAX_COMMAND} characters, too long for the owner to check. Use shorter, separate commands.`);
    } else if (/^mcp__.+__.+$/.test(tool) && !tool.startsWith(OWN_SERVER)) {
      kind = 'app';
      command = `${tool} ${JSON.stringify(input)}`;
      if (command.length > MAX_INPUT) return no('This input is too long for the owner to check. Use less at a time.');
    } else {
      return no(`This room does not allow ${/^[\w-]{1,60}$/.test(tool) ? tool : 'this tool'} here. Files can be changed only inside the room's folder, and only shell commands and the owner's apps can be put to the owner.`);
    }
    // What must be equal for "allow in this room": the tool, the exact text and whether it goes on
    // in the background. An app's text holds its whole input.
    const key = JSON.stringify([tool, command, !!input.run_in_background]);
    const { roomId, agentId, messageId, cwd } = t.ctx;
    if (allowed.some((a) => a.roomId === roomId && a.agentId === agentId && a.cwd === cwd && a.key === key)) return { allow: true };
    if (t.refused.has(key)) return no('The owner already said no to exactly this in this turn. Do not ask again.');
    if (t.open.size >= MAX_OPEN) return no(`There are already ${MAX_OPEN} questions open. Wait for the answers.`);
    if (signal.aborted) return no('The call was cancelled.');

    const id = `cmd_${randomUUID()}`;
    const start = Date.now();
    const r: CommandRequest = {
      id, roomId, messageId, agentId, kind, command, cwd,
      why: cleanDetail(input.description, t.ctx.secrets),
      warnings: kind === 'command' ? commandWarnings(command, cwd) : [],
      status: 'pending', scope: null, note: null,
      createdAt: new Date(start).toISOString(),
      expiresAt: new Date(start + waitMs).toISOString(),
      decidedAt: null,
    };
    return new Promise<Answer>((resolve) => {
      const expire = (why: string) => decide(id, 'expired', null, null, no(why));
      const cancelled = () => void expire('The call was cancelled.');
      const timers = [
        setTimeout(() => expire('The owner did not answer in time. Go on without this command and say what you could not do.'), waitMs),
        setInterval(() => progress('Waiting for the owner'), progressMs),
      ];
      open.set(id, {
        turn: t,
        key,
        settle(answer) {
          clearTimeout(timers[0]);
          clearInterval(timers[1]);
          signal.removeEventListener('abort', cancelled);
          resolve(answer);
        },
      });
      t.open.add(id);
      signal.addEventListener('abort', cancelled, { once: true });
      try {
        host.db
          .prepare(
            'INSERT INTO command_requests (id, room_id, message_id, agent_id, kind, command, why, cwd, warnings, status, scope, note, created_at, expires_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(id, roomId, messageId, agentId, kind, command, r.why, cwd, JSON.stringify(r.warnings), r.status, null, null, r.createdAt, r.expiresAt, null);
      } catch (err) {
        console.error(`Command request: ${(err as Error).message}`);
        const o = open.get(id)!;
        open.delete(id);
        t.open.delete(id);
        o.settle(no('The hub could not show this to the owner.'));
        return;
      }
      host.emit({ type: 'command-request.updated', request: r }, roomId, { appWide: true });
    });
  };

  const forget = (pred: (a: AllowedCommand) => boolean) => {
    for (let i = allowed.length - 1; i >= 0; i--) if (pred(allowed[i]!)) allowed.splice(i, 1);
  };
  const publicAllowed = ({ key: _key, ...a }: (typeof allowed)[number]): AllowedCommand => a;

  return {
    name: 'commands',
    offersCommands: true,

    routes(add) {
      add('GET', '/api/command-requests', ({ url }) => {
        const status = url.searchParams.get('status');
        const roomId = url.searchParams.get('roomId');
        if (status !== null && !STATUSES.includes(status)) throw new HubError(400, 'invalid_request', `status must be one of ${STATUSES.join(', ')}`);
        if (roomId !== null) host.room(roomId);
        const rows = host.db
          .prepare(`SELECT * FROM command_requests WHERE (@status IS NULL OR status = @status) AND (@roomId IS NULL OR room_id = @roomId) ORDER BY seq DESC LIMIT ${MAX_LISTED}`)
          .all({ status, roomId }) as Row[];
        return rows.reverse().map(toRequest);
      });

      add('POST', '/api/command-requests/:id', ({ params, body }) => {
        const { decision } = body;
        if (decision !== 'allow_once' && decision !== 'allow_room' && decision !== 'deny') throw new HubError(400, 'invalid_request', "decision must be 'allow_once', 'allow_room' or 'deny'");
        if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') throw new HubError(400, 'invalid_request', 'note must be text');
        const note = (body.note as string | undefined)?.trim() || null;
        if (note && note.length > MAX_NOTE) throw new HubError(400, 'invalid_request', `note must be at most ${MAX_NOTE} characters`);
        const id = params[0]!;
        const r = get(id);
        if (!r) throw new HubError(404, 'not_found', 'No such request');
        const o = open.get(id);
        // The room may have changed while the card waited.
        const closed = o && closedReason(o.turn);
        if (closed) decide(id, 'expired', null, null, { allow: false, message: closed });
        if (!o || closed) throw new HubError(409, 'already_decided', 'This request was already answered, or it expired');
        if (decision === 'deny') {
          o.turn.refused.add(o.key);
          decide(id, 'denied', null, note, {
            allow: false,
            message: `The owner said no to this. Do not try to reach the same result another way.${note ? ` The owner's note: ${note}` : ''}`,
          });
        } else {
          const room = decision === 'allow_room';
          decide(id, 'allowed', room ? 'room' : 'once', note, { allow: true });
          if (room && !allowed.some((a) => a.roomId === r.roomId && a.agentId === r.agentId && a.cwd === r.cwd && a.key === o.key))
            allowed.push({ id: `alw_${randomUUID()}`, roomId: r.roomId, agentId: r.agentId, kind: r.kind, command: r.command, cwd: r.cwd, createdAt: now(), key: o.key });
        }
        return get(id);
      }, { status: 200 });

      add('GET', '/api/rooms/:id/allowed-commands', ({ params }) => {
        const roomId = host.room(params[0]!).id;
        return allowed.filter((a) => a.roomId === roomId && host.agent(a.agentId)).map(publicAllowed);
      });
      add('DELETE', '/api/rooms/:id/allowed-commands/:commandId', ({ params }) => {
        const roomId = host.room(params[0]!).id;
        const i = allowed.findIndex((a) => a.roomId === roomId && a.id === params[1]);
        if (i < 0) throw new HubError(404, 'not_found', 'No such allowed command');
        allowed.splice(i, 1);
        return null;
      });
    },

    tools: () => [
      {
        name: ASK_TOOL,
        title: 'Ask the owner',
        description: 'Asks the owner to allow a tool call. Claude Code calls it by itself; it runs nothing.',
        inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() },
        // Only the agent whose turn may ask sees it.
        when: (caller) => caller.kind === 'agent' && turns.get(caller.roomId)?.ctx.agentId === caller.agentId,
        async call(args, { caller, signal, progress }) {
          const t = caller.kind === 'agent' ? turns.get(caller.roomId) : undefined;
          const input = args.input as Record<string, unknown>;
          const answer: Answer =
            t && caller.kind === 'agent' && t.ctx.agentId === caller.agentId
              ? await ask(t, args.tool_name as string, input, signal, progress)
              : { allow: false, message: 'This turn cannot ask the owner.' };
          // Claude Code reads one text block. The input goes back exactly as it came.
          const text = JSON.stringify(answer.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: answer.message });
          return rawToolResult({ content: [{ type: 'text', text }] });
        },
      },
    ],

    beforeTurn(ctx) {
      if (ctx.provider !== 'claude' && ctx.provider !== 'mock') return;
      if (ctx.access !== 'edit' || ctx.afk) return;
      const t: Turn = { ctx, open: new Set(), refused: new Set(), over: false };
      if (closedReason(t)) return;
      turns.set(ctx.roomId, t);
      ctx.signal.addEventListener('abort', () => expireAll(t, 'The turn was stopped.'), { once: true });
      return { prompt: [ASK_RULE], input: { askOwner: { waiting: () => t.open.size > 0 } } };
    },

    afterTurn(ctx) {
      const t = turns.get(ctx.roomId);
      if (t?.ctx.messageId !== ctx.messageId) return;
      t.over = true;
      turns.delete(ctx.roomId);
      expireAll(t, 'The turn is over.');
    },

    roomChanged(roomId) {
      const t = turns.get(roomId);
      const closed = t && closedReason(t);
      if (closed) expireAll(t, closed);
      if (host.room(roomId).commands !== 'ask') forget((a) => a.roomId === roomId);
    },

    roomDeleted(roomId) {
      const t = turns.get(roomId);
      if (t) expireAll(t, 'The room was deleted.');
      turns.delete(roomId);
      forget((a) => a.roomId === roomId);
    },

    close() {
      for (const t of turns.values()) expireAll(t, 'The hub is closing.');
      turns.clear();
    },
  };
}

export const commands: FeatureFactory = (host) => makeCommands(host);
