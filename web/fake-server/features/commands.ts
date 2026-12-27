// Commands that ask the owner first, as docs/ROADMAP.md (feature 2) describes them. Nothing is ever
// run: an allowed command only changes what the agent replies.
//
// In a message:   [mock:ask <command>]   the agent asks to run it (everything up to the last ])
// Controls (POST /__fake/…):
//   command-request  { roomId, agentId?, command, why?, cwd?, kind?, warnings?, expiresInMs? }   a request without a turn
//   command-expire   { id }                 its time runs out now
//   command-restart  {}                     what a restart does: every rule and request is gone, with no event
// To refuse an answer: fail-next { path: '/api/command-requests/', status: 409, code, message }.
import type { CommandRequest } from '../../src/api/types';
import type { AllowedCommand } from '../../src/features/commands/types';
import { HubError } from '../hub';
import type { MakeFakeFeature } from './feature';

const TEN_MINUTES = 10 * 60_000;
const ASK = /\[mock:ask\s([\s\S]*)\]/;

/** Simple checks, as on the real hub: they find some things and miss others. */
function warningsFor(command: string): CommandRequest['warnings'] {
  const out: CommandRequest['warnings'] = [];
  if (/\bgit\s+push\b|\bpublish\b|\bdeploy\b/i.test(command)) out.push('may_publish');
  if (/\b(rm|del|rmdir|Remove-Item)\b/i.test(command)) out.push('deletes');
  if (/\b(npm|pnpm|yarn|pip|winget)\s+(i|install|add)\b/i.test(command)) out.push('installs');
  if (/\b(curl|wget|Invoke-WebRequest)\b|https?:/i.test(command)) out.push('uses_network');
  if (/\.\.[\\/]|[A-Z]:\\/i.test(command)) out.push('outside_folder');
  return out;
}

export const commands: MakeFakeFeature = (hub) => {
  const requests = new Map<string, CommandRequest>();
  const waiters = new Map<string, () => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let rules: AllowedCommand[] = [];
  let seq = 0;

  const room = (id: string) => {
    const r = hub.listRooms().find((x) => x.id === id);
    if (!r) throw new HubError(404, 'not_found', `No room with id ${id}`);
    return r;
  };
  const cwdOf = (roomId: string) => room(roomId).projectPath ?? `C:\\Users\\owner\\tessera\\rooms\\${roomId}`;
  const send = (r: CommandRequest) => hub.emit({ type: 'command-request.updated', request: r }, { kind: 'app', roomId: r.roomId });

  function settle(r: CommandRequest, status: 'allowed' | 'denied' | 'expired', scope: CommandRequest['scope'], note: string | null) {
    if (r.status !== 'pending') return;
    Object.assign(r, { status, scope, note, decidedAt: new Date().toISOString() });
    clearTimeout(timers.get(r.id));
    timers.delete(r.id);
    if (scope === 'room') rules.push({ id: `rule-${++seq}`, roomId: r.roomId, agentId: r.agentId, kind: r.kind, command: r.command, cwd: r.cwd, createdAt: new Date().toISOString() });
    send(r);
    waiters.get(r.id)?.();
    waiters.delete(r.id);
  }

  function ask(p: { roomId: string; messageId: string; agentId: string; command: string } & Partial<CommandRequest>, ms = TEN_MINUTES): CommandRequest {
    const now = Date.now();
    const r: CommandRequest = {
      id: `cmd-${++seq}`,
      kind: 'command',
      why: null,
      cwd: cwdOf(p.roomId),
      warnings: warningsFor(p.command),
      status: 'pending',
      scope: null,
      note: null,
      decidedAt: null,
      ...p,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ms).toISOString(),
    };
    requests.set(r.id, r);
    timers.set(r.id, setTimeout(() => settle(r, 'expired', null, null), ms));
    send(r);
    return r;
  }

  const away = (roomId: string) => {
    const parent = room(roomId).team?.parentRoomId;
    return [roomId, ...(parent ? [parent] : [])].map((id) => hub.listAfk(id).find((s) => s.status === 'running')).find(Boolean);
  };

  function decide(id: string, body: Record<string, unknown>): CommandRequest {
    const r = requests.get(id);
    if (!r) throw new HubError(404, 'not_found', `No command request with id ${id}`);
    const { decision, note } = body;
    if (decision !== 'allow_once' && decision !== 'allow_room' && decision !== 'deny') throw new HubError(400, 'invalid_decision', 'decision must be allow_once, allow_room or deny');
    if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) throw new HubError(400, 'invalid_note', 'A note is text of at most 2000 characters');
    if (r.status !== 'pending') throw new HubError(409, 'already_decided', `This request is already ${r.status}`);
    settle(r, decision === 'deny' ? 'denied' : 'allowed', decision === 'deny' ? null : decision === 'allow_room' ? 'room' : 'once', note?.trim() || null);
    return structuredClone(r);
  }

  const forget = (gone: (r: { roomId: string }) => boolean) => {
    for (const r of [...requests.values()].filter(gone)) {
      clearTimeout(timers.get(r.id));
      timers.delete(r.id);
      requests.delete(r.id);
      waiters.get(r.id)?.();
      waiters.delete(r.id);
    }
    rules = rules.filter((x) => !gone(x));
  };

  return {
    name: 'commands',
    routes: [
      [
        'GET',
        /^\/api\/command-requests$/,
        (_m, _b, q) => {
          const status = q.get('status');
          if (status !== null && !['pending', 'allowed', 'denied', 'expired'].includes(status)) throw new HubError(400, 'invalid_status', 'Unknown status');
          return [200, [...requests.values()].filter((r) => status === null || r.status === status)];
        },
      ],
      ['POST', /^\/api\/command-requests\/([^/]+)$/, (m, b) => [200, decide(decodeURIComponent(m[1]), b)]],
      ['GET', /^\/api\/rooms\/([^/]+)\/allowed-commands$/, (m) => [200, rules.filter((x) => x.roomId === room(decodeURIComponent(m[1])).id)]],
      [
        'DELETE',
        /^\/api\/rooms\/([^/]+)\/allowed-commands\/([^/]+)$/,
        (m) => {
          const [roomId, id] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
          if (!rules.some((x) => x.id === id && x.roomId === roomId)) throw new HubError(404, 'not_found', 'No such allowed command in this room');
          rules = rules.filter((x) => x.id !== id);
          return [204];
        },
      ],
    ],
    controls: [
      [
        'POST',
        /^\/__fake\/command-request$/,
        (_m, b) => {
          const r = room(String(b.roomId ?? ''));
          const p = {
            roomId: r.id,
            messageId: String(b.messageId ?? ''),
            agentId: String(b.agentId ?? r.agentIds[0] ?? ''),
            command: String(b.command ?? 'npm test'),
            ...(b.why === undefined ? {} : { why: b.why as string | null }),
            ...(b.cwd === undefined ? {} : { cwd: String(b.cwd) }),
            ...(b.kind === 'app' ? { kind: 'app' as const } : {}),
            ...(Array.isArray(b.warnings) ? { warnings: b.warnings as CommandRequest['warnings'] } : {}),
          };
          return [200, ask(p, b.expiresInMs === undefined ? undefined : Number(b.expiresInMs))];
        },
      ],
      [
        'POST',
        /^\/__fake\/command-expire$/,
        (_m, b) => {
          const r = requests.get(String(b.id ?? ''));
          if (r) settle(r, 'expired', null, null);
          return [204];
        },
      ],
      ['POST', /^\/__fake\/command-restart$/, () => (forget(() => true), [204])],
    ],
    async beforeReply({ roomId, agent, message, source, signal }) {
      const command = ASK.exec(source)?.[1];
      if (!command) return;
      const session = away(roomId);
      if (session) return session.allowedCommands.includes(command) ? 'It was on the list for away mode, so I ran it.' : 'Away mode allows only its own list of commands, so I did not run it.';
      if (agent.provider === 'gpt') return 'I ran it in my own sandbox, without asking.';
      if (agent.provider === 'grokbot') return 'I work on my own cloud computer and cannot run commands here.';
      if (room(roomId).commands !== 'ask') return 'Commands are off in this room, so I did not run it.';
      const cwd = cwdOf(roomId);
      if (rules.some((x) => x.roomId === roomId && x.agentId === agent.id && x.command === command && x.cwd === cwd)) return 'You allowed this exact command in this room, so I ran it without asking.';
      const r = ask({ roomId, messageId: message.id, agentId: agent.id, command, why: 'I need this to finish what you asked for.' });
      const stopped = () => settle(r, 'expired', null, null);
      if (signal.aborted) stopped();
      signal.addEventListener('abort', stopped);
      if (r.status === 'pending') await new Promise<void>((done) => waiters.set(r.id, done));
      signal.removeEventListener('abort', stopped);
      const note = r.note ? ' I read your note.' : '';
      if (r.status === 'allowed') return `Thank you, I ran it.${note}`;
      if (r.status === 'denied') return `You did not allow it, so I did not run it.${note}`;
      return 'Nobody answered in time, so I did not run it.';
    },
    roomDeleted(roomId) {
      for (const r of requests.values()) if (r.roomId === roomId) settle(r, 'expired', null, null);
      forget((r) => r.roomId === roomId);
    },
    shutdown() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
};
