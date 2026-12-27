// In-memory model of the hub for docs/PROTOCOL.md: phase 1 (v1.6 plus fixes), phase 2 (v1.18:
// teams, approvals with diffs, sign-in, notes, notices, webAccess) and phase 3 (v1.19: AFK mode).
// It keeps the contract's rules for rooms, messages, turn-taking, stop, pause and Grok Bots,
// with timings that tests can shorten. Nothing is stored on disk.

import { randomBytes } from 'node:crypto';
import type { AfkHubReport, AfkReportEntry, AfkSession, Agent, Approval, ApprovalDiff, ApprovalDiffFile, HubEvent, Message, Note, Notice, Provider, Room, Task, Usage } from '../src/api/types';
import { buildSeed } from './seed';
import { EXPIRED_SIGN_IN_CODE } from './seed2';
import { DEFAULT_NAMES, FakeAgentOptions, OPTION_PROVIDERS } from './agentOptions';
import type { OptionProvider } from '../src/api/types';
import { FakeGrokConnection, type ConnectionStart } from './grokbotConnection';
import { FakeGrokPairing } from './grokbotPairing';
import type { FakeFeature, FakeTurn, MakeFakeFeature } from './features/feature';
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
  /** Whether the Grok Bot gateway is "on" at startup. Default true. Ignored when grokbotConnection is set. */
  gatewayOn?: boolean;
  /** Contract v1.19: the Grok Bot connection's state at startup. Default: connected if gatewayOn, else off. */
  grokbotConnection?: ConnectionStart;
  /** How long turning the connection on stays `starting`. Default 4 s. */
  grokbotConnectMs?: number;
  /** Contract v1.20: how long checking the CLIs takes. Default 1500 ms. */
  agentOptionsMs?: number;
  /** Log sink. Lines never contain keys, webhook URLs, turn tokens, sign-in codes or session ids. */
  log?: (line: string) => void;
  /** Phase 2: /api (except health and session) and /ws need a session token. Default false. */
  requireSignIn?: boolean;
  /** How long a sign-in code lasts. Default 5 minutes. */
  signInCodeMs?: number;
  /** Teams working at once; the rest wait. Default 4 (MAX_ACTIVE_TEAMS). */
  maxActiveTeams?: number;
  /** At most one recall_used notice per room in this time. Default 10 minutes. */
  recallNoticeMs?: number;
  /** Phase 3: pause before the lead's next turn in a session, so a session does not spin. Default 2 s. */
  afkTurnGapMs?: number;
  /** Phase 3: the scripted lead calls finish_afk after this many of its turns. Default 6. */
  afkFinishAfter?: number;
  /** v1.21: how long a push stays `pushing` before the hub confirms it (or not). Default 1.5 s. */
  pushMs?: number;
}

/** The fake's reason for a push that failed (the real hub passes Git's own words). */
const PUSH_FAILED_REASON = 'the remote branch has moved, and the hub never force-pushes.';

/** The real hub's words when it cannot tell whether a push landed. */
function pushUnconfirmedReason(commit: string): string {
  return `The remote did not answer in time. The hub could not confirm whether commit ${commit} reached the remote. Check the remote branch for it before asking again.`;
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
const DIRECTIVE = /\[mock:(say|loop|slow|fail|remember|approval|share|afk-note|lesson|finish|idle)(?:\s+([^\]]*))?\]/;
const MAX_NOTES = 100;
const MAX_NOTE_LENGTH = 500;
const MAX_NOTICES = 50;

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
  // Phase 2
  private approvals = new Map<string, Approval>();
  private diffs = new Map<string, ApprovalDiff>();
  /** Pushes that will not be confirmed: by approval id, or '*' for the next push of any kind. */
  private failOnApprove = new Map<string, 'failed' | 'unconfirmed'>();
  /** room id -> notes, oldest first. */
  private notes = new Map<string, Note[]>();
  /** Newest first. */
  private notices: Notice[] = [];
  /** Team rooms whose worktree has uncommitted changes. */
  private uncommitted = new Set<string>();
  /** Sign-in code -> expiry time. Used codes are removed. Never logged. */
  private signInCodes = new Map<string, number>();
  /** Session tokens, in memory only: a restart ends them all. Never logged. */
  private sessions = new Set<string>();
  private recallNoticeAt = new Map<string, number>();
  // Phase 3
  private afk = new Map<string, AfkInternal>();
  private notRepositories = new Set<string>();
  readonly startedAt = new Date().toISOString();
  /** Activity, commands, files and changes: see features/feature.ts. */
  readonly features: FakeFeature[] = [];
  /** Running turns, by the id of their message. */
  private turns = new Map<string, FakeTurn>();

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
      grokbotConnection: options.grokbotConnection ?? (options.gatewayOn === false ? 'off' : 'connected'),
      grokbotConnectMs: 4000,
      agentOptionsMs: 1500,
      requireSignIn: false,
      signInCodeMs: 5 * 60_000,
      maxActiveTeams: 4,
      recallNoticeMs: 10 * 60_000,
      afkTurnGapMs: 2_000,
      afkFinishAfter: 6,
      pushMs: 1_500,
      // Skip undefined values so unset environment variables keep the defaults.
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
      log: options.log ?? ((line) => console.log(line)),
    };
    if (this.opts.seed) this.loadSeed();
    this.agentOptions.control({ refreshMs: this.opts.agentOptionsMs });
    this.grokbot = new FakeGrokConnection({
      start: this.opts.grokbotConnection,
      startMs: this.opts.grokbotConnectMs,
      changed: (connection) => {
        this.emit({ type: 'grokbot.connection', connection }, { kind: 'app' });
        for (const [id, s] of this.agents) if (s.agent.provider === 'grokbot') this.emitAgent(id);
      },
    });
    this.pairing = new FakeGrokPairing({
      connection: () => ({ on: this.grokbot.gatewayOn, serverUrl: this.grokbot.view().serverUrl }),
      createAgent: (b) => this.createAgent(b),
      onInvite: (invite) => this.emit({ type: 'grokbot.invite', invite }, { kind: 'app' }),
      onPending: (pending) => this.emit({ type: 'grokbot.pending', pending }, { kind: 'app' }),
      onPendingDeleted: (id) => this.emit({ type: 'grokbot.pending.deleted', id }, { kind: 'app' }),
    });
  }

  addFeature(make: MakeFakeFeature) {
    this.features.push(make(this));
  }

  /** Contract v1.22: adding a Grok Bot by one message (REST under /api/grokbot/invite and /pending). */
  readonly pairing: FakeGrokPairing;

  /** Contract v1.19: the Grok Bot connection (REST under /api/grokbot/connection). */
  readonly grokbot: FakeGrokConnection;

  /** Contract v1.20: one-button agents (REST under /api/agent-options). */
  readonly agentOptions = new FakeAgentOptions(1500, {
    defaults: (p) => this.defaultsFor(p),
    agentIds: (p) => this.ownAgentsOf(p),
    emit: (options) => this.emit({ type: 'agent-options.updated', options }, { kind: 'app' }),
  });

  private ownAgentsOf(p: OptionProvider): string[] {
    return [...this.agents.values()].filter((s) => s.agent.provider === p && s.agent.teamRoomId === null).map((s) => s.agent.id);
  }

  private defaultsFor(p: OptionProvider): { id: string; name: string; model: string | null } {
    const n = this.ownAgentsOf(p).length;
    const name = n === 0 ? DEFAULT_NAMES[p] : `${DEFAULT_NAMES[p]} ${n + 1}`;
    return { id: slugifyAgentId(name, p, (x) => this.usedAgentIds.has(x)), name, model: null };
  }

  private emitOptions() {
    this.emit({ type: 'agent-options.updated', options: this.agentOptions.list() }, { kind: 'app' });
  }

  // ---------------------------------------------------------------- events

  on(l: HubListener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** For features too: an event to every app-wide socket, and with roomId that room's. */
  emit(e: HubEvent, scope: EventScope) {
    for (const l of this.listeners) l(structuredClone(e), scope);
  }
  /** For features too: an event on one room's sockets. */
  emitRoom(roomId: string, e: HubEvent) {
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
    const p2 = s.phase2;
    for (const a of p2.approvals) this.approvals.set(a.id, a);
    for (const [id, d] of Object.entries(p2.diffs)) this.diffs.set(id, d);
    for (const id of p2.failOnApprove) this.failOnApprove.set(id, 'failed');
    for (const n of p2.notes) {
      if (!this.notes.has(n.roomId)) this.notes.set(n.roomId, []);
      this.notes.get(n.roomId)!.push(n);
    }
    this.notices = p2.notices.slice();
    for (const id of p2.uncommitted) this.uncommitted.add(id);
    for (const [id, n] of Object.entries(p2.teamTurns)) {
      const rt = this.runtime.get(id);
      if (rt) rt.turnCount = n;
    }
    this.signInCodes.set(EXPIRED_SIGN_IN_CODE, Date.now() - 60_000);
    const p3 = s.phase3;
    for (const a of p3.approvals) this.approvals.set(a.id, a);
    for (const n of p3.notes) {
      if (!this.notes.has(n.roomId)) this.notes.set(n.roomId, []);
      this.notes.get(n.roomId)!.push(n);
    }
    for (const list of this.notes.values()) list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    for (const x of p3.sessions) {
      if (!this.rooms.has(x.roomId)) continue;
      const standing = x.status === 'running' && x.publish === 'team-branches' ? [...this.approvals.values()].find((a) => a.roomId === x.roomId && a.standing) : undefined;
      this.afk.set(x.id, { ...x, internal: newInternal(standing?.id ?? null, x.allowedCommands.length) });
    }
    for (const id of p3.notRepositories) this.notRepositories.add(id);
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
      } else if (!this.grokbot.gatewayOn) {
        unavailable = true;
        statusReason = 'The Grok Bot connection is off. Turn it on with Connect Grok Bot on the Agents screen.';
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
    // Contract v1.20: { provider } alone, or { provider, another: true }, uses the hub's defaults.
    const keys = Object.keys(body).filter((k) => body[k] !== undefined);
    if (OPTION_PROVIDERS.includes(body.provider as OptionProvider) && keys.every((k) => k === 'provider' || k === 'another')) {
      const p = body.provider as OptionProvider;
      if (body.another !== undefined && body.another !== true) throw new HubError(400, 'invalid_another', 'another must be true');
      const existing = this.ownAgentsOf(p)[0];
      if (existing && body.another !== true) return this.getAgent(existing);
      const d = this.defaultsFor(p);
      return this.createAgent({ provider: p, name: d.name, model: d.model });
    }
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
    this.emitOptions();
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
    // Contract v1.20: its pending approvals expire, and a team it leads that is not finished stops.
    for (const a of this.approvals.values()) {
      if (a.status === 'pending' && a.agentId === id) {
        a.status = 'expired';
        a.decidedAt = new Date().toISOString();
        this.emitApproval(a);
      }
    }
    for (const room of this.rooms.values()) {
      const t = room.team;
      if (t && t.leadId === id && (t.status === 'working' || t.status === 'waiting' || t.status === 'paused')) {
        const rt = this.runtime.get(room.id);
        if (rt) {
          rt.queue = [];
          if (rt.running) this.cancelRunning(room.id, 'stopped');
        }
        t.status = 'stopped';
        this.emitRoomUpdated(room);
        this.systemIfRoom(t.parentRoomId, `Team ${room.id} was stopped because its lead, ${s.agent.name}, was deleted. Its work so far is kept.`);
      }
    }
    this.agents.delete(id);
    this.webhooks.delete(id);
    this.opts.log(`agent deleted: ${id}`);
    this.emit({ type: 'agent.deleted', agentId: id }, { kind: 'app' });
    this.emitOptions();
    this.promoteWaitingTeams();
  }

  // ---------------------------------------------------------------- rooms

  listRooms(): Room[] {
    return [...this.rooms.values()].map((r) => structuredClone(r));
  }

  hasRoom(id: string) {
    return this.rooms.has(id);
  }

  /** The live room, or 404. */
  room(id: string): Room {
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

  private checkCommands(v: unknown): 'off' | 'ask' {
    if (v !== 'off' && v !== 'ask') throw new HubError(400, 'invalid_request', 'commands must be off or ask');
    return v;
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
      shareToGitHub: body.shareToGitHub === undefined ? false : this.checkBool(body.shareToGitHub, 'shareToGitHub'),
      webAccess: body.webAccess === undefined ? true : this.checkBool(body.webAccess, 'webAccess'),
      commands: body.commands === undefined ? 'off' : this.checkCommands(body.commands),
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
    if (body.shareToGitHub !== undefined) next.shareToGitHub = this.checkBool(body.shareToGitHub, 'shareToGitHub');
    if (body.webAccess !== undefined) next.webAccess = this.checkBool(body.webAccess, 'webAccess');
    if (body.commands !== undefined) next.commands = this.checkCommands(body.commands);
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
    // Deleting a parent deletes its team rooms too, refused if any has uncommitted changes.
    const ids = [...this.teamRoomsOf(id).map((r) => r.id), id];
    const dirty = ids.find((x) => this.uncommitted.has(x));
    if (dirty)
      throw new HubError(409, 'uncommitted_changes', `The team worktree for ${this.rooms.get(dirty)?.name ?? dirty} has uncommitted changes, so nothing was deleted`);
    for (const x of ids) this.deleteOneRoom(x);
  }

  private deleteOneRoom(id: string) {
    const running = this.runningAfkIn(id);
    if (running) this.endAfk(running, 'stopped', 'The owner deleted the room.', { quiet: true, ownerStop: true });
    for (const [sid, x] of this.afk) if (x.roomId === id) this.afk.delete(sid);
    const rt = this.runtime.get(id)!;
    rt.queue = [];
    if (rt.running) this.cancelRunning(id, 'stopped');
    this.expireApprovals([id]);
    const room = this.rooms.get(id)!;
    this.rooms.delete(id);
    this.runtime.delete(id);
    this.messages.delete(id);
    this.usage.delete(id);
    this.notes.delete(id);
    for (const f of this.features) f.roomDeleted?.(id);
    for (const [tid, t] of this.tasks) if (t.roomId === id) this.tasks.delete(tid);
    this.opts.log(`room deleted: ${id}`);
    this.emit({ type: 'room.deleted', roomId: id }, { kind: 'app', roomId: id });
    // Helpers are deleted with their team's room, not when the team finishes.
    for (const [aid, a] of [...this.agents]) {
      if (a.agent.teamRoomId === id) {
        this.agents.delete(aid);
        this.emit({ type: 'agent.deleted', agentId: aid }, { kind: 'app' });
      }
    }
    if (room.team) this.promoteWaitingTeams();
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

  /** The live message. */
  findMessage(roomId: string, id: string) {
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
      files: [],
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
    // Features close what is still open before the message's final state is sent (contract v1.35).
    const turn = this.turns.get(m.id);
    if (turn && m.status !== 'streaming') {
      this.turns.delete(m.id);
      for (const f of this.features) f.afterTurn?.(turn);
    }
    this.emitRoom(m.roomId, { type: 'message.updated', message: { ...m } });
  }

  postUserMessage(roomId: string, body: Record<string, unknown>): Message {
    const room = this.room(roomId);
    const text = typeof body.text === 'string' ? body.text : '';
    const files = this.features.flatMap((f) => f.messageFiles?.(roomId, body) ?? []);
    if (!text.trim() && files.length === 0) throw new HubError(400, 'invalid_text', 'A message needs some text');
    let replyTo: string | null = null;
    if (body.replyTo !== undefined && body.replyTo !== null) {
      if (typeof body.replyTo !== 'string' || !this.findMessage(roomId, body.replyTo))
        throw new HubError(400, 'invalid_reply_to', 'replyTo is not a message in this room');
      replyTo = body.replyTo;
    }
    const rt = this.runtime.get(roomId)!;
    rt.turnCount = 0;
    // A message from the owner continues a team paused at its turn limit.
    if (room.team && room.team.status === 'paused') {
      room.team.status = this.workingTeamCount() < this.opts.maxActiveTeams ? 'working' : 'waiting';
      this.emitRoomUpdated(room);
    }
    if (room.paused) {
      room.paused = false;
      this.emitRoomUpdated(room);
    }
    const m = this.addMessage(roomId, { kind: 'user', id: null, name: 'You' }, text, 'complete', { replyTo, files });
    this.route(roomId, m, null);
    return { ...m };
  }

  /** The agent an unaddressed owner message goes to: the lead during a session, else the first agent. */
  private defaultTarget(room: Room): string | undefined {
    const s = this.runningAfkIn(room.id);
    if (s && room.agentIds.includes(s.leadId)) return s.leadId;
    return room.agentIds[0];
  }

  /** Work out who a message addresses and queue their turns. */
  private route(roomId: string, m: Message, fromAgentId: string | null) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const rt = this.runtime.get(roomId)!;
    const targets: string[] = [];
    const unknownIds: string[] = [];
    for (const id of parseMentions(m.text)) {
      if (id === 'all') {
        for (const a of room.agentIds) if (a !== fromAgentId && !targets.includes(a)) targets.push(a);
      } else if (id === fromAgentId) {
        // Mentioning yourself does nothing.
      } else if (room.agentIds.includes(id)) {
        if (!targets.includes(id)) targets.push(id);
      } else {
        unknownIds.push(id);
      }
    }
    // Mentions in an agent's reply are its own text, so only the count is posted.
    const unknown = unknownIds.length;
    if (unknown) this.system(roomId, fromAgentId === null ? `Not in this room: ${unknownIds.map((u) => '@' + u).join(', ')}. No reply was started for ${unknown > 1 ? 'them' : 'it'}.` : `The last reply mentioned ${unknown === 1 ? 'a name that is' : `${unknown} names that are`} not in this room. No reply was started for ${unknown > 1 ? 'them' : 'it'}.`);
    if (targets.length === 0 && fromAgentId === null && parseMentions(m.text).length === 0) {
      if (room.agentIds.length === 0) {
        this.system(roomId, 'This room has no agents. Add one to get a reply.');
        return;
      }
      targets.push(this.defaultTarget(room)!);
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
    if (room.team && room.team.status !== 'working') return; // waiting, paused, finished or stopped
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
      const failed = this.addMessage(roomId, author, '', 'failed', { error: agent.statusReason ?? 'This agent is unavailable', replyTo: sourceId });
      this.emit({ type: 'turn.ended', roomId, agentId: agent.id, messageId: failed.id, status: 'failed' }, { kind: 'app', roomId });
      this.finishTurn(roomId, agent.id, null);
      return;
    }
    const msg = this.addMessage(roomId, author, '', 'streaming', { replyTo: sourceId });
    const ac = new AbortController();
    rt.running = { agentId: agent.id, messageId: msg.id, ac };
    if (agent.provider === 'grokbot') this.grokbotBusy.add(agent.id);
    this.emitAgent(agent.id);
    const source = this.findMessage(roomId, sourceId)?.text ?? '';
    const turn: FakeTurn = { roomId, agent, message: msg, source, signal: ac.signal, wait: (ms) => wait(ms, ac.signal) };
    this.turns.set(msg.id, turn);
    try {
      let reply: string | undefined;
      for (const f of this.features) reply = (await f.beforeReply?.(turn)) || reply;
      if (ac.signal.aborted) {
        // Stopped while a feature was at work.
      } else if (agent.provider === 'grokbot') await this.grokbotTurn(roomId, agent, msg, source, rt.running, reply);
      else await this.streamTurn(roomId, agent, msg, source, ac.signal, reply);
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
    if (msg.status !== 'streaming') this.emit({ type: 'turn.ended', roomId, agentId: agent.id, messageId: msg.id, status: msg.status }, { kind: 'app', roomId });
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
    const session = this.sessionFor(roomId);
    if (session) {
      this.countAfkTurn(session, agentId);
      if (session.roomId === roomId) {
        // No 8-turn pause in a session's room; it ends only as finished, stopped, stuck or limit.
        rt.turnCount = 0;
        session.internal.failedInRow = reply ? 0 : session.internal.failedInRow + 1;
        if (session.internal.failedInRow >= 5) {
          this.endAfk(session, 'stuck', '5 turns in a row failed in the session’s room.');
          return;
        }
        if (reply) this.route(roomId, reply, agentId);
        if (session.status === 'running' && rt.queue.length === 0 && !rt.running && !session.internal.idle) {
          // When a turn ends with nothing queued, the lead gets the next turn.
          const lead = session.leadId;
          const src = reply?.id ?? this.messages.get(roomId)!.at(-1)?.id ?? '';
          this.later(() => {
            if (session.status !== 'running' || rt.running || rt.queue.length || !this.rooms.has(roomId)) return;
            if (session.restingAgents.some((r) => r.agentId === lead)) return;
            rt.queue.push({ agentId: lead, sourceId: src });
            this.kick(roomId);
          }, this.opts.afkTurnGapMs);
        }
        this.kick(roomId);
        return;
      }
    }
    if (room.team) {
      // A team's turnLimit replaces the 8-turn pause.
      if (rt.turnCount >= room.team.turnLimit && room.team.status === 'working') {
        rt.queue = [];
        room.team.status = 'paused';
        this.emitRoomUpdated(room);
        this.system(roomId, `Paused after ${room.team.turnLimit} turns, the team turn limit. Send a message here to continue.`);
        // Team names are written by agents, so system messages give the team room id instead.
        this.systemIfRoom(room.team.parentRoomId, `Team ${room.id} paused after its turn limit, without finishing. Open it and post a message there to continue.`);
        this.promoteWaitingTeams();
        return;
      }
    } else if (rt.turnCount >= this.opts.pauseAfter) {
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
    if (d?.[1] === 'remember') return { text: this.agentRemember(roomId, agent, d[2] ?? ''), mode: 'normal' };
    if (d?.[1] === 'approval') return { text: this.agentRequestApproval(roomId, agent, d[2] ?? ''), mode: 'normal' };
    if (d?.[1] === 'share') return { text: this.agentShareBranch(roomId, agent, d[2] ?? ''), mode: 'normal' };
    if (d?.[1] === 'fail') return { text: 'Working on it', mode: 'fail' };
    if (d?.[1] === 'afk-note') {
      const [kind, ...rest] = (d[2] ?? '').split(' ');
      return { text: this.agentAfkNote(roomId, agent, kind, rest.join(' ')), mode: 'normal' };
    }
    if (d?.[1] === 'lesson') return { text: this.agentLesson(roomId, agent, d[2] ?? ''), mode: 'normal' };
    if (d?.[1] === 'finish') return { text: this.agentFinish(roomId, agent, d[2] ?? 'Done.'), mode: 'normal' };
    if (d?.[1] === 'idle') {
      const sess = this.runningAfkIn(roomId);
      if (sess) sess.internal.idle = true;
      return { text: 'I will wait here; nothing more to do until someone writes.', mode: 'normal' };
    }
    const afkSession = this.runningAfkIn(roomId);
    if (afkSession && afkSession.leadId === agent.id && !d) return { text: this.scriptedLead(afkSession, agent), mode: 'normal' };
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

  private async streamTurn(roomId: string, agent: Agent, msg: Message, source: string, signal: AbortSignal, reply?: string) {
    const { text, mode } = reply === undefined ? this.replyFor(roomId, agent, source) : { text: reply, mode: 'normal' as const };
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
  private grokbotTurn(roomId: string, agent: Agent, msg: Message, source: string, turn: RunningTurn, text?: string): Promise<void> {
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
    const reply = text ?? (d?.[1] === 'say' ? d[2] ?? '' : this.grokbotText(roomId, agent, source));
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
    const room = this.room(roomId);
    // The owner's stop of a session's room stops the session first, so its report lists the cancelled turns.
    const session = this.runningAfkIn(roomId);
    if (session) this.endAfk(session, 'stopped', 'The owner stopped the room.', { ownerStop: true });
    const rt = this.runtime.get(roomId)!;
    rt.queue = [];
    if (rt.running) this.cancelRunning(roomId, 'stopped');
    // Approvals expire when the room is stopped; stopping a room also stops the teams it started.
    this.expireApprovals([roomId]);
    if (room.team && (room.team.status === 'working' || room.team.status === 'waiting' || room.team.status === 'paused')) {
      room.team.status = 'stopped';
      this.emitRoomUpdated(room);
      this.systemIfRoom(room.team.parentRoomId, `Team ${room.id} was stopped before it finished.`);
      this.promoteWaitingTeams();
    }
    for (const t of this.teamRoomsOf(roomId)) this.stopRoom(t.id);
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

  // ================================================================ phase 2

  private checkBool(v: unknown, name: string): boolean {
    if (typeof v !== 'boolean') throw new HubError(400, 'invalid_' + name, `${name} must be true or false`);
    return v;
  }

  private systemIfRoom(roomId: string, text: string) {
    if (this.rooms.has(roomId)) this.system(roomId, text);
  }

  // ---------------------------------------------------------------- sign-in

  /** A new single-use code, valid for signInCodeMs. `notify`: as if made by the server/ command. */
  createSignInCode(notify = false): string {
    const code = randomBytes(24).toString('base64url');
    this.signInCodes.set(code, Date.now() + this.opts.signInCodeMs);
    if (notify) this.addNotice('sign_in_link_created', 'A new sign-in link was created from the terminal.');
    return code;
  }

  /** POST /api/session. Returns a new session id. Unknown, used and expired codes all give the same error. */
  exchangeSignInCode(code: unknown): string {
    const expires = typeof code === 'string' ? this.signInCodes.get(code) : undefined;
    if (typeof code === 'string') this.signInCodes.delete(code);
    if (expires === undefined || expires < Date.now())
      throw new HubError(401, 'invalid_code', 'This sign-in link is not valid. Open a new one from the hub.');
    const session = randomBytes(32).toString('base64url');
    this.sessions.add(session);
    this.opts.log('signed in');
    this.addNotice('sign_in', 'A browser signed in to the hub.');
    return session;
  }

  hasSession(id: string | undefined): boolean {
    return !!id && this.sessions.has(id);
  }

  signOutAll() {
    const ended = [...this.sessions];
    this.sessions.clear();
    for (const s of ended) this.sessionEnded?.(s);
  }

  /** DELETE /api/session: ends one session. */
  signOut(id: string | undefined) {
    if (id && this.sessions.delete(id)) this.sessionEnded?.(id);
  }

  /** Set by the server: closes that session's sockets with 4401. */
  sessionEnded: ((id: string) => void) | null = null;

  // ---------------------------------------------------------------- notices

  listNotices(): Notice[] {
    return this.notices.map((n) => ({ ...n }));
  }

  addNotice(kind: Notice['kind'], text: string): Notice {
    const n: Notice = { id: this.nextId('notice'), kind, text, createdAt: new Date().toISOString() };
    this.notices.unshift(n);
    this.notices.length = Math.min(this.notices.length, MAX_NOTICES);
    this.emit({ type: 'notice', notice: { ...n } }, { kind: 'app' });
    return n;
  }

  /**
   * A Grok Bot used `recall` on this room outside a turn. Works only with recall on and a grokbot in
   * the room; otherwise the same error as a missing room. Notices at most once per room per recallNoticeMs.
   */
  recallUsed(roomId: string): { notice: boolean } {
    const room = this.rooms.get(roomId) as (Room & { recall?: boolean }) | undefined;
    const hasBot = room?.agentIds.some((a) => this.agents.get(a)?.agent.provider === 'grokbot');
    if (!room || room.recall === false || !hasBot) throw new HubError(404, 'not_found', 'No room with that name');
    const last = this.recallNoticeAt.get(roomId);
    if (last !== undefined && Date.now() - last < this.opts.recallNoticeMs) return { notice: false };
    this.recallNoticeAt.set(roomId, Date.now());
    this.addNotice('recall_used', `A Grok Bot used recall to read "${room.name}".`);
    return { notice: true };
  }

  // ---------------------------------------------------------------- approvals

  listApprovals(status: string | null): Approval[] {
    const ok = ['pending', 'pushing', 'approved', 'rejected', 'expired', 'failed'];
    if (status !== null && !ok.includes(status)) throw new HubError(400, 'invalid_status', 'Unknown approval status');
    return [...this.approvals.values()]
      .filter((a) => status === null || a.status === status)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .map((a) => structuredClone(a));
  }

  approvalDiff(id: string): ApprovalDiff {
    const a = this.approvals.get(id);
    if (!a) throw new HubError(404, 'not_found', `No approval with id ${id}`);
    const d = this.diffs.get(id);
    if (!a.push || !d) throw new HubError(404, 'no_diff', 'This approval has no push, so there is no diff');
    return structuredClone(d);
  }

  private emitApproval(a: Approval) {
    this.emit({ type: 'approval.updated', approval: structuredClone(a) }, { kind: 'app', roomId: a.roomId });
  }

  /**
   * As on the real hub (v1.21): approving a push makes it `pushing` at once (sent as approval.updated),
   * and the answer comes only after the push: `approved` once confirmed, or `failed` with the reason
   * after the owner's note. Approvals that are not pushes go straight to `approved`.
   */
  async decideApproval(id: string, body: Record<string, unknown>): Promise<Approval> {
    const a = this.approvals.get(id);
    if (!a) throw new HubError(404, 'not_found', `No approval with id ${id}`);
    if (body.decision !== 'approve' && body.decision !== 'reject')
      throw new HubError(400, 'invalid_decision', 'decision must be "approve" or "reject"');
    let note: string | null = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== 'string' || body.note.length > 2000) throw new HubError(400, 'invalid_note', 'note must be text up to 2000 characters');
      note = body.note.trim() || null;
    }
    if (a.status !== 'pending') throw new HubError(409, 'already_decided', `This approval is already ${a.status}`);
    a.decidedAt = new Date().toISOString();
    a.note = note;
    a.status = body.decision === 'reject' ? 'rejected' : a.push ? 'pushing' : 'approved';
    this.opts.log(`approval ${id} ${a.status}`);
    this.emitApproval(a);
    let failure: string | null = null;
    let unconfirmed = false;
    if (a.status === 'pushing') {
      await this.pause(this.opts.pushMs);
      const how = this.takePushFailure(id);
      if (how) {
        unconfirmed = how === 'unconfirmed';
        failure = unconfirmed ? pushUnconfirmedReason(a.push!.commit) : PUSH_FAILED_REASON;
        a.status = 'failed';
        a.note = `${note ? `${note}\n\n` : ''}${unconfirmed ? 'Push not confirmed' : 'Push failed'}: ${failure}`;
      } else a.status = 'approved';
      this.opts.log(`approval ${id} ${a.status}`);
      this.emitApproval(a);
    }
    this.afterDecision(a, failure, unconfirmed);
    return structuredClone(a);
  }

  /** The real hub's words after a decision, and the agent's turn with them. */
  private afterDecision(a: Approval, failure: string | null, unconfirmed: boolean) {
    const room = this.rooms.get(a.roomId);
    if (!room) return;
    const verb = a.status === 'approved' || a.status === 'failed' ? 'approved' : 'rejected';
    const tail = a.status !== 'failed' ? '' : unconfirmed ? ', but the hub could not confirm whether the push reached the remote' : ', but the push failed';
    const lines = [`The owner ${verb} request ${a.id} from ${this.sysName(a.agentId)}${tail}.`];
    if (a.push && a.status === 'approved') lines.push(`The hub pushed commit ${a.push.commit} to the branch of team ${a.roomId}.`);
    if (failure) lines.push(`Reason: ${failure}`);
    const note = failure ? null : a.note;
    if (note) lines.push(`The owner's note: ${note}`);
    const m = this.system(a.roomId, lines.join(' '));
    if (room.agentIds.includes(a.agentId) && !room.paused) {
      this.runtime.get(a.roomId)!.queue.push({ agentId: a.agentId, sourceId: m.id });
      this.kick(a.roomId);
    }
  }

  /** As the real hub names an agent in system messages: a helper's name quoted and labelled. */
  private sysName(agentId: string): string {
    const a = this.agents.get(agentId)?.agent;
    if (!a) return agentId;
    return a.teamRoomId ? `the helper named \u201C${a.name.replace(/[\u201C\u201D"]/g, "'")}\u201D` : a.name;
  }

  private takePushFailure(id: string): 'failed' | 'unconfirmed' | null {
    const how = this.failOnApprove.get(id) ?? this.failOnApprove.get('*') ?? null;
    this.failOnApprove.delete(id);
    if (!this.failOnApprove.has(id)) this.failOnApprove.delete('*');
    return how;
  }

  /** /__fake/fail-push: the next push of `approvalId` (or of any request, '*') is not confirmed. */
  failPush(approvalId: string, how: 'failed' | 'unconfirmed') {
    this.failOnApprove.set(approvalId || '*', how);
    return { ok: true as const };
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.closed) return resolve();
      const t = setTimeout(() => {
        this.timers.delete(t);
        resolve();
      }, ms);
      this.timers.add(t);
    });
  }

  /** request_approval (and a Grok Bot's approvalRequest). One pending per agent per room. */
  requestApproval(roomId: string, agentId: string, input: { title: string; details: string; push?: Approval['push']; diff?: Omit<ApprovalDiff, 'approvalId'> }): Approval {
    this.room(roomId);
    if (!this.agents.has(agentId)) throw new HubError(400, 'invalid_agent', `Unknown agent ${agentId}`);
    const sess = this.sessionFor(roomId);
    if (sess) {
      const rooms = [sess.roomId, ...this.teamRoomsOf(sess.roomId).map((r) => r.id)];
      const pending = [...this.approvals.values()].filter((a) => rooms.includes(a.roomId) && a.agentId === agentId && a.status === 'pending').length;
      if (pending >= MAX_AFK_PENDING) {
        sess.internal.held.push({ agentId, roomId, title: (input.title || 'Publish something').slice(0, 200), at: new Date().toISOString() });
        throw new HubError(409, 'approval_limit', `This agent already has ${MAX_AFK_PENDING} pending approvals in this session; the request is listed in the report`);
      }
    } else {
      const open = [...this.approvals.values()].find((a) => a.roomId === roomId && a.agentId === agentId && a.status === 'pending');
      if (open) throw new HubError(409, 'approval_pending', 'This agent already has a pending approval in this room');
    }
    const title = (input.title || 'Publish something').slice(0, 200);
    const a: Approval = {
      id: this.nextId('appr'),
      roomId,
      agentId,
      title,
      details: input.details ?? '',
      push: input.push ?? null,
      status: 'pending',
      note: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
      standing: false,
      coveredBy: null,
    };
    this.approvals.set(a.id, a);
    if (input.diff && a.push) this.diffs.set(a.id, { approvalId: a.id, ...input.diff });
    this.emitApproval(a);
    // The title is the agent's own text, so it stays out of the system message.
    this.systemIfRoom(roomId, `${this.agents.get(agentId)?.agent.name ?? agentId} asked the owner for an approval (${a.id}). The request is in the Approvals list.`);
    return structuredClone(a);
  }

  /** share_branch: commit the team worktree and ask to push it. */
  shareBranch(roomId: string, agentId: string, message: string): Approval {
    const room = this.room(roomId);
    const sessionHere = this.runningAfkIn(roomId);
    const branch = sessionHere ? sessionHere.branch : room.team?.branch;
    if ((!room.team && !sessionHere) || !branch || room.access !== 'edit' || !room.shareToGitHub)
      throw new HubError(400, 'share_not_allowed', 'share_branch needs a team room with its own branch, edit access and shareToGitHub on');
    const files: ApprovalDiffFile[] = [
      { path: 'src/feature.ts', oldPath: null, status: 'modified', additions: 12, deletions: 3, binary: false },
      { path: 'src/feature.test.ts', oldPath: null, status: 'added', additions: 25, deletions: 0, binary: false },
    ];
    const commit = randomBytes(20).toString('hex');
    const remote = 'https://github.com/owner/project.git';
    const a = this.requestApproval(roomId, agentId, {
      title: `Push \`${branch}\``,
      details: message || 'Committed the team worktree.',
      push: { remote, branch, commit, files: files.map((f) => f.path) },
      diff: {
        remote,
        branch,
        base: null,
        commit,
        files,
        patch: files.map((f) => `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n@@ -1 +1 @@\n-old\n+new\n`).join(''),
        truncated: false,
      },
    });
    const sess = this.sessionFor(roomId);
    if (sess) sess.internal.commits.push({ hash: commit, author: this.agents.get(agentId)?.agent.name ?? agentId, subject: message || 'Committed the worktree.', files: files.map((f) => f.path) });
    const where = room.team ? `team ${roomId}` : `AFK session ${sess?.id ?? ''}`.trim();
    const n = files.length;
    if (sess?.publish === 'team-branches' && sess.internal.standingId) {
      // As on the real hub: covered by the standing approval, it is created `pushing`, its note names
      // the standing approval, and it becomes `approved` once the push is confirmed, or `failed`.
      const standing = sess.internal.standingId;
      const stored = this.approvals.get(a.id)!;
      stored.status = 'pushing';
      stored.decidedAt = stored.createdAt;
      stored.note = `Approved in advance by the AFK session's standing approval ${standing}`;
      stored.coveredBy = standing;
      this.emitApproval(stored);
      this.later(() => {
        if (stored.status !== 'pushing') return;
        if (sess.status !== 'running') {
          // v1.25: after the session ended (the owner's Stop included) no new push starts under it.
          stored.status = 'failed';
          stored.note = `${stored.note}\n\nNot pushed: the AFK session ended before the push started, so its standing approval no longer covered it. Nothing was sent.`;
          this.emitApproval(stored);
          this.systemIfRoom(roomId, `Committed ${commit.slice(0, 12)} on the branch of ${where}, but the AFK session ended before the push started, so nothing was pushed. Request ${stored.id} in the Approvals list says so.`);
          return;
        }
        const how = this.takePushFailure(stored.id);
        if (!how) {
          stored.status = 'approved';
          this.emitApproval(stored);
          this.systemIfRoom(roomId, `Committed ${commit.slice(0, 12)} on the branch of ${where} (${n} file${n === 1 ? '' : 's'}) and pushed it under the AFK session's standing approval ${standing}. Request ${stored.id} in the Approvals list has the hub's own file list.`);
          return;
        }
        const unconfirmed = how === 'unconfirmed';
        stored.status = 'failed';
        stored.note = `${stored.note}\n\n${unconfirmed ? 'Push not confirmed' : 'Push failed'}: ${unconfirmed ? pushUnconfirmedReason(commit) : PUSH_FAILED_REASON}`;
        this.emitApproval(stored);
        this.systemIfRoom(
          roomId,
          unconfirmed
            ? `Committed ${commit.slice(0, 12)} on the branch of ${where}, but the hub could not confirm whether the push under the standing approval reached the remote. Check the remote branch before asking again. Request ${stored.id} in the Approvals list has the reason.`
            : `Committed ${commit.slice(0, 12)} on the branch of ${where}, but the push under the standing approval failed. Request ${stored.id} in the Approvals list has the reason.`,
        );
      }, this.opts.pushMs);
      return structuredClone(stored);
    }
    this.system(roomId, `Committed ${commit.slice(0, 12)} on the branch of ${where} (${n} file${n === 1 ? '' : 's'}). The request in the Approvals list has the hub's own file list and diff.`);
    return a;
  }

  private expireApprovals(roomIds: string[]) {
    for (const a of this.approvals.values()) {
      if (a.status === 'pending' && roomIds.includes(a.roomId)) {
        a.status = 'expired';
        a.decidedAt = new Date().toISOString();
        this.emitApproval(a);
      }
    }
  }

  private agentRequestApproval(roomId: string, agent: Agent, title: string): string {
    try {
      this.requestApproval(roomId, agent.id, { title: title || 'Publish the release', details: `${agent.name} asks to publish: ${title}` });
      return `I asked the owner to approve: ${title}. I will wait for the decision.`;
    } catch (e) {
      return `I could not ask for approval: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private agentShareBranch(roomId: string, agent: Agent, message: string): string {
    try {
      const a = this.shareBranch(roomId, agent.id, message);
      return `I committed the work and asked the owner to approve pushing \`${a.push!.branch}\`.`;
    } catch (e) {
      return `I could not share the branch: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // ---------------------------------------------------------------- notes

  listNotes(roomId: string): Note[] {
    this.room(roomId);
    return (this.notes.get(roomId) ?? []).map((n) => structuredClone(n));
  }

  private findNote(id: string): Note {
    for (const list of this.notes.values()) {
      const n = list.find((x) => x.id === id);
      if (n) return n;
    }
    throw new HubError(404, 'not_found', `No note with id ${id}`);
  }

  private checkNoteText(text: unknown): string {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || t.length > MAX_NOTE_LENGTH) throw new HubError(400, 'invalid_text', `A note needs 1 to ${MAX_NOTE_LENGTH} characters`);
    return t;
  }

  /** remember { roomId, text }. notes_full at 100; none is removed silently. */
  remember(roomId: string, author: Note['author'], text: unknown): Note {
    this.room(roomId);
    const t = this.checkNoteText(text);
    const list = this.notes.get(roomId) ?? [];
    if (list.filter((n) => !n.lesson).length >= MAX_NOTES) throw new HubError(409, 'notes_full', `This room already has ${MAX_NOTES} notes. The owner can delete some.`);
    const n: Note = { id: this.nextId('note'), roomId, author, text: t, createdAt: new Date().toISOString(), updatedAt: null };
    list.push(n);
    this.notes.set(roomId, list);
    this.emitRoom(roomId, { type: 'note.updated', note: { ...n, author: { ...n.author } } });
    return structuredClone(n);
  }

  updateNote(id: string, body: Record<string, unknown>): Note {
    const n = this.findNote(id);
    if (n.lesson) {
      const t = typeof body.text === 'string' ? body.text.trim() : '';
      if (!t || t.length > MAX_LESSON) throw new HubError(400, 'invalid_text', `A lesson needs 1 to ${MAX_LESSON} characters`);
      const others = (this.notes.get(n.roomId) ?? []).filter((x) => x.lesson && x.id !== n.id).reduce((a, x) => a + x.text.length, 0);
      if (others + t.length > MAX_LESSONS_TOTAL) throw new HubError(409, 'lessons_full', `The room's lessons together can have at most ${MAX_LESSONS_TOTAL} characters`);
      n.text = t;
      n.updatedAt = new Date().toISOString();
      this.emitRoom(n.roomId, { type: 'note.updated', note: structuredClone(n) });
      return structuredClone(n);
    }
    n.text = this.checkNoteText(body.text);
    n.updatedAt = new Date().toISOString();
    this.emitRoom(n.roomId, { type: 'note.updated', note: structuredClone(n) });
    return structuredClone(n);
  }

  deleteNote(id: string) {
    const n = this.findNote(id);
    this.notes.set(n.roomId, this.notes.get(n.roomId)!.filter((x) => x.id !== id));
    this.emitRoom(n.roomId, { type: 'note.deleted', roomId: n.roomId, noteId: id });
  }

  private agentRemember(roomId: string, agent: Agent, text: string): string {
    try {
      this.remember(roomId, { kind: 'agent', id: agent.id, name: agent.name }, text);
      return `Noted for everyone in this room: ${text}`;
    } catch (e) {
      return `I could not save the note (${e instanceof HubError ? e.code : 'error'}): ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // ---------------------------------------------------------------- teams

  private teamRoomsOf(parentId: string): Room[] {
    return [...this.rooms.values()].filter((r) => r.team?.parentRoomId === parentId);
  }

  private workingTeamCount() {
    return [...this.rooms.values()].filter((r) => r.team?.status === 'working').length;
  }

  private promoteWaitingTeams() {
    for (const r of [...this.rooms.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))) {
      if (this.workingTeamCount() >= this.opts.maxActiveTeams) return;
      if (r.team?.status !== 'waiting') continue;
      r.team.status = 'working';
      this.emitRoomUpdated(r);
      this.system(r.id, 'Team started working.');
      this.kick(r.id);
    }
  }

  /** start_team. Members: { agentId } or a new helper { name, provider, model?, instructions }. The first is the lead. */
  startTeam(parentRoomId: string, body: Record<string, unknown>): Room {
    const parent = this.room(parentRoomId);
    if (parent.team) throw new HubError(400, 'team_in_team', 'A team cannot start teams');
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) throw new HubError(400, 'invalid_name', 'A name needs 1 to 80 characters');
    const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
    if (!goal) throw new HubError(400, 'invalid_goal', 'A team needs a goal');
    const members = Array.isArray(body.members) ? (body.members as Record<string, unknown>[]) : [];
    if (members.length < 1 || members.length > 10) throw new HubError(400, 'invalid_members', 'A team has 1 to 10 members');
    let turnLimit = 8;
    if (body.turnLimit !== undefined) {
      turnLimit = Number(body.turnLimit);
      if (!Number.isInteger(turnLimit) || turnLimit < 1 || turnLimit > 50) throw new HubError(400, 'invalid_turn_limit', 'turnLimit is 1 to 50');
    }
    const id = this.nextId('team');
    const helpers: StoredAgent[] = [];
    const agentIds: string[] = [];
    for (const [i, m] of members.entries()) {
      if (typeof m.agentId === 'string') {
        const a = this.agents.get(m.agentId);
        if (!a) throw new HubError(400, 'invalid_agent', `Unknown agent ${m.agentId}`);
        if (i === 0 && a.agent.provider === 'grokbot') throw new HubError(400, 'invalid_members', 'The lead must be a local agent');
        if (!agentIds.includes(m.agentId)) agentIds.push(m.agentId);
        continue;
      }
      const provider = m.provider as Provider;
      if ((!BUILTIN_PROVIDERS.includes(provider) && provider !== 'mock') || provider === 'grokbot')
        throw new HubError(400, 'invalid_members', 'A helper must use a local provider, not grokbot');
      const hname = typeof m.name === 'string' ? m.name.trim() : '';
      if (!hname || hname.length > 80) throw new HubError(400, 'invalid_name', 'A helper needs a name of 1 to 80 characters');
      const hid = slugifyAgentId(hname, provider, (x) => this.usedAgentIds.has(x) || helpers.some((h) => h.agent.id === x));
      helpers.push({
        agent: {
          id: hid,
          name: hname,
          provider,
          model: modelOf(m.model),
          baseStatus: provider === 'gemini' ? 'unavailable' : 'ready',
          statusReason: provider === 'gemini' ? 'Gemini CLI is not installed' : null,
          instructions: typeof m.instructions === 'string' ? m.instructions : '',
          webhookHost: null,
          hasWebhookKey: false,
          teamRoomId: id,
          },
      });
      agentIds.push(hid);
    }
    const startedById = typeof body.startedBy === 'string' && this.agents.has(body.startedBy) ? body.startedBy : parent.agentIds[0] ?? agentIds[0];
    for (const h of helpers) {
      this.usedAgentIds.add(h.agent.id);
      this.agents.set(h.agent.id, h);
    }
    const slug = slugifyAgentId(name, 'team', () => false);
    const room: Room = {
      id,
      name,
      projectPath: parent.projectPath,
      agentIds,
      paused: false,
      createdAt: new Date().toISOString(),
      access: parent.access,
      recall: parent.recall,
      shareToGitHub: parent.shareToGitHub,
      webAccess: parent.webAccess ?? true,
      team: {
        parentRoomId,
        goal,
        startedBy: { id: startedById, name: this.agents.get(startedById)?.agent.name ?? startedById },
        leadId: agentIds[0] ?? null,
        branch: parent.projectPath && parent.access === 'edit' ? `team/${slug}-${randomBytes(3).toString('hex')}` : null,
        turnLimit,
        status: this.workingTeamCount() < this.opts.maxActiveTeams ? 'working' : 'waiting',
        summary: null,
      },
    };
    this.rooms.set(id, room);
    this.messages.set(id, []);
    this.runtime.set(id, { queue: [], running: null, turnCount: 0 });
    this.usage.set(id, new Map());
    for (const h of helpers) this.emitAgent(h.agent.id);
    this.emitRoomUpdated(room);
    this.opts.log(`team started: ${id}`);
    if (room.team!.branch) this.system(id, 'This team works in its own worktree. Uncommitted work in the project is not included.');
    // The goal is the starter's words, so it is posted as theirs, not as a system message.
    const starter = room.team!.startedBy;
    const g = this.addMessage(id, { kind: 'agent', id: starter.id, name: starter.name }, goal, 'complete');
    this.systemIfRoom(parentRoomId, `${starter.name} started a team (${id}) with ${agentIds.map((a) => this.agents.get(a)?.agent.name ?? a).join(', ')}. It is in this room's teams list.`);
    this.runtime.get(id)!.queue.push({ agentId: agentIds[0], sourceId: g.id });
    this.kick(id);
    return structuredClone(room);
  }

  /** finish_team: post the summary in the parent as the lead, and give the starter a turn there. */
  finishTeam(roomId: string, body: Record<string, unknown>): Room {
    const room = this.room(roomId);
    if (!room.team) throw new HubError(400, 'not_a_team', 'This room is not a team');
    if (room.team.status === 'finished' || room.team.status === 'stopped') throw new HubError(409, 'team_ended', 'This team has already ended');
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!summary) throw new HubError(400, 'invalid_summary', 'A summary is needed');
    const rt = this.runtime.get(roomId)!;
    rt.queue = [];
    if (rt.running) this.cancelRunning(roomId, 'stopped');
    room.team.status = 'finished';
    room.team.summary = summary;
    this.emitRoomUpdated(room);
    const parent = this.rooms.get(room.team.parentRoomId);
    const leadId = room.team.leadId ?? room.agentIds[0];
    if (parent) {
      const lead = this.agents.get(leadId)?.agent;
      const m = this.addMessage(parent.id, { kind: 'agent', id: leadId, name: lead?.name ?? leadId }, `**Team ${room.name} finished.** ${summary}`, 'complete');
      const starter = room.team.startedBy.id;
      if (starter && parent.agentIds.includes(starter) && !parent.paused) {
        this.runtime.get(parent.id)!.queue.push({ agentId: starter, sourceId: m.id });
        this.kick(parent.id);
      }
    }
    this.promoteWaitingTeams();
    return structuredClone(room);
  }

  setUncommitted(roomId: string, dirty: boolean) {
    this.room(roomId);
    if (dirty) this.uncommitted.add(roomId);
    else this.uncommitted.delete(roomId);
  }


  // ================================================================ phase 3: AFK mode

  private emitAfk(s: AfkInternal) {
    this.emit({ type: 'afk.updated', session: publicAfk(s) }, { kind: 'app', roomId: s.roomId });
  }

  private runningAfkIn(roomId: string): AfkInternal | undefined {
    for (const s of this.afk.values()) if (s.roomId === roomId && s.status === 'running') return s;
    return undefined;
  }

  /** The running session a room belongs to: its own, or its parent's for a team started from it. */
  private sessionFor(roomId: string): AfkInternal | undefined {
    const own = this.runningAfkIn(roomId);
    if (own) return own;
    const parent = this.rooms.get(roomId)?.team?.parentRoomId;
    return parent ? this.runningAfkIn(parent) : undefined;
  }

  listAfk(roomId: string): AfkSession[] {
    this.room(roomId);
    return [...this.afk.values()]
      .filter((s) => s.roomId === roomId)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
      .map(publicAfk);
  }

  /** GET /api/afk?status=: sessions in every room, newest first; status is optional. */
  listAllAfk(status: string | null): AfkSession[] {
    const ok = ['running', 'finished', 'stopped', 'limit', 'stuck'];
    if (status !== null && !ok.includes(status)) throw new HubError(400, 'invalid_request', 'Unknown session status');
    return [...this.afk.values()]
      .filter((s) => (status === null || s.status === status) && this.rooms.has(s.roomId))
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
      .map(publicAfk);
  }

  /** POST /api/rooms/:id/afk */
  startAfk(roomId: string, body: Record<string, unknown>): AfkSession {
    const room = this.room(roomId);
    const bad = (m: string) => new HubError(400, 'invalid_request', m);
    const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
    if (!goal || goal.length > 5000) throw bad('goal must be 1 to 5,000 characters');
    const commands: string[] = [];
    if (body.allowedCommands !== undefined && body.allowedCommands !== null) {
      if (!Array.isArray(body.allowedCommands) || body.allowedCommands.length > 20) throw bad('allowedCommands must be a list of at most 20 commands');
      for (const c of body.allowedCommands) {
        if (typeof c !== 'string') throw bad('each allowed command must be text');
        const cmd = c.trim().replace(/\s+/g, ' ');
        if (!cmd || cmd.length > 200) throw bad('each allowed command must be 1 to 200 characters');
        // Contract v1.33: refused before trimming, which would drop some of them silently.
        const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\S ]/u.exec(c.replace(/[\r\n\t]/g, ''));
        if (hidden) {
          const code = hidden[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
          throw bad(`an allowed command contains U+${code}, a character you cannot see or tell from a space, so the command would not be what it looks like. Type the command again without it`);
        }
        if (/[\u0000-\u001f\u007f()]/.test(c) || cmd.startsWith('-')) throw bad('an allowed command cannot contain line breaks, control characters or parentheses, or start with -');
        if (!commands.includes(cmd)) commands.push(cmd);
      }
    }
    const publish = body.publish === undefined || body.publish === null ? 'hold' : body.publish;
    if (publish !== 'hold' && publish !== 'team-branches') throw bad("publish must be 'hold' or 'team-branches'");
    if (room.team) throw new HubError(409, 'team_room', 'Sessions run in ordinary rooms only');
    const leadable = (id: string) => {
      const p = this.agents.get(id)?.agent.provider;
      return room.agentIds.includes(id) && (p === 'claude' || p === 'gpt' || p === 'mock');
    };
    let leadId: string;
    if (body.leadId !== undefined && body.leadId !== null) {
      if (typeof body.leadId !== 'string' || !leadable(body.leadId)) throw new HubError(400, 'invalid_lead', 'The lead must be an agent in the room that can use the hub’s tools');
      leadId = body.leadId;
    } else {
      const first = room.agentIds.find(leadable);
      if (!first) throw new HubError(400, 'invalid_lead', 'No agent in this room can use the hub’s tools');
      leadId = first;
    }
    if (room.access !== 'edit') throw new HubError(409, 'needs_edit_access', 'The room needs edit access');
    if (!room.projectPath || this.notRepositories.has(roomId) || /not-a-repo/i.test(room.projectPath))
      throw new HubError(409, 'not_a_repository', 'The project folder is not a Git repository with at least one commit');
    if (/unsafe-git/i.test(room.projectPath)) throw new HubError(409, 'unsafe_git_config', 'The repository’s Git config runs programs the hub does not trust');
    if (/redirected/i.test(room.projectPath)) throw new HubError(409, 'worktree_redirected', 'The worktree folder is redirected elsewhere');
    if (publish === 'team-branches' && !room.shareToGitHub) throw new HubError(409, 'sharing_off', 'Pushing team branches needs shareToGitHub');
    if (this.runningAfkIn(roomId)) throw new HubError(409, 'afk_running', 'This room already has a running session');
    const rt = this.runtime.get(roomId)!;
    if (rt.running || rt.queue.length) throw new HubError(409, 'room_busy', 'A turn is running or queued in the room');

    const short = randomBytes(4).toString('hex').slice(0, 6);
    const now = new Date().toISOString();
    let standingId: string | null = null;
    if (publish === 'team-branches') {
      const a: Approval = {
        id: this.nextId('appr'),
        roomId,
        agentId: leadId,
        title: "AFK session: push this session's team/... branches",
        details: 'Recorded by the hub when the owner chose to let this session push its team branches.',
        push: null,
        status: 'approved',
        note: null,
        createdAt: now,
        decidedAt: now,
        standing: true,
        coveredBy: null,
      };
      this.approvals.set(a.id, a);
      this.emitApproval(a);
      standingId = a.id;
    }
    const s: AfkInternal = {
      id: `afk-${short}`,
      roomId,
      goal,
      leadId,
      branch: `team/afk-${short}`,
      turnsUsed: 0,
      turnsByAgent: [],
      allowedCommands: commands,
      publish,
      restingAgents: [],
      status: 'running',
      endReason: null,
      leadReport: null,
      hubReport: null,
      startedAt: now,
      endedAt: null,
      internal: newInternal(standingId, 0),
    };
    if (/\[mock:idle\]/.test(goal)) s.internal.idle = true;
    this.afk.set(s.id, s);
    if (room.paused) {
      room.paused = false;
      this.emitRoomUpdated(room);
    }
    rt.turnCount = 0;
    this.opts.log(`afk started: ${s.id}`);
    this.emitAfk(s);
    this.system(roomId, `This session works in its own worktree on branch ${s.branch}. Uncommitted work in the project is not included.`);
    const g = this.addMessage(roomId, { kind: 'user', id: null, name: 'You' }, `AFK goal: ${goal}`, 'complete');
    rt.queue.push({ agentId: leadId, sourceId: g.id });
    this.kick(roomId);
    return publicAfk(s);
  }

  /** POST /api/afk/:id/stop */
  stopAfk(id: string): AfkSession {
    const s = this.afk.get(id);
    if (!s) throw new HubError(404, 'not_found', `No AFK session with id ${id}`);
    if (s.status !== 'running') throw new HubError(409, 'afk_ended', 'This session has already ended');
    this.endAfk(s, 'stopped', 'The owner stopped the session.', { ownerStop: true });
    return publicAfk(s);
  }

  /** DELETE /api/rooms/:id/lessons */
  clearLessons(roomId: string) {
    this.room(roomId);
    const list = this.notes.get(roomId) ?? [];
    const gone = list.filter((n) => n.lesson);
    this.notes.set(roomId, list.filter((n) => !n.lesson));
    for (const n of gone) this.emitRoom(roomId, { type: 'note.deleted', roomId, noteId: n.id });
  }

  private countAfkTurn(s: AfkInternal, agentId: string) {
    s.turnsUsed++;
    const t = s.turnsByAgent.find((x) => x.agentId === agentId);
    if (t) t.turns++;
    else s.turnsByAgent.push({ agentId, turns: 1 });
    this.emitAfk(s);
  }

  /** End a session: drop the room's queue, build the report, post it, and tell every socket. */
  private endAfk(s: AfkInternal, status: Exclude<AfkSession['status'], 'running'>, reason: string, opts: { leadReport?: string; quiet?: boolean; ownerStop?: boolean } = {}) {
    if (s.status !== 'running') return;
    s.status = status;
    s.endReason = reason;
    s.endedAt = new Date().toISOString();
    s.leadReport = opts.leadReport ?? null;
    const rt = this.runtime.get(s.roomId);
    if (opts.ownerStop) {
      // The owner's stop really stops: the room's running turn, and every turn in the teams the
      // session started. Files stay; pending approvals stay waiting (stopping the room expires them later).
      const teams = this.teamRoomsOf(s.roomId).filter((r) => r.createdAt >= s.startedAt);
      for (const id of [s.roomId, ...teams.map((t) => t.id)]) {
        const r = this.runtime.get(id);
        if (!r) continue;
        if (r.running) {
          s.internal.cancelled.push({ roomId: id, agentId: r.running.agentId, how: 'cancelled' });
          this.cancelRunning(id, 'stopped');
        }
        for (const q of r.queue) s.internal.cancelled.push({ roomId: id, agentId: q.agentId, how: 'dropped' });
        r.queue = [];
      }
      for (const t of teams) {
        if (t.team && (t.team.status === 'working' || t.team.status === 'waiting' || t.team.status === 'paused')) {
          t.team.status = 'stopped';
          this.emitRoomUpdated(t);
          this.system(t.id, 'Stopped by the owner, with the away mode session that started this team.');
        }
      }
      if (teams.length) this.promoteWaitingTeams();
    }
    if (rt) rt.queue = [];
    s.hubReport = this.buildAfkReport(s);
    this.opts.log(`afk ended: ${s.id} ${status}`);
    if (!opts.quiet && this.rooms.has(s.roomId)) {
      if (s.leadReport) {
        const lead = this.agents.get(s.leadId)?.agent;
        this.addMessage(s.roomId, { kind: 'agent', id: s.leadId, name: lead?.name ?? s.leadId }, s.leadReport, 'complete');
      }
      const lines = [`AFK session ${s.id} ended.`];
      let quotes = 0;
      for (const sec of s.hubReport.sections) for (const e of sec.entries) {
        if (e.quote) quotes++;
        lines.push(`- ${e.text}${e.quote ? ' (quoted in the AFK panel)' : ''}`);
      }
      lines.push('', quotes ? `${quotes} item${quotes === 1 ? '' : 's'} written by agents ${quotes === 1 ? 'is' : 'are'} in the AFK panel, shown as theirs.` : 'Nothing written by agents is quoted in this report.');
      this.system(s.roomId, lines.join('\n'));
    }
    this.emitAfk(s);
  }

  private buildAfkReport(s: AfkInternal): AfkHubReport {
    const sections = new Map<string, AfkReportEntry[]>(AFK_KINDS.map((k) => [k, []]));
    const add = (k: string, text: string, quote: AfkReportEntry['quote'] = null) => sections.get(k)!.push({ text, quote });
    const name = (id: string) => this.agents.get(id)?.agent.name ?? id;
    const agent = (id: string, text: string): AfkReportEntry['quote'] => ({ agentId: id, agentName: name(id), text });
    const how: Record<string, string> = {
      finished: 'The lead finished the session.',
      stopped: 'The session was stopped.',
      limit: 'The session ended because every agent taking part reached its usage limit.',
      stuck: 'The session ended because it was stuck.',
    };
    add('ending', `${how[s.status]} ${s.endReason ?? ''}`.trim());
    add('ending', `Session ${s.id} worked on branch ${s.branch}, in the worktree C:\\fake\\worktrees\\${s.id}. Both are kept.`);
    add('ending', s.publish === 'hold' ? 'Publishing: everything was held for the owner.' : "Publishing: pushing this session's team branches was approved in advance.");
    add('ending', s.allowedCommands.length ? `Allowed commands: ${s.allowedCommands.join(', ')}.` : 'Allowed commands: none.');
    add('ending', `Started ${s.startedAt}, ended ${s.endedAt}.`);
    for (const c of s.internal.cancelled) {
      // The real hub's two wordings; it has none of its own for a Grok Bot.
      const text =
        c.how === 'dropped'
          ? `A queued turn in room ${c.roomId} was dropped by the owner's stop. The agent:`
          : `A running turn in room ${c.roomId} was cancelled by the owner's stop. The agent:`;
      add('ending', text, agent(c.agentId, ''));
    }
    const c = s.internal.commits;
    add('work', `${c.length} commit${c.length === 1 ? '' : 's'} on the session's branch since it started.`);
    for (const x of c) add('work', `Commit ${x.hash.slice(0, 12)}; its author and message:`, { agentId: null, agentName: x.author, text: x.subject });
    const files = [...new Set(c.flatMap((x) => x.files))];
    add('work', `${files.length} file${files.length === 1 ? '' : 's'} changed in the worktree since the session started, committed or not.`);
    for (const f of files) add('work', 'Changed file:', { agentId: null, agentName: '', text: f });
    const teams = this.teamRoomsOf(s.roomId).filter((r) => r.createdAt >= s.startedAt);
    if (!teams.length) add('teams', 'The room started no teams during the session.');
    for (const t of teams) {
      const by = { agentId: t.team!.startedBy.id, agentName: t.team!.startedBy.name };
      add('teams', `Team ${t.id}: ${t.team!.status}. Its name:`, { ...by, text: t.name });
      if (t.team!.branch) add('teams', `Team ${t.id} worked on its own branch:`, { ...by, text: t.team!.branch });
    }
    const rooms = [s.roomId, ...teams.map((t) => t.id)];
    const pending = [...this.approvals.values()].filter((a) => a.status === 'pending' && rooms.includes(a.roomId));
    if (!pending.length && !s.internal.held.length) add('approvals', 'Nothing is waiting for the owner.');
    for (const a of pending) add('approvals', `Approval ${a.id}, in room ${a.roomId}, is waiting for the owner. Its title:`, agent(a.agentId, a.title));
    for (const h of s.internal.held) add('approvals', `Not requested, because it was over the limit of ${MAX_AFK_PENDING} pending approvals, in room ${h.roomId} at ${h.at}. Its title:`, agent(h.agentId, h.title));
    const notes = (k: string, kind: string, label: string) => {
      const items = s.internal.log.filter((l) => l.kind === kind);
      if (!items.length) add(k, 'None.');
      for (const l of items) add(k, `${label}, recorded in room ${l.roomId} at ${l.at}:`, agent(l.agentId, l.text));
    };
    notes('questions', 'question', 'A question for the owner');
    notes('decisions', 'decision', 'A decision');
    notes('blocked', 'blocked', 'A blocked command');
    if (!s.internal.reviews.length) add('reviews', 'No Grok Bot code was merged during the session.');
    for (const r of s.internal.reviews) add('reviews', `Reviewed: the merge of commit ${r.commit.slice(0, 12)} in room ${r.roomId}, at ${r.at}. The review:`, agent(r.agentId, r.summary));
    const lessons = (this.notes.get(s.roomId) ?? []).filter((n) => n.lesson && s.internal.lessonIds.includes(n.id));
    if (!lessons.length) add('lessons', 'None.');
    for (const l of lessons) add('lessons', `Lesson ${l.id}, added at ${l.createdAt}:`, agent(s.leadId, l.text));
    add('turns', `${s.turnsUsed} agent turn${s.turnsUsed === 1 ? '' : 's'} in total.`);
    for (const t of s.turnsByAgent) add('turns', `${t.turns} turn${t.turns === 1 ? '' : 's'} by:`, agent(t.agentId, ''));
    return { sections: AFK_KINDS.map((kind) => ({ kind, entries: sections.get(kind)! })) };
  }

  /** afk_note { kind, text } from an agent in the session's room or a team. */
  afkNote(roomId: string, agentId: string, kind: unknown, text: unknown) {
    const s = this.sessionFor(roomId);
    if (!s) throw new HubError(409, 'not_in_afk', 'No session is running here');
    if (kind !== 'question' && kind !== 'decision' && kind !== 'blocked') throw new HubError(400, 'invalid_request', 'kind must be question, decision or blocked');
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || t.length > 2000) throw new HubError(400, 'invalid_text', 'A note needs 1 to 2,000 characters');
    if (s.internal.log.length >= 200) throw new HubError(409, 'afk_notes_full', 'This session already has 200 notes');
    s.internal.log.push({ kind, agentId, roomId, text: t, at: new Date().toISOString() });
    return { ok: true as const };
  }

  /** record_lesson { text } from the lead in the session's room. */
  recordLesson(roomId: string, agentId: string | undefined, text: unknown): Note {
    const s = this.runningAfkIn(roomId);
    if (!s) throw new HubError(409, 'not_in_afk', 'No session is running here');
    const author = agentId ?? s.leadId;
    if (author !== s.leadId) throw new HubError(403, 'not_the_lead', 'Only the lead records lessons');
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || t.length > MAX_LESSON) throw new HubError(400, 'invalid_text', `A lesson needs 1 to ${MAX_LESSON} characters`);
    const list = this.notes.get(roomId) ?? [];
    const total = list.filter((n) => n.lesson).reduce((a, n) => a + n.text.length, 0);
    if (total + t.length > MAX_LESSONS_TOTAL) throw new HubError(409, 'lessons_full', `The room's lessons together can have at most ${MAX_LESSONS_TOTAL} characters`);
    const n: Note = {
      id: this.nextId('note'),
      roomId,
      author: { kind: 'agent', id: author, name: this.agents.get(author)?.agent.name ?? author },
      text: t,
      createdAt: new Date().toISOString(),
      updatedAt: null,
      lesson: true,
    };
    list.push(n);
    this.notes.set(roomId, list);
    s.internal.lessonIds.push(n.id);
    this.emitRoom(roomId, { type: 'note.updated', note: structuredClone(n) });
    return structuredClone(n);
  }

  /** record_review { summary } from a local agent. */
  recordReview(roomId: string, agentId: string, summary: unknown, commit?: unknown) {
    const s = this.sessionFor(roomId);
    if (!s) throw new HubError(409, 'not_in_afk', 'No session is running here');
    const t = typeof summary === 'string' ? summary.trim() : '';
    if (!t || t.length > 5000) throw new HubError(400, 'invalid_request', 'summary must be 1 to 5,000 characters');
    const merged = typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : randomBytes(20).toString('hex');
    s.internal.reviews.push({ roomId, agentId, summary: t, at: new Date().toISOString(), commit: merged });
    return { ok: true as const };
  }

  /** finish_afk { report } from the lead. */
  finishAfk(roomId: string, agentId: string | undefined, report: unknown): AfkSession {
    const s = this.runningAfkIn(roomId);
    if (!s) throw new HubError(409, 'not_in_afk', 'No session is running here');
    if ((agentId ?? s.leadId) !== s.leadId) throw new HubError(403, 'not_the_lead', 'Only the lead can finish the session');
    const t = typeof report === 'string' ? report : '';
    if (!t.trim() || t.length > 20000) throw new HubError(400, 'invalid_request', 'report must be 1 to 20,000 characters');
    this.endAfk(s, 'finished', 'The lead called finish_afk.', { leadReport: t });
    return publicAfk(s);
  }

  /** Testing: an agent reached its usage limit. When every agent that can lead is resting, the session ends as limit. */
  restAgent(roomId: string, agentId: string, until: string | null) {
    const s = this.runningAfkIn(roomId);
    if (!s) throw new HubError(409, 'not_in_afk', 'No session is running here');
    s.restingAgents = s.restingAgents.filter((r) => r.agentId !== agentId);
    s.restingAgents.push({ agentId, until });
    const rt = this.runtime.get(roomId)!;
    rt.queue = rt.queue.filter((x) => x.agentId !== agentId);
    this.system(roomId, `${this.agents.get(agentId)?.agent.name ?? agentId} reached its usage limit and is resting${until ? ' until the reset time' : '; the reset time is unknown, so the hub tries again after an hour'}. Its queued turns were dropped.`);
    const room = this.room(roomId);
    const leaders = room.agentIds.filter((id) => ['claude', 'gpt', 'mock'].includes(this.agents.get(id)?.agent.provider ?? ''));
    this.emitAfk(s);
    if (leaders.every((id) => s.restingAgents.some((r) => r.agentId === id))) this.endAfk(s, 'limit', 'Every agent taking part that can use the hub’s tools is resting at its usage limit.');
  }

  /** Testing: end a session as stuck or limit without playing it out. */
  endAfkForTest(roomId: string, status: unknown, reason: unknown) {
    const s = this.runningAfkIn(roomId);
    if (!s) throw new HubError(409, 'not_in_afk', 'No session is running here');
    if (status !== 'stuck' && status !== 'limit' && status !== 'stopped') throw new HubError(400, 'invalid_request', 'status must be stuck, limit or stopped');
    this.endAfk(s, status, typeof reason === 'string' && reason ? reason : status === 'stuck' ? '12 turns in a row left everything unchanged.' : 'Ended for a test.');
    return publicAfk(s);
  }

  private agentAfkNote(roomId: string, agent: Agent, kind: string, text: string) {
    try {
      this.afkNote(roomId, agent.id, kind, text);
      return `Recorded a ${kind} for the owner.`;
    } catch (e) {
      return `I could not record the note (${e instanceof HubError ? e.code : 'error'}).`;
    }
  }

  private agentLesson(roomId: string, agent: Agent, text: string) {
    try {
      this.recordLesson(roomId, agent.id, text);
      return 'Recorded a lesson for later turns.';
    } catch (e) {
      return `I could not record the lesson (${e instanceof HubError ? e.code : 'error'}).`;
    }
  }

  private agentFinish(roomId: string, agent: Agent, report: string) {
    try {
      this.finishAfk(roomId, agent.id, report);
      return 'I finished the session and wrote the report.';
    } catch (e) {
      return `I could not finish the session (${e instanceof HubError ? e.code : 'error'}).`;
    }
  }

  /** What the fake lead does on each of its turns in a session, ending with finish_afk. */
  private scriptedLead(s: AfkInternal, agent: Agent): string {
    const step = ++s.internal.leadSteps;
    const room = s.roomId;
    if (step === 1) {
      this.afkNote(room, agent.id, 'decision', 'Start with the smallest change that makes the goal testable.');
      return `Plan for **${s.goal.slice(0, 80)}**:\n\n1. Read the code.\n2. Make the change.\n3. Run the allowed commands.`;
    }
    if (step === 2) {
      this.afkNote(room, agent.id, 'question', 'Should the change also cover the old API, or only the new one?');
      return 'I recorded a question for the owner and carried on with the new API.';
    }
    if (step === 3) {
      try {
        this.shareBranch(room, agent.id, 'Make the change and its test');
      } catch {
        s.internal.commits.push({ hash: randomBytes(20).toString('hex'), author: agent.name, subject: 'Make the change and its test', files: ['src/change.ts', 'src/change.test.ts'] });
      }
      return 'Committed the change.';
    }
    if (step === 4) {
      try {
        this.recordLesson(room, agent.id, 'Run the tests before committing; it saved a round trip.');
      } catch {
        // lessons_full: nothing more to add
      }
      return 'Recorded a lesson.';
    }
    if (step < this.opts.afkFinishAfter) return `Still working (step ${step}).`;
    this.later(() => {
      if (s.status === 'running') this.endAfk(s, 'finished', 'The lead called finish_afk.', { leadReport: `## Done\n\nWorked on: ${s.goal}\n\n- One commit on \`${s.branch}\`\n- One question is waiting for you.` });
    }, 0);
    return 'Calling finish_afk now.';
  }

  /** Stop every turn and timer. */
  shutdown() {
    for (const f of this.features) f.shutdown?.();
    for (const s of this.afk.values()) if (s.status === 'running') this.endAfk(s, 'stopped', 'The hub stopped.', { quiet: true });
    this.grokbot.shutdown();
    this.pairing.shutdown();
    this.agentOptions.shutdown();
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

// ---------------------------------------------------------------- phase 3 helpers

const AFK_KINDS = ['ending', 'work', 'teams', 'approvals', 'questions', 'decisions', 'blocked', 'reviews', 'lessons', 'turns'];
const MAX_AFK_PENDING = 10;
const MAX_LESSON = 2000;
const MAX_LESSONS_TOTAL = 10000;

interface AfkInternal extends AfkSession {
  /** Never sent to clients. */
  internal: {
    standingId: string | null;
    failedInRow: number;
    leadSteps: number;
    /** The lead stops taking turns by itself (for screens that need a session that stays running). */
    idle: boolean;
    log: { kind: string; agentId: string; roomId: string; text: string; at: string }[];
    reviews: { roomId: string; agentId: string; summary: string; at: string; commit: string }[];
    held: { agentId: string; roomId: string; title: string; at: string }[];
    lessonIds: string[];
    commits: { hash: string; author: string; subject: string; files: string[] }[];
    /** Turns the owner's stop cancelled or dropped. */
    cancelled: { roomId: string; agentId: string; how: 'cancelled' | 'dropped' }[];
  };
}

function newInternal(standingId: string | null, _commands: number): AfkInternal['internal'] {
  return { standingId, failedInRow: 0, leadSteps: 0, idle: false, log: [], reviews: [], held: [], lessonIds: [], commits: [], cancelled: [] };
}

function publicAfk(s: AfkInternal): AfkSession {
  const { internal: _i, ...pub } = s;
  return structuredClone(pub);
}
