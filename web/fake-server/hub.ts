// In-memory model of the hub for docs/PROTOCOL.md v1.6, phase 1 (no Teams).
// It keeps the contract's rules for rooms, messages, turn-taking, stop, pause and Grok Bots,
// with timings that tests can shorten. Nothing is stored on disk.

import { randomBytes } from 'node:crypto';
import type { Agent, HubEvent, Message, Provider, Room, Task, Usage } from '../src/api/types';
import { buildSeed } from './seed';
import { chunkText, parseMentions, slugifyAgentId, validProjectPath, webhookHostOf } from './util';

export interface HubOptions {
  /** Delay between streamed chunks. Default 60 ms. */
  chunkMs?: number;
  /** Number of chunks in an ordinary streamed reply. Default 6. */
  chunks?: number;
  /** How long `[mock:slow]` streams. Default 30 s, as in the contract. */
  slowMs?: number;
  /** How long a Grok Bot takes to submit its reply. Default 4 s. */
  grokbotDelayMs?: number;
  /** A Grok Bot turn with no reply after this fails. Default 10 minutes. */
  grokbotTimeoutMs?: number;
  /** Agent turns in a row before the room pauses. Default 8. */
  pauseAfter?: number;
  /** Include mock-a and mock-b. Default true. */
  mockAgents?: boolean;
  /** Start with seed data. Default true. */
  seed?: boolean;
  /** Whether the Grok Bot gateway is "on". Default true. */
  gatewayOn?: boolean;
  /** Log sink. Lines never contain keys, webhook URLs or turn tokens. */
  log?: (line: string) => void;
}

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Where an event goes: `room` events reach that room's sockets; `app` events reach every socket. */
export type EventScope = { kind: 'room'; roomId: string } | { kind: 'app'; roomId?: string };
export type HubListener = (e: HubEvent, scope: EventScope) => void;

interface StoredAgent {
  agent: Omit<Agent, 'status' | 'busyRoomIds'> & { baseStatus: 'ready' | 'unavailable' };
}
interface QueueItem {
  agentId: string;
  sourceId: string;
}
interface RunningTurn {
  agentId: string;
  messageId: string;
  ac: AbortController;
  /** Grok Bot turns only; kept in memory and never sent anywhere. */
  token?: string;
}
interface RoomRuntime {
  queue: QueueItem[];
  running: RunningTurn | null;
  turnCount: number;
}

const BUILTIN_PROVIDERS: Provider[] = ['claude', 'gemini', 'grok', 'grokbot', 'gpt'];
const DIRECTIVE = /\[mock:(say|loop|slow|fail)(?:\s+([^\]]*))?\]/;

export class FakeHub {
  readonly opts: Required<Omit<HubOptions, 'log'>> & { log: (line: string) => void };
  private agents = new Map<string, StoredAgent>();
  private usedAgentIds = new Set<string>();
  /** agent id -> webhook URL and key. Never returned, logged or put in events. */
  private webhooks = new Map<string, { url: string; key: string }>();
  private rooms = new Map<string, Room>();
  private runtime = new Map<string, RoomRuntime>();
  private messages = new Map<string, Message[]>();
  private tasks = new Map<string, Task>();
  private usage = new Map<string, Map<string, Usage>>();
  /** turnToken -> live turn. */
  private tokens = new Map<string, { roomId: string; agentId: string; deliver: (text: string) => void }>();
  private grokbotBusy = new Set<string>();
  private listeners = new Set<HubListener>();
  private seq = 0;
  private dropDeltas = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  /** Testing switch: the credential store is down. */
  credentialStoreDown = false;
  readonly startedAt = new Date().toISOString();

  constructor(options: HubOptions = {}) {
    this.opts = {
      chunkMs: 60,
      chunks: 6,
      slowMs: 30_000,
      grokbotDelayMs: 4_000,
      grokbotTimeoutMs: 600_000,
      pauseAfter: 8,
      mockAgents: true,
      seed: true,
      gatewayOn: true,
      // Skip undefined values so unset environment variables keep the defaults.
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
      log: options.log ?? ((line) => console.log(line)),
    };
    if (this.opts.seed) this.loadSeed();
  }

  // ---------------------------------------------------------------- events

  on(l: HubListener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(e: HubEvent, scope: EventScope) {
    for (const l of this.listeners) l(structuredClone(e), scope);
  }
  private emitRoom(roomId: string, e: HubEvent) {
    this.emit(e, { kind: 'room', roomId });
  }
  private emitAgent(id: string) {
    const a = this.agentView(id);
    if (a) this.emit({ type: 'agent.updated', agent: a }, { kind: 'app' });
  }
  private emitRoomUpdated(room: Room) {
    this.emit({ type: 'room.updated', room: structuredClone(room) }, { kind: 'app', roomId: room.id });
  }

  // ---------------------------------------------------------------- seed

  private loadSeed() {
    const s = buildSeed({ mockAgents: this.opts.mockAgents });
    for (const a of s.agents) {
      const { status, busyRoomIds: _b, ...rest } = a;
      this.agents.set(a.id, { agent: { ...rest, baseStatus: status === 'unavailable' ? 'unavailable' : 'ready' } });
      this.usedAgentIds.add(a.id);
    }
    for (const [id, w] of Object.entries(s.webhooks)) this.webhooks.set(id, w);
    for (const r of s.rooms) {
      this.rooms.set(r.id, r);
      this.messages.set(r.id, []);
      this.runtime.set(r.id, { queue: [], running: null, turnCount: s.turnCounts[r.id] ?? 0 });
      this.usage.set(r.id, new Map((s.usage[r.id] ?? []).map((u) => [u.agentId, u])));
    }
    for (const m of s.messages) this.messages.get(m.roomId)?.push(m);
    for (const t of s.tasks) this.tasks.set(t.id, t);
  }

  private nextId(prefix: string) {
    return `${prefix}-${Date.now().toString(36)}-${(++this.seq).toString(36)}`;
  }

  // ---------------------------------------------------------------- agents

  private agentView(id: string): Agent | null {
    const s = this.agents.get(id);
    if (!s) return null;
    const { baseStatus, ...a } = s.agent;
    const busyRoomIds = [...this.runtime.entries()].filter(([, rt]) => rt.running?.agentId === id).map(([rid]) => rid);
    let statusReason = a.statusReason;
    let unavailable = baseStatus === 'unavailable';
    if (a.provider === 'grokbot' && !unavailable) {
      if (this.credentialStoreDown) {
        unavailable = true;
        statusReason = 'The credential store is not available, so the webhook key cannot be read';
      } else if (!this.webhooks.has(id)) {
        unavailable = true;
        statusReason = 'No webhook key is stored for this Grok Bot';
      } else if (!this.opts.gatewayOn) {
        unavailable = true;
        statusReason = 'The Grok Bot gateway is off. Set GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST';
      }
    }
    return {
      ...a,
      status: unavailable ? 'unavailable' : busyRoomIds.length ? 'busy' : 'ready',
      statusReason: unavailable ? statusReason : null,
      busyRoomIds,
      hasWebhookKey: a.provider === 'grokbot' && this.webhooks.has(id),
    };
  }

  listAgents(): Agent[] {
    return [...this.agents.keys()].map((id) => this.agentView(id)!);
  }

  getAgent(id: string): Agent {
    const a = this.agentView(id);
    if (!a) throw new HubError(404, 'not_found', `No agent with id ${id}`);
    return a;
  }

  createAgent(body: Record<string, unknown>): Agent {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) throw new HubError(400, 'invalid_name', 'A name needs 1 to 80 characters');
    const provider = body.provider as Provider;
    if (!BUILTIN_PROVIDERS.includes(provider)) throw new HubError(400, 'invalid_provider', 'Unknown provider');
    const hasHook = body.webhookUrl !== undefined || body.webhookKey !== undefined;
    let host: string | null = null;
    if (provider === 'grokbot') {
      host = webhookHostOf(body.webhookUrl);
      if (!host) throw new HubError(400, 'invalid_webhook', 'The webhook URL must be HTTPS and not a private address');
      if (typeof body.webhookKey !== 'string' || !body.webhookKey)
        throw new HubError(400, 'invalid_webhook', 'A webhook key is required');
      if (this.credentialStoreDown)
        throw new HubError(503, 'credential_store_unavailable', 'The credential store is not available');
    } else if (hasHook) {
      throw new HubError(400, 'invalid_webhook', 'Webhook settings are for Grok Bot agents only');
    }
    const id = slugifyAgentId(name, provider, (x) => this.usedAgentIds.has(x));
    this.usedAgentIds.add(id);
    this.agents.set(id, {
      agent: {
        id,
        name,
        provider,
        model: modelOf(body.model),
        baseStatus: provider === 'gemini' ? 'unavailable' : 'ready',
        statusReason: provider === 'gemini' ? 'Gemini CLI is not installed' : null,
        instructions: typeof body.instructions === 'string' ? body.instructions : '',
        webhookHost: host,
        hasWebhookKey: false,
        teamRoomId: null,
      },
    });
    if (provider === 'grokbot') this.webhooks.set(id, { url: body.webhookUrl as string, key: body.webhookKey as string });
    this.opts.log(`agent created: ${id} (${provider})`);
    this.emitAgent(id);
    return this.getAgent(id);
  }

  updateAgent(id: string, body: Record<string, unknown>): Agent {
    const s = this.agents.get(id);
    if (!s) throw new HubError(404, 'not_found', `No agent with id ${id}`);
    if (s.agent.provider === 'mock') throw new HubError(409, 'builtin_agent', 'Mock agents cannot be edited');
    const next = { ...s.agent };
    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 80) throw new HubError(400, 'invalid_name', 'A name needs 1 to 80 characters');
      next.name = name;
    }
    if (body.model !== undefined) next.model = modelOf(body.model);
    if (body.instructions !== undefined) next.instructions = typeof body.instructions === 'string' ? body.instructions : '';
    let hook: { url: string; key: string } | null = null;
    if (body.webhookUrl !== undefined || body.webhookKey !== undefined) {
      if (next.provider !== 'grokbot') throw new HubError(400, 'invalid_webhook', 'Webhook settings are for Grok Bot agents only');
      const old = this.webhooks.get(id);
      let url = old?.url;
      if (body.webhookUrl !== undefined) {
        const host = webhookHostOf(body.webhookUrl);
        if (!host) throw new HubError(400, 'invalid_webhook', 'The webhook URL must be HTTPS and not a private address');
        url = body.webhookUrl as string;
        next.webhookHost = host;
      }
      let key = old?.key;
      if (body.webhookKey !== undefined) {
        if (typeof body.webhookKey !== 'string' || !body.webhookKey)
          throw new HubError(400, 'invalid_webhook', 'The webhook key cannot be empty');
        if (this.credentialStoreDown)
          throw new HubError(503, 'credential_store_unavailable', 'The credential store is not available');
        key = body.webhookKey;
      }
      if (!url || !key) throw new HubError(400, 'invalid_webhook', 'Both a webhook URL and key are needed');
      hook = { url, key };
    }
    s.agent = next;
    if (hook) this.webhooks.set(id, hook);
    this.opts.log(`agent updated: ${id}`);
    this.emitAgent(id);
    return this.getAgent(id);
  }

  deleteAgent(id: string) {
    const s = this.agents.get(id);
    if (!s) throw new HubError(404, 'not_found', `No agent with id ${id}`);
    if (s.agent.provider === 'mock') throw new HubError(409, 'builtin_agent', 'Mock agents cannot be deleted');
    for (const [roomId, rt] of this.runtime) {
      rt.queue = rt.queue.filter((q) => q.agentId !== id);
      if (rt.running?.agentId === id) this.cancelRunning(roomId, 'stopped');
    }
    for (const room of this.rooms.values()) {
      if (room.agentIds.includes(id)) {
        room.agentIds = room.agentIds.filter((x) => x !== id);
        this.emitRoomUpdated(room);
      }
    }
    for (const t of this.tasks.values()) {
      if (t.assigneeId === id) {
        t.assigneeId = null;
        this.emitRoom(t.roomId, { type: 'task.updated', task: { ...t } });
      }
    }
    this.agents.delete(id);
    this.webhooks.delete(id);
    this.opts.log(`agent deleted: ${id}`);
    this.emit({ type: 'agent.deleted', agentId: id }, { kind: 'app' });
  }

  // ---------------------------------------------------------------- rooms

  listRooms(): Room[] {
    return [...this.rooms.values()].map((r) => structuredClone(r));
  }

  hasRoom(id: string) {
    return this.rooms.has(id);
  }

  private room(id: string): Room {
    const r = this.rooms.get(id);
    if (!r) throw new HubError(404, 'not_found', `No room with id ${id}`);
    return r;
  }

  private checkAgentIds(ids: unknown): string[] {
    if (!Array.isArray(ids) || ids.length === 0) throw new HubError(400, 'invalid_agent', 'A room needs at least one agent');
    const out: string[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !this.agents.has(id)) throw new HubError(400, 'invalid_agent', `Unknown agent ${String(id)}`);
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  private checkAccess(a: unknown): Room['access'] {
    if (a === 'read' || a === 'edit') return a;
    throw new HubError(400, 'invalid_access', 'access must be "read" or "edit"');
  }

  private checkRecall(v: unknown): boolean {
    if (typeof v === 'boolean') return v;
    throw new HubError(400, 'invalid_recall', 'recall must be true or false');
  }

  createRoom(body: Record<string, unknown>): Room {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) throw new HubError(400, 'invalid_name', 'A name needs 1 to 80 characters');
    let projectPath: string | null = null;
    if (body.projectPath !== undefined && body.projectPath !== null && body.projectPath !== '') {
      if (!validProjectPath(body.projectPath))
        throw new HubError(400, 'invalid_project_path', 'The project folder must be an existing absolute folder, not a drive root or system folder');
      projectPath = body.projectPath as string;
    }
    const agentIds = this.checkAgentIds(body.agentIds);
    const access = body.access === undefined ? 'read' : this.checkAccess(body.access);
    const recall = body.recall === undefined ? true : this.checkRecall(body.recall);
    const id = this.nextId('room');
    const room: Room = {
      id,
      name,
      projectPath,
      agentIds,
      paused: false,
      createdAt: new Date().toISOString(),
      access,
      recall,
      shareToGitHub: false,
      team: null,
    };
    this.rooms.set(id, room);
    this.messages.set(id, []);
    this.runtime.set(id, { queue: [], running: null, turnCount: 0 });
    this.usage.set(id, new Map());
    this.opts.log(`room created: ${id}`);
    this.emitRoomUpdated(room);
    return structuredClone(room);
  }

  updateRoom(id: string, body: Record<string, unknown>): Room {
    const room = this.room(id);
    const next = { ...room };
    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 80) throw new HubError(400, 'invalid_name', 'A name needs 1 to 80 characters');
      next.name = name;
    }
    if (body.agentIds !== undefined) next.agentIds = this.checkAgentIds(body.agentIds);
    if (body.access !== undefined) next.access = this.checkAccess(body.access);
    if (body.recall !== undefined) next.recall = this.checkRecall(body.recall);
    const removed = room.agentIds.filter((a) => !next.agentIds.includes(a));
    const rt = this.runtime.get(id)!;
    if (removed.length) {
      rt.queue = rt.queue.filter((q) => !removed.includes(q.agentId));
      if (rt.running && removed.includes(rt.running.agentId)) this.cancelRunning(id, 'stopped');
    }
    Object.assign(room, next);
    this.emitRoomUpdated(room);
    return structuredClone(room);
  }

  deleteRoom(id: string) {
    this.room(id);
    const rt = this.runtime.get(id)!;
    rt.queue = [];
    if (rt.running) this.cancelRunning(id, 'stopped');
    this.rooms.delete(id);
    this.runtime.delete(id);
    this.messages.delete(id);
    this.usage.delete(id);
    for (const [tid, t] of this.tasks) if (t.roomId === id) this.tasks.delete(tid);
    this.opts.log(`room deleted: ${id}`);
    this.emit({ type: 'room.deleted', roomId: id }, { kind: 'app', roomId: id });
  }

  // ---------------------------------------------------------------- messages

  listMessages(roomId: string, q: { before?: string | null; limit?: string | null }): Message[] {
    this.room(roomId);
    let limit = 50;
    if (q.limit !== undefined && q.limit !== null) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HubError(400, 'invalid_limit', 'limit must be 1 to 200');
    }
    const list = this.messages.get(roomId)!;
    let end = list.length;
    if (q.before) {
      end = list.findIndex((m) => m.id === q.before);
      if (end === -1) throw new HubError(400, 'invalid_cursor', 'Unknown message id in before');
    }
    return structuredClone(list.slice(Math.max(0, end - limit), end));
  }

  private findMessage(roomId: string, id: string) {
    return this.messages.get(roomId)?.find((m) => m.id === id);
  }

  private addMessage(
    roomId: string,
    author: Message['author'],
    text: string,
    status: Message['status'],
    extra: Partial<Message> = {},
  ): Message {
    const m: Message = {
      id: this.nextId('msg'),
      roomId,
      author,
      text,
      status,
      error: null,
      replyTo: null,
      createdAt: new Date().toISOString(),
      ...extra,
    };
    this.messages.get(roomId)!.push(m);
    this.emitRoom(roomId, { type: 'message.created', message: { ...m } });
    return m;
  }

  private system(roomId: string, text: string) {
    return this.addMessage(roomId, { kind: 'system', id: null, name: 'Hub' }, text, 'complete');
  }

  private updated(m: Message) {
    this.emitRoom(m.roomId, { type: 'message.updated', message: { ...m } });
  }

  postUserMessage(roomId: string, body: Record<string, unknown>): Message {
    const room = this.room(roomId);
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) throw new HubError(400, 'invalid_text', 'A message needs some text');
    let replyTo: string | null = null;
    if (body.replyTo !== undefined && body.replyTo !== null) {
      if (typeof body.replyTo !== 'string' || !this.findMessage(roomId, body.replyTo))
        throw new HubError(400, 'invalid_reply_to', 'replyTo is not a message in this room');
      replyTo = body.replyTo;
    }
    const rt = this.runtime.get(roomId)!;
    rt.turnCount = 0;
    if (room.paused) {
      room.paused = false;
      this.emitRoomUpdated(room);
    }
    const m = this.addMessage(roomId, { kind: 'user', id: null, name: 'You' }, text, 'complete', { replyTo });
    this.route(roomId, m, null);
    return { ...m };
  }

  /** Work out who a message addresses and queue their turns. */
  private route(roomId: string, m: Message, fromAgentId: string | null) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const rt = this.runtime.get(roomId)!;
    const targets: string[] = [];
    for (const id of parseMentions(m.text)) {
      if (id === 'all') {
        for (const a of room.agentIds) if (a !== fromAgentId && !targets.includes(a)) targets.push(a);
      } else if (id === fromAgentId) {
        // Mentioning yourself does nothing.
      } else if (room.agentIds.includes(id)) {
        if (!targets.includes(id)) targets.push(id);
      } else {
        this.system(roomId, `@${id} is not in this room, so nobody was asked.`);
      }
    }
    if (targets.length === 0 && fromAgentId === null && parseMentions(m.text).length === 0) {
      if (room.agentIds.length === 0) {
        this.system(roomId, 'This room has no agents. Add one to get a reply.');
        return;
      }
      targets.push(room.agentIds[0]);
    }
    if (room.paused) return;
    for (const a of targets) rt.queue.push({ agentId: a, sourceId: m.id });
    this.kick(roomId);
  }

  private later(fn: () => void, ms: number) {
    if (this.closed) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private kick(roomId: string) {
    this.later(() => this.process(roomId), 0);
  }

  private kickAll() {
    for (const id of this.rooms.keys()) this.kick(id);
  }

  private process(roomId: string): void {
    const room = this.rooms.get(roomId);
    const rt = this.runtime.get(roomId);
    if (!room || !rt || rt.running || room.paused || rt.queue.length === 0) return;
    const head = rt.queue[0];
    const agent = this.agentView(head.agentId);
    if (!agent || !room.agentIds.includes(head.agentId)) {
      rt.queue.shift();
      return this.process(roomId);
    }
    if (agent.provider === 'grokbot' && agent.status !== 'unavailable' && this.grokbotBusy.has(agent.id)) return; // waits for the bot
    rt.queue.shift();
    void this.runTurn(roomId, agent, head.sourceId);
  }

  private async runTurn(roomId: string, agent: Agent, sourceId: string) {
    const rt = this.runtime.get(roomId)!;
    const author = { kind: 'agent' as const, id: agent.id, name: agent.name };
    if (agent.status === 'unavailable') {
      this.addMessage(roomId, author, '', 'failed', { error: agent.statusReason ?? 'This agent is unavailable', replyTo: sourceId });
      this.finishTurn(roomId, agent.id, null);
      return;
    }
    const msg = this.addMessage(roomId, author, '', 'streaming', { replyTo: sourceId });
    const ac = new AbortController();
    rt.running = { agentId: agent.id, messageId: msg.id, ac };
    if (agent.provider === 'grokbot') this.grokbotBusy.add(agent.id);
    this.emitAgent(agent.id);
    const source = this.findMessage(roomId, sourceId)?.text ?? '';
    try {
      if (agent.provider === 'grokbot') await this.grokbotTurn(roomId, agent, msg, source, rt.running);
      else await this.streamTurn(roomId, agent, msg, source, ac.signal);
    } catch (err) {
      if (!ac.signal.aborted && msg.status === 'streaming') {
        msg.status = 'failed';
        msg.error = err instanceof Error ? err.message : String(err);
        this.updated(msg);
      }
    }
    if (rt.running?.messageId === msg.id) rt.running = null;
    if (agent.provider === 'grokbot') {
      this.grokbotBusy.delete(agent.id);
      this.kickAll();
    }
    if (this.agents.has(agent.id)) this.emitAgent(agent.id);
    if (!this.rooms.has(roomId)) return;
    this.finishTurn(roomId, agent.id, msg.status === 'complete' ? msg : null);
  }

  /** Count the turn, pause at the limit, otherwise follow hand-offs and run the next turn. */
  private finishTurn(roomId: string, agentId: string, reply: Message | null) {
    const room = this.rooms.get(roomId);
    const rt = this.runtime.get(roomId);
    if (!room || !rt) return;
    rt.turnCount++;
    const u = this.usage.get(roomId)!;
    const prev = u.get(agentId) ?? { agentId, turns: 0, inputTokens: null, outputTokens: null };
    const provider = this.agents.get(agentId)?.agent.provider;
    const reports = provider !== 'grokbot' && provider !== 'gemini';
    const next: Usage = {
      agentId,
      turns: prev.turns + 1,
      inputTokens: reports ? (prev.inputTokens ?? 0) + 800 + (reply?.text.length ?? 0) * 3 : prev.inputTokens,
      outputTokens: reports ? (prev.outputTokens ?? 0) + Math.ceil((reply?.text.length ?? 0) / 4) : prev.outputTokens,
    };
    u.set(agentId, next);
    this.emitRoom(roomId, { type: 'usage.updated', usage: { ...next } });
    if (rt.turnCount >= this.opts.pauseAfter) {
      rt.queue = [];
      room.paused = true;
      this.emitRoomUpdated(room);
      this.system(roomId, `Paused after ${this.opts.pauseAfter} agent turns in a row. Send a message to continue.`);
      return;
    }
    if (reply) this.route(roomId, reply, agentId);
    this.kick(roomId);
  }

  private replyFor(roomId: string, agent: Agent, source: string): { text: string; mode: 'normal' | 'slow' | 'fail' } {
    const d = DIRECTIVE.exec(source);
    const room = this.rooms.get(roomId)!;
    if (d?.[1] === 'say') return { text: d[2] ?? '', mode: 'normal' };
    if (d?.[1] === 'fail') return { text: 'Working on it', mode: 'fail' };
    if (d?.[1] === 'loop') {
      const other =
        agent.provider === 'mock'
          ? agent.id === 'mock-a'
            ? 'mock-b'
            : 'mock-a'
          : room.agentIds.find((a) => a !== agent.id);
      return { text: other ? `@${other} [mock:loop]` : '[mock:loop]', mode: 'normal' };
    }
    if (d?.[1] === 'slow') {
      const lines = Array.from({ length: 30 }, (_, i) => `Step ${i + 1}: still thinking about this, one piece at a time.`);
      return { text: lines.join('\n'), mode: 'slow' };
    }
    if (agent.provider === 'mock') return { text: 'echo: ' + source.replace(/@/g, ''), mode: 'normal' };
    const quote = source.replace(/@/g, '').trim().slice(0, 120);
    return {
      text:
        `**${agent.name}** here. You asked:\n\n> ${quote}\n\n` +
        `Here is how I would approach it in *${room.name}*:\n\n` +
        `1. Read the relevant files${room.projectPath ? ` in \`${room.projectPath}\`` : ''}.\n` +
        `2. Make the smallest change that works.\n3. Run the tests.\n\n` +
        '```ts\n// sketch\nexport function answer() {\n  return 42;\n}\n```',
      mode: 'normal',
    };
  }

  private async streamTurn(roomId: string, agent: Agent, msg: Message, source: string, signal: AbortSignal) {
    const { text, mode } = this.replyFor(roomId, agent, source);
    const pieces = mode === 'slow' ? chunkText(text, 30) : chunkText(text, this.opts.chunks);
    const gap = mode === 'slow' ? Math.max(1, Math.floor(this.opts.slowMs / Math.max(1, pieces.length))) : this.opts.chunkMs;
    for (let i = 0; i < pieces.length; i++) {
      await wait(gap, signal);
      if (signal.aborted) return;
      this.appendDelta(msg, pieces[i]);
      if (mode === 'fail') {
        await wait(gap, signal);
        if (signal.aborted) return;
        msg.status = 'failed';
        msg.error = 'mock failure';
        this.updated(msg);
        return;
      }
    }
    await wait(gap, signal);
    if (signal.aborted) return;
    msg.status = 'complete';
    this.updated(msg);
  }

  private appendDelta(msg: Message, piece: string) {
    const offset = msg.text.length;
    msg.text += piece;
    if (this.dropDeltas > 0) {
      this.dropDeltas--;
      return;
    }
    this.emitRoom(msg.roomId, { type: 'message.delta', messageId: msg.id, offset, text: piece });
  }

  /**
   * A Grok Bot turn: the hub "calls the webhook", then waits for one `submit_reply` with the turn token.
   * The fake bot submits after `grokbotDelayMs`. The whole reply arrives as one delta.
   */
  private grokbotTurn(roomId: string, agent: Agent, msg: Message, source: string, turn: RunningTurn): Promise<void> {
    const token = randomBytes(24).toString('base64url');
    turn.token = token;
    const d = DIRECTIVE.exec(source);
    if (d?.[1] === 'fail') {
      this.opts.log(`grokbot ${agent.id}: webhook returned 500`);
      msg.status = 'failed';
      msg.error = 'The Grok Bot webhook returned an error (500). The hub does not retry automatically.';
      this.updated(msg);
      return Promise.resolve();
    }
    const reply = d?.[1] === 'say' ? d[2] ?? '' : this.grokbotText(roomId, agent, source);
    this.opts.log(`grokbot ${agent.id}: webhook accepted`);
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timeout);
        this.tokens.delete(token);
        turn.ac.signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => done();
      const timeout = setTimeout(() => {
        if (msg.status === 'streaming') {
          msg.status = 'failed';
          msg.error = 'The Grok Bot did not reply within 10 minutes';
          this.updated(msg);
        }
        done();
      }, this.opts.grokbotTimeoutMs);
      turn.ac.signal.addEventListener('abort', onAbort);
      this.tokens.set(token, {
        roomId,
        agentId: agent.id,
        deliver: (text) => {
          this.appendDelta(msg, text);
          msg.status = 'complete';
          this.updated(msg);
          done();
        },
      });
      // The bot works in "Grok's cloud" and submits later. Stop cannot cancel this timer,
      // exactly like the real thing; the hub rejects the late reply instead.
      this.later(() => this.submitReply(token, reply), this.opts.grokbotDelayMs);
    });
  }

  private grokbotText(roomId: string, agent: Agent, source: string) {
    const room = this.rooms.get(roomId);
    return (
      `I looked into this from Grok's cloud.\n\n> ${source.replace(/@/g, '').trim().slice(0, 120)}\n\n` +
      `- Findings are on branch \`grokbot/${agent.id}/notes\`.\n` +
      `- I could not see local changes in ${room?.name ?? 'this room'}, only what is pushed.`
    );
  }

  /** Gateway `submit_reply`. Returns false (tool error `invalid_turn`) for unknown, expired or used tokens. */
  submitReply(token: string, text: string): boolean {
    const t = this.tokens.get(token);
    if (!t) {
      this.opts.log('grokbot reply rejected: invalid_turn');
      return false;
    }
    this.tokens.delete(token);
    t.deliver(text);
    return true;
  }

  // ---------------------------------------------------------------- stop

  stopRoom(roomId: string) {
    this.room(roomId);
    const rt = this.runtime.get(roomId)!;
    rt.queue = [];
    if (rt.running) this.cancelRunning(roomId, 'stopped');
  }

  private cancelRunning(roomId: string, status: 'stopped') {
    const rt = this.runtime.get(roomId);
    const turn = rt?.running;
    if (!rt || !turn) return;
    const msg = this.findMessage(roomId, turn.messageId);
    if (turn.token) {
      this.tokens.delete(turn.token);
      this.opts.log(`grokbot ${turn.agentId}: turn token expired by stop`);
    }
    if (msg && msg.status === 'streaming') {
      msg.status = status;
      this.updated(msg);
    }
    turn.ac.abort();
  }

  // ---------------------------------------------------------------- tasks and usage

  listTasks(roomId: string): Task[] {
    this.room(roomId);
    return [...this.tasks.values()].filter((t) => t.roomId === roomId).map((t) => ({ ...t }));
  }

  createTask(roomId: string, body: Record<string, unknown>): Task {
    this.room(roomId);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) throw new HubError(400, 'invalid_title', 'A task needs a title');
    const assigneeId = this.checkAssignee(body.assigneeId);
    const t: Task = { id: this.nextId('task'), roomId, title, assigneeId, status: 'todo', createdAt: new Date().toISOString() };
    this.tasks.set(t.id, t);
    this.emitRoom(roomId, { type: 'task.updated', task: { ...t } });
    return { ...t };
  }

  updateTask(id: string, body: Record<string, unknown>): Task {
    const t = this.tasks.get(id);
    if (!t) throw new HubError(404, 'not_found', `No task with id ${id}`);
    const next = { ...t };
    if (body.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title) throw new HubError(400, 'invalid_title', 'A task needs a title');
      next.title = title;
    }
    if (body.assigneeId !== undefined) next.assigneeId = this.checkAssignee(body.assigneeId);
    if (body.status !== undefined) {
      if (body.status !== 'todo' && body.status !== 'doing' && body.status !== 'done')
        throw new HubError(400, 'invalid_status', 'status must be todo, doing or done');
      next.status = body.status;
    }
    Object.assign(t, next);
    this.emitRoom(t.roomId, { type: 'task.updated', task: { ...t } });
    return { ...t };
  }

  private checkAssignee(a: unknown): string | null {
    if (a === undefined || a === null) return null;
    if (typeof a !== 'string' || !this.agents.has(a)) throw new HubError(400, 'invalid_agent', `Unknown agent ${String(a)}`);
    return a;
  }

  listUsage(roomId: string): Usage[] {
    const room = this.room(roomId);
    const u = this.usage.get(roomId)!;
    const out = [...u.values()].map((x) => ({ ...x }));
    for (const id of room.agentIds) {
      if (!u.has(id)) {
        const p = this.agents.get(id)?.agent.provider;
        const reports = p !== 'grokbot' && p !== 'gemini';
        out.push({ agentId: id, turns: 0, inputTokens: reports ? 0 : null, outputTokens: reports ? 0 : null });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- testing controls

  /** Skip broadcasting the next `n` deltas (the text still grows), as if frames were lost. */
  loseNextDeltas(n: number) {
    this.dropDeltas = Math.max(0, n);
  }

  setGrokbotDelay(ms: number) {
    this.opts.grokbotDelayMs = Math.max(0, ms);
  }

  setCredentialStoreDown(down: boolean) {
    this.credentialStoreDown = down;
    for (const [id, s] of this.agents) if (s.agent.provider === 'grokbot') this.emitAgent(id);
  }

  /** For tests: whether any turn is running or queued anywhere. */
  idle(): boolean {
    return [...this.runtime.values()].every((rt) => !rt.running && rt.queue.length === 0);
  }

  /** Stop every turn and timer. */
  shutdown() {
    for (const id of this.runtime.keys()) this.stopRoom(id);
    this.tokens.clear();
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

/** `model: null` is the provider default; an empty or blank string counts as null. */
function modelOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new HubError(400, 'invalid_model', 'model must be a string or null');
  return v.trim() ? v.trim() : null;
}

/** Wait `ms`, or less if `signal` aborts. Never rejects. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}
