import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Detection, Driver, TurnResult } from './adapters/types.js';
import { AdapterError, isAbort } from './adapters/types.js';
import type { AgentRecord, Store } from './db.js';
import { newId, nowIso } from './db.js';
import { folderKey, TurnLocks } from './locks.js';
import { resolveMentions } from './mentions.js';
import { buildPrompt } from './prompt.js';
import type { SecretStore } from './secrets.js';
import type { Access, Agent, Approval, ApprovalDiff, ApprovalStatus, Author, HubEvent, Message, Notice, Provider, Room, Task, TaskStatus, Usage } from './types.js';
import { HubError } from './types.js';
import { checkWebhookUrl } from './webhook-url.js';

export const DEFAULT_TURN_LIMIT = 8;
const AUTH_FAILURE_MS = 2 * 60_000;
export const APPROVAL_TTL_MS = 7 * 24 * 60 * 60_000;
/** Providers whose CLI gets the hub's MCP tools for each turn. */
const MCP_PROVIDERS: ReadonlySet<Provider> = new Set(['claude', 'gpt']);

/** Who is calling the MCP tools: the owner (owner key) or an agent during its turn. */
export type Caller = { kind: 'owner' } | { kind: 'agent'; agentId: string; roomId: string };
const SEEDED = [
  { id: 'claude', name: 'Claude', provider: 'claude' },
  { id: 'gemini', name: 'Gemini', provider: 'gemini' },
  { id: 'grok', name: 'Grok', provider: 'grok' },
  { id: 'gpt', name: 'GPT', provider: 'gpt' },
] as const;
const MOCKS = [
  { id: 'mock-a', name: 'Mock A' },
  { id: 'mock-b', name: 'Mock B' },
] as const;
const PROVIDERS: Provider[] = ['claude', 'gemini', 'grok', 'grokbot', 'gpt', 'mock'];
const LOCAL_PROVIDERS: Provider[] = ['claude', 'gemini', 'grok', 'gpt', 'mock'];

export interface HubOptions {
  store: Store;
  secrets: SecretStore;
  drivers: Partial<Record<Provider, Driver>>;
  dataDir: string;
  mockAgents: boolean;
  /** True when the Grok Bot gateway is listening. */
  gatewayEnabled: boolean;
  /** Plain reason shown on Grok Bots when the gateway is off. */
  gatewayOffReason?: string;
  /** Tests only: accept http:// and local webhook addresses. */
  allowUnsafeWebhooks?: boolean;
  turnLimit?: number;
}

interface Waiter {
  onStart(message: Message): void;
  onEnd(message: Message): void;
  onCancel(reason: string): void;
}

interface QueuedTurn {
  agentId: string;
  triggerId: string;
  waiter?: Waiter;
}

interface RunningTurn {
  agentId: string;
  abort: AbortController;
  messageId: string | null;
}

interface RoomRuntime {
  queue: QueuedTurn[];
  running: RunningTurn | null;
}

export type EventScope = { roomId: string | null };

/** Slug for agent ids: no accents, lowercase, runs of other characters become `-`, at most 40. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

const SYSTEM_DIRS_WIN = ['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information', 'recovery', 'boot'];
const SYSTEM_DIRS_POSIX = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/sbin', '/sys', '/usr', '/var', '/System', '/Library', '/private'];

/** Validates a room's projectPath and returns its absolute form. */
export function validateProjectPath(input: unknown): string {
  const bad = (why: string) => new HubError(400, 'invalid_project_path', why);
  if (typeof input !== 'string' || !input.trim()) throw bad('projectPath must be a folder path');
  const p = input.trim();
  if (!path.isAbsolute(p)) throw bad('projectPath must be an absolute path');
  const resolved = path.resolve(p);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw bad('projectPath does not exist');
  }
  if (!st.isDirectory()) throw bad('projectPath is not a folder');
  if (path.parse(resolved).root.replace(/[\\/]+$/, '') === resolved.replace(/[\\/]+$/, '')) throw bad('projectPath cannot be a drive root');
  if (process.platform === 'win32') {
    const rel = resolved.slice(path.parse(resolved).root.length).toLowerCase();
    const first = rel.split(/[\\/]/)[0] ?? '';
    if (SYSTEM_DIRS_WIN.includes(first)) throw bad('projectPath cannot be a system folder');
  } else {
    if (SYSTEM_DIRS_POSIX.some((d) => resolved === d || resolved.startsWith(d + '/'))) throw bad('projectPath cannot be a system folder');
  }
  return resolved;
}

function str(v: unknown, field: string, { max = 100_000, allowEmpty = false } = {}): string {
  if (typeof v !== 'string') throw new HubError(400, 'invalid_request', `${field} must be a string`);
  if (!allowEmpty && !v.trim()) throw new HubError(400, 'invalid_request', `${field} cannot be empty`);
  if (v.length > max) throw new HubError(400, 'invalid_request', `${field} is too long`);
  return v;
}

function nameField(v: unknown): string {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > 80)
    throw new HubError(400, 'invalid_name', 'name must be 1 to 80 characters');
  return v.trim();
}

/**
 * The hub: agents, rooms, messages, tasks, usage and turn-taking.
 * Emits `event` with (HubEvent, EventScope). Room-scoped events carry the room id.
 */
export class Hub extends EventEmitter {
  readonly store: Store;
  private readonly secrets: SecretStore;
  private readonly drivers: Partial<Record<Provider, Driver>>;
  private readonly dataDir: string;
  private readonly mockAgents: boolean;
  private gatewayEnabled: boolean;
  private gatewayOffReason: string;
  private readonly allowUnsafeWebhooks: boolean;
  private readonly turnLimit: number;
  private readonly locks = new TurnLocks();
  /** Turn tokens for /mcp, by token. Each lasts for one turn. */
  private readonly turnCallers = new Map<string, { agentId: string; roomId: string }>();
  private mcpUrl: string | null = null;
  private readonly runtimes = new Map<string, RoomRuntime>();
  private readonly detections = new Map<Provider, Detection>();
  private readonly authFailures = new Map<Provider, { reason: string; until: number }>();
  /** agentId -> room ids with a running turn. */
  private readonly busy = new Map<string, Set<string>>();
  /** grokbot id -> key state. */
  private readonly keyState = new Map<string, { has: boolean; error: string | null }>();
  /** Live text of streaming messages. */
  private readonly liveText = new Map<string, string>();

  constructor(opts: HubOptions) {
    super();
    this.setMaxListeners(0);
    this.store = opts.store;
    this.secrets = opts.secrets;
    this.drivers = opts.drivers;
    this.dataDir = opts.dataDir;
    this.mockAgents = opts.mockAgents;
    this.gatewayEnabled = opts.gatewayEnabled;
    this.gatewayOffReason =
      opts.gatewayOffReason ?? 'The Grok Bot gateway is off. Set GATEWAY_TOKEN (at least 32 characters) and GATEWAY_PUBLIC_HOST';
    this.allowUnsafeWebhooks = opts.allowUnsafeWebhooks ?? false;
    this.turnLimit = opts.turnLimit ?? DEFAULT_TURN_LIMIT;
  }

  /** Seeds agents, recovers from a previous run and checks which providers are available. */
  async init(): Promise<void> {
    const s = this.store;
    if (!s.getMeta('seeded')) {
      for (const a of SEEDED) {
        if (!s.agentIdUsed(a.id))
          s.insertAgent({ ...a, model: null, instructions: '', webhookUrl: null, teamRoomId: null, createdAt: nowIso() });
      }
      s.setMeta('seeded', '1');
    }
    if (this.mockAgents) {
      for (const m of MOCKS) {
        if (!s.agentIdUsed(m.id))
          s.insertAgent({ ...m, provider: 'mock', model: null, instructions: '', webhookUrl: null, teamRoomId: null, createdAt: nowIso() });
      }
    }
    s.failInterruptedMessages('The server restarted');
    await Promise.all(s.listAgents().filter((a) => a.provider === 'grokbot').map((a) => this.refreshKeyState(a.id)));
    await this.detect();
  }

  /** Re-runs provider detection and announces changes. */
  async detect(): Promise<void> {
    const providers = Object.keys(this.drivers) as Provider[];
    await Promise.all(
      providers.map(async (p) => {
        let d: Detection;
        try {
          d = await this.drivers[p]!.detect();
        } catch (err) {
          d = { available: false, reason: `Could not check ${p}: ${(err as Error).message}`, model: null };
        }
        this.detections.set(p, d);
      }),
    );
    for (const a of this.visibleAgents()) this.emitAgent(a.id);
  }

  /** The model an agent of this provider uses when it has none set, if known. */
  providerModel(p: Provider): string | null {
    return this.detections.get(p)?.model ?? null;
  }

  setGateway(enabled: boolean, offReason?: string): void {
    this.gatewayEnabled = enabled;
    if (offReason) this.gatewayOffReason = offReason;
  }

  private emitEvent(ev: HubEvent, roomId: string | null): void {
    this.emit('event', ev, { roomId } satisfies EventScope);
  }

  // Turn tokens and approvals ------------------------------------------------------------------

  /** Where local agents reach the hub's MCP tools, once the server listens. */
  setMcpUrl(url: string): void {
    this.mcpUrl = url;
  }

  /** A random token that lets an agent use the MCP tools as itself, for one turn. */
  issueTurnToken(agentId: string, roomId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.turnCallers.set(token, { agentId, roomId });
    return token;
  }

  revokeTurnToken(token: string): void {
    this.turnCallers.delete(token);
  }

  /** The agent a turn token belongs to, while its turn runs. */
  turnCaller(token: string | null): Caller | null {
    if (!token) return null;
    const c = this.turnCallers.get(token);
    return c ? { kind: 'agent', ...c } : null;
  }

  private emitApproval(a: Approval): void {
    this.emitEvent({ type: 'approval.updated', approval: a }, a.roomId);
  }

  /** Marks matching pending approvals expired. */
  private expireApprovals(pred: (a: Approval) => boolean, reason: string): void {
    for (const a of this.store.listApprovals('pending')) {
      if (!pred(a)) continue;
      if (this.store.decideApproval(a.id, 'expired', reason, nowIso())) this.emitApproval(this.store.getApproval(a.id)!);
    }
  }

  /** Approvals older than 7 days expire. */
  expireOldApprovals(now = Date.now()): void {
    this.expireApprovals((a) => now - Date.parse(a.createdAt) >= APPROVAL_TTL_MS, 'Not decided within 7 days');
  }

  /**
   * An agent asks the owner to approve publishing. One pending approval per agent per room.
   * Asking ends the matter for that turn; the agent gets a turn after the decision.
   */
  requestApproval(agentId: string, roomId: string, body: { title: unknown; details: unknown }, push: Approval['push'] = null): Approval {
    const room = this.mustRoom(roomId);
    const agent = this.record(agentId);
    if (!agent || !room.agentIds.includes(agentId)) throw new HubError(400, 'invalid_agent', `${agentId} is not in this room`);
    const title = str(body.title, 'title', { max: 200 }).trim();
    const details = typeof body.details === 'string' ? body.details : str(body.details, 'details');
    if (details.length > 20_000) throw new HubError(400, 'invalid_request', 'details is too long (at most 20,000 characters)');
    this.expireOldApprovals();
    if (this.store.listApprovals('pending').some((a) => a.agentId === agentId && a.roomId === roomId))
      throw new HubError(409, 'approval_pending', 'You already have a request waiting for the owner in this room. Wait for the decision');
    const a: Approval = { id: newId('apr'), roomId, agentId, title, details, push, status: 'pending', note: null, createdAt: nowIso(), decidedAt: null };
    this.store.insertApproval(a);
    this.emitApproval(a);
    this.postSystem(roomId, `${agent.name} asked the owner to approve: ${title.replace(/@/g, '')}. The owner decides in the Approvals list.`);
    return a;
  }

  /** Removes a request whose reply was never accepted, as if it had expired. */
  withdrawApproval(id: string): void {
    this.expireApprovals((a) => a.id === id, 'The reply with this request was not accepted');
  }

  listApprovals(status: unknown): Approval[] {
    this.expireOldApprovals();
    if (status !== null && status !== undefined && !['pending', 'approved', 'rejected', 'expired', 'failed'].includes(status as string))
      throw new HubError(400, 'invalid_request', 'status must be pending, approved, rejected, expired or failed');
    return this.store.listApprovals((status as ApprovalStatus | null) ?? null);
  }

  getApproval(id: string): Approval {
    const a = this.store.getApproval(id);
    if (!a) throw new HubError(404, 'unknown_approval', 'No approval with that id');
    return a;
  }

  /** The hub's own diff for a push approval; set by the team sharing code. */
  pushDiff: ((a: Approval) => Promise<ApprovalDiff>) | null = null;

  async approvalDiff(id: string): Promise<ApprovalDiff> {
    const a = this.getApproval(id);
    if (!a.push || !this.pushDiff) throw new HubError(404, 'no_diff', 'This approval has no push, so there is no diff');
    return this.pushDiff(a);
  }

  /** Runs an approved push; set by the team sharing code. Throws with a plain reason on failure. */
  pushApproved: ((a: Approval) => Promise<void>) | null = null;

  /** The owner decides, from a signed-in browser session only. Each approval is decided once. */
  async decideApproval(id: string, body: Record<string, unknown>): Promise<Approval> {
    this.expireOldApprovals();
    const a = this.getApproval(id);
    const decision = body.decision;
    if (decision !== 'approve' && decision !== 'reject') throw new HubError(400, 'invalid_request', "decision must be 'approve' or 'reject'");
    let note: string | null = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== 'string' || body.note.length > 2000) throw new HubError(400, 'invalid_request', 'note must be text of at most 2,000 characters');
      note = body.note.trim() || null;
    }
    if (a.status !== 'pending') throw new HubError(409, 'already_decided', `This approval is already ${a.status}`);
    const status = decision === 'approve' ? 'approved' : 'rejected';
    if (!this.store.decideApproval(id, status, note, nowIso())) throw new HubError(409, 'already_decided', 'This approval was already decided');
    let outcome = this.store.getApproval(id)!;
    this.emitApproval(outcome);
    let failure: string | null = null;
    if (status === 'approved' && outcome.push) {
      try {
        if (!this.pushApproved) throw new Error('The hub cannot push from here');
        await this.pushApproved(outcome);
      } catch (err) {
        failure = (err as Error).message || 'The push failed';
        this.store.setApprovalStatus(id, 'failed', note ? `${note}\n\nPush failed: ${failure}` : `Push failed: ${failure}`);
        outcome = this.store.getApproval(id)!;
        this.emitApproval(outcome);
      }
    }
    this.afterDecision(outcome, failure);
    return outcome;
  }

  /** Tells the agent the result in its room and gives it a turn there. */
  private afterDecision(a: Approval, failure: string | null): void {
    const room = this.store.getRoom(a.roomId);
    if (!room) return;
    const what = a.status === 'approved' ? 'approved' : a.status === 'failed' ? 'approved, but the push failed' : 'rejected';
    const lines = [`The owner ${what} the request "${a.title.replace(/@/g, '')}" from ${this.record(a.agentId)?.name ?? a.agentId}.`];
    if (a.push && a.status === 'approved') lines.push(`The hub pushed commit ${a.push.commit} to ${a.push.branch}.`);
    if (failure) lines.push(`Reason: ${failure}`);
    if (a.note && !failure) lines.push(`The owner's note: ${a.note}`);
    const msg = this.postSystem(room.id, lines.join(' '));
    if (room.agentIds.includes(a.agentId) && !room.paused) this.enqueue(room.id, [{ agentId: a.agentId, triggerId: msg.id }]);
  }

  // Notices ------------------------------------------------------------------------------------

  private noticeSeq = -1;
  private noticeTimer: NodeJS.Timeout | null = null;

  /** Records a notice and sends it on the app-wide socket. */
  addNotice(kind: Notice['kind'], text: string): Notice {
    const n: Notice = { id: newId('ntc'), kind, text, createdAt: nowIso() };
    this.store.insertNotice(n);
    this.pollNotices();
    return n;
  }

  listNotices(): Notice[] {
    return this.store.listNotices(50);
  }

  /**
   * Sends notices not yet sent, including those written to the database by the server's own
   * commands (`npm run sign-in-link`, `npm run owner-key`) while the hub runs.
   */
  pollNotices(): void {
    if (this.noticeSeq < 0) return;
    for (const { seq, notice } of this.store.noticesAfter(this.noticeSeq)) {
      this.noticeSeq = seq;
      this.emitEvent({ type: 'notice', notice }, null);
    }
  }

  /** Starts watching for notices from the commands. */
  watchNotices(intervalMs = 2000): void {
    this.noticeSeq = this.store.lastNoticeSeq();
    this.noticeTimer = setInterval(() => this.pollNotices(), intervalMs);
    this.noticeTimer.unref();
  }

  // Agents -------------------------------------------------------------------------------------

  private visibleAgents(): AgentRecord[] {
    return this.store.listAgents().filter((a) => this.mockAgents || a.provider !== 'mock');
  }

  private record(id: string): AgentRecord | null {
    const a = this.store.getAgent(id);
    if (!a || (a.provider === 'mock' && !this.mockAgents)) return null;
    return a;
  }

  /** Why an agent cannot run now, or null if it can. */
  private unavailableReason(a: AgentRecord): string | null {
    if (a.provider === 'grokbot') {
      const ks = this.keyState.get(a.id);
      if (ks?.error) return ks.error;
      if (!ks?.has) return 'No webhook key is stored for this Grok Bot. Edit the agent and enter its key';
      if (!this.gatewayEnabled) return this.gatewayOffReason;
      return null;
    }
    const fail = this.authFailures.get(a.provider);
    if (fail && fail.until > Date.now()) return fail.reason;
    const d = this.detections.get(a.provider);
    if (!this.drivers[a.provider]) return `No adapter for ${a.provider}`;
    if (!d) return 'Still checking whether this agent is installed';
    return d.available ? null : d.reason ?? 'Not available';
  }

  toAgent(a: AgentRecord): Agent {
    const reason = this.unavailableReason(a);
    const rooms = [...(this.busy.get(a.id) ?? [])];
    let webhookHost: string | null = null;
    if (a.provider === 'grokbot' && a.webhookUrl) {
      try {
        webhookHost = new URL(a.webhookUrl).host;
      } catch {
        webhookHost = null;
      }
    }
    return {
      id: a.id,
      name: a.name,
      provider: a.provider,
      model: a.model,
      status: reason ? 'unavailable' : rooms.length ? 'busy' : 'ready',
      busyRoomIds: rooms,
      statusReason: reason,
      instructions: a.instructions,
      webhookHost,
      hasWebhookKey: a.provider === 'grokbot' ? this.keyState.get(a.id)?.has === true : false,
      teamRoomId: a.teamRoomId,
    };
  }

  listAgents(): Agent[] {
    return this.visibleAgents().map((a) => this.toAgent(a));
  }

  getAgent(id: string): Agent | null {
    const a = this.record(id);
    return a ? this.toAgent(a) : null;
  }

  private emitAgent(id: string): void {
    const a = this.record(id);
    if (a) this.emitEvent({ type: 'agent.updated', agent: this.toAgent(a) }, null);
  }

  private async refreshKeyState(id: string): Promise<void> {
    try {
      const key = await this.secrets.get(id);
      this.keyState.set(id, { has: !!key, error: null });
    } catch (err) {
      this.keyState.set(id, { has: false, error: `The credential store is not available: ${(err as Error).message}` });
    }
  }

  /** null, empty or blank means the provider default, stored as null. */
  private modelField(v: unknown): string | null {
    if (v == null) return null;
    if (typeof v !== 'string') throw new HubError(400, 'invalid_request', 'model must be a string or null');
    if (!v.trim()) return null;
    if (v.length > 200) throw new HubError(400, 'invalid_request', 'model is too long');
    return v.trim();
  }

  private makeAgentId(name: string, provider: Provider): string {
    const base = slugify(name) || provider;
    const taken = (id: string) => id === 'all' || this.store.agentIdUsed(id);
    if (!taken(base)) return base;
    for (let n = 2; ; n++) {
      const id = `${base}-${n}`;
      if (!taken(id)) return id;
    }
  }

  private async validWebhookUrl(v: unknown): Promise<string> {
    if (typeof v !== 'string' || !v.trim()) throw new HubError(400, 'invalid_webhook', 'webhookUrl is required for a Grok Bot');
    const problem = await checkWebhookUrl(v.trim(), this.allowUnsafeWebhooks);
    if (problem) throw new HubError(400, 'invalid_webhook', problem);
    return v.trim();
  }

  async createAgent(body: Record<string, unknown>): Promise<Agent> {
    const name = nameField(body.name);
    const provider = body.provider as Provider;
    if (!PROVIDERS.includes(provider) || (provider === 'mock' && !this.mockAgents))
      throw new HubError(400, 'invalid_provider', 'provider must be one of claude, gemini, grok, grokbot or gpt');
    const model = this.modelField(body.model);
    const instructions = body.instructions == null ? '' : str(body.instructions, 'instructions', { allowEmpty: true, max: 20_000 });
    let webhookUrl: string | null = null;
    let key: string | null = null;
    if (provider === 'grokbot') {
      webhookUrl = await this.validWebhookUrl(body.webhookUrl);
      if (typeof body.webhookKey !== 'string' || !body.webhookKey.trim())
        throw new HubError(400, 'invalid_webhook', 'webhookKey is required for a Grok Bot');
      key = body.webhookKey.trim();
    } else if (body.webhookUrl != null || body.webhookKey != null) {
      throw new HubError(400, 'invalid_webhook', 'webhookUrl and webhookKey are only for Grok Bots');
    }
    const id = this.makeAgentId(name, provider);
    if (key) {
      try {
        await this.secrets.set(id, key);
      } catch (err) {
        throw new HubError(503, 'credential_store_unavailable', (err as Error).message);
      }
      this.keyState.set(id, { has: true, error: null });
    }
    this.store.insertAgent({ id, name, provider, model, instructions, webhookUrl, teamRoomId: null, createdAt: nowIso() });
    this.emitAgent(id);
    return this.getAgent(id)!;
  }

  async updateAgent(id: string, body: Record<string, unknown>): Promise<Agent> {
    const a = this.record(id);
    if (!a) throw new HubError(404, 'not_found', 'No such agent');
    if (a.provider === 'mock') throw new HubError(409, 'builtin_agent', 'Mock agents cannot be edited');
    const next = { ...a };
    if (body.name !== undefined) next.name = nameField(body.name);
    if (body.model !== undefined) next.model = this.modelField(body.model);
    if (body.instructions !== undefined) next.instructions = str(body.instructions, 'instructions', { allowEmpty: true, max: 20_000 });
    let key: string | null = null;
    if (body.webhookUrl !== undefined || body.webhookKey !== undefined) {
      if (a.provider !== 'grokbot') throw new HubError(400, 'invalid_webhook', 'webhookUrl and webhookKey are only for Grok Bots');
      if (body.webhookUrl !== undefined) next.webhookUrl = await this.validWebhookUrl(body.webhookUrl);
      if (body.webhookKey !== undefined) {
        if (typeof body.webhookKey !== 'string' || !body.webhookKey.trim())
          throw new HubError(400, 'invalid_webhook', 'webhookKey cannot be empty');
        key = body.webhookKey.trim();
      }
    }
    if (key) {
      try {
        await this.secrets.set(id, key);
      } catch (err) {
        throw new HubError(503, 'credential_store_unavailable', (err as Error).message);
      }
      this.keyState.set(id, { has: true, error: null });
    }
    this.store.updateAgent(next);
    this.emitAgent(id);
    return this.getAgent(id)!;
  }

  async deleteAgent(id: string): Promise<void> {
    const a = this.record(id);
    if (!a) throw new HubError(404, 'not_found', 'No such agent');
    if (a.provider === 'mock') throw new HubError(409, 'builtin_agent', 'Mock agents cannot be deleted');
    // Stop its turns and drop its queued turns everywhere.
    for (const [roomId, rt] of this.runtimes) {
      this.dropQueued(rt, (q) => q.agentId === id, 'The agent was deleted');
      if (rt.running?.agentId === id) rt.running.abort.abort();
      void roomId;
    }
    for (const room of this.store.listRooms()) {
      if (room.agentIds.includes(id)) {
        this.store.updateRoom(room.id, { agentIds: room.agentIds.filter((x) => x !== id) });
        this.emitRoom(room.id);
      }
      for (const t of this.store.listTasks(room.id)) {
        if (t.assigneeId === id) {
          const nt = { ...t, assigneeId: null };
          this.store.updateTask(nt);
          this.emitEvent({ type: 'task.updated', task: nt }, room.id);
        }
      }
    }
    if (a.provider === 'grokbot') {
      try {
        await this.secrets.delete(id);
      } catch {
        // The agent is deleted either way; a leftover key cannot be used without its agent.
      }
      this.keyState.delete(id);
    }
    this.store.deleteAgent(id);
    this.busy.delete(id);
    this.emitEvent({ type: 'agent.deleted', agentId: id }, null);
  }

  // Rooms --------------------------------------------------------------------------------------

  listRooms(): Room[] {
    return this.store.listRooms();
  }

  getRoom(id: string): Room | null {
    return this.store.getRoom(id);
  }

  private mustRoom(id: string): Room {
    const r = this.store.getRoom(id);
    if (!r) throw new HubError(404, 'not_found', 'No such room');
    return r;
  }

  private emitRoom(id: string): void {
    const r = this.store.getRoom(id);
    if (r) this.emitEvent({ type: 'room.updated', room: r }, id);
  }

  private agentIdsField(v: unknown): string[] {
    if (!Array.isArray(v) || v.length === 0) throw new HubError(400, 'invalid_agent', 'agentIds needs at least one agent');
    const out: string[] = [];
    for (const id of v) {
      if (typeof id !== 'string' || !this.record(id)) throw new HubError(400, 'invalid_agent', `Unknown agent: ${String(id)}`);
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  private accessField(v: unknown): Access {
    if (v !== 'read' && v !== 'edit') throw new HubError(400, 'invalid_request', "access must be 'read' or 'edit'");
    return v;
  }

  private recallField(v: unknown): boolean {
    if (typeof v !== 'boolean') throw new HubError(400, 'invalid_request', 'recall must be true or false');
    return v;
  }

  /** Remembers that a room has had a Grok Bot (kept for reference; recall checks the room now). */
  private noteGrokBots(roomId: string, agentIds: string[]): void {
    if (agentIds.some((a) => this.record(a)?.provider === 'grokbot')) this.store.markHadGrokBot(roomId);
  }

  /** Rooms with recall on and a Grok Bot in them right now. Removing the last bot stops recall at once. */
  private recallable(): Room[] {
    return this.store
      .listRooms()
      .filter((r) => r.recall && r.agentIds.some((a) => { const rec = this.record(a); return !!rec && rec.provider === 'grokbot'; }));
  }

  /** Rooms a Grok Bot may look up with recall. */
  recallRooms(): { id: string; name: string }[] {
    return this.recallable().map((r) => ({ id: r.id, name: r.name }));
  }

  /**
   * Latest messages of a recall room, found by id or name. A room with recall off, or with no
   * Grok Bot in it now, gives the same error as one that does not exist.
   */
  recallMessages(ref: string, limit: number): Message[] {
    const rooms = this.recallable();
    let matches = rooms.filter((r) => r.id === ref);
    if (!matches.length) matches = rooms.filter((r) => r.name.trim().toLowerCase() === ref.trim().toLowerCase());
    if (!matches.length) throw new HubError(404, 'unknown_room', 'No room with that name or id can be recalled');
    if (matches.length > 1) throw new HubError(409, 'ambiguous_room', 'Several rooms have that name. Call recall without room to list them, then use the id');
    const msgs = this.store.listMessages(matches[0]!.id, null, limit + 5) ?? [];
    return msgs.filter((m) => !(m.status === 'streaming' && !this.liveText.get(m.id))).map((m) => this.withLive(m)).slice(-limit);
  }

  roomFolder(room: Room): string {
    return room.projectPath ?? path.join(this.dataDir, 'rooms', room.id);
  }

  createRoom(body: Record<string, unknown>): Room {
    const name = str(body.name, 'name', { max: 200 }).trim();
    const agentIds = this.agentIdsField(body.agentIds);
    const projectPath = body.projectPath == null || body.projectPath === '' ? null : validateProjectPath(body.projectPath);
    const access = body.access === undefined ? 'read' : this.accessField(body.access);
    const recall = body.recall === undefined ? true : this.recallField(body.recall);
    const room: Room = {
      id: newId('room'),
      name,
      projectPath,
      agentIds,
      paused: false,
      createdAt: nowIso(),
      access,
      recall,
      shareToGitHub: false,
      team: null,
    };
    if (!projectPath) mkdirSync(this.roomFolder(room), { recursive: true });
    this.store.insertRoom(room);
    this.noteGrokBots(room.id, agentIds);
    this.emitEvent({ type: 'room.updated', room }, room.id);
    return room;
  }

  updateRoom(id: string, body: Record<string, unknown>): Room {
    const room = this.mustRoom(id);
    const fields: { name?: string; agentIds?: string[]; access?: Access; recall?: boolean } = {};
    if (body.name !== undefined) fields.name = str(body.name, 'name', { max: 200 }).trim();
    if (body.agentIds !== undefined) fields.agentIds = this.agentIdsField(body.agentIds);
    if (body.access !== undefined) fields.access = this.accessField(body.access);
    if (body.recall !== undefined) fields.recall = this.recallField(body.recall);
    if (fields.agentIds) {
      this.noteGrokBots(id, fields.agentIds);
      const removed = room.agentIds.filter((a) => !fields.agentIds!.includes(a));
      const rt = this.runtimes.get(id);
      if (rt && removed.length) {
        this.dropQueued(rt, (q) => removed.includes(q.agentId), 'The agent was removed from the room');
        if (rt.running && removed.includes(rt.running.agentId)) rt.running.abort.abort();
      }
    }
    this.store.updateRoom(id, fields);
    this.emitRoom(id);
    return this.mustRoom(id);
  }

  deleteRoom(id: string): void {
    const room = this.mustRoom(id);
    this.stopRoom(id);
    this.runtimes.delete(id);
    this.store.deleteRoom(id);
    if (!room.projectPath) {
      try {
        rmSync(this.roomFolder(room), { recursive: true, force: true });
      } catch {
        // A process may still hold a file; the folder is harmless.
      }
    }
    this.emitEvent({ type: 'room.deleted', roomId: id }, id);
  }

  // Messages -----------------------------------------------------------------------------------

  private withLive(m: Message): Message {
    const live = this.liveText.get(m.id);
    return live !== undefined ? { ...m, text: live } : m;
  }

  listMessages(roomId: string, before: string | null, limit: number): Message[] {
    this.mustRoom(roomId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HubError(400, 'invalid_request', 'limit must be 1 to 200');
    const msgs = this.store.listMessages(roomId, before, limit);
    if (!msgs) throw new HubError(400, 'invalid_cursor', 'before is not a message in this room');
    return msgs.map((m) => this.withLive(m));
  }

  getMessage(id: string): Message | null {
    const m = this.store.getMessage(id);
    return m ? this.withLive(m) : null;
  }

  private insert(roomId: string, author: Author, text: string, replyTo: string | null, status: Message['status'] = 'complete', error: string | null = null): Message {
    const m: Message = { id: newId('msg'), roomId, author, text, status, error, replyTo, createdAt: nowIso() };
    this.store.insertMessage(m);
    this.emitEvent({ type: 'message.created', message: m }, roomId);
    return m;
  }

  postSystem(roomId: string, text: string): Message {
    return this.insert(roomId, { kind: 'system', id: null, name: 'System' }, text, null);
  }

  private replyToField(roomId: string, v: unknown): string | null {
    if (v == null) return null;
    if (typeof v !== 'string') throw new HubError(400, 'invalid_request', 'replyTo must be a message id');
    const m = this.store.getMessage(v);
    if (!m || m.roomId !== roomId) throw new HubError(400, 'invalid_request', 'replyTo is not a message in this room');
    return v;
  }

  /** A message from the owner, through REST. Resets the turn count and clears the pause. */
  postUserMessage(roomId: string, body: Record<string, unknown>): Message {
    const room = this.mustRoom(roomId);
    const text = str(body.text, 'text');
    const replyTo = this.replyToField(roomId, body.replyTo);
    this.store.setStreak(roomId, 0);
    if (room.paused) {
      this.store.updateRoom(roomId, { paused: false });
      this.emitRoom(roomId);
    }
    const msg = this.insert(roomId, { kind: 'user', id: null, name: 'You' }, text, replyTo);
    if (room.agentIds.length === 0) {
      this.postSystem(roomId, 'This room has no agents. Add an agent to the room to get a reply.');
      return msg;
    }
    const { targets, unknown } = resolveMentions(text, room.agentIds, null);
    this.reportUnknown(roomId, unknown);
    const hasMention = targets.length > 0 || unknown.length > 0;
    const queue = hasMention ? targets : [room.agentIds[0]!];
    this.enqueue(roomId, queue.map((agentId) => ({ agentId, triggerId: msg.id })));
    return msg;
  }

  /** The room an agent caller may use; other rooms give the same error as unknown ones. */
  agentRoom(caller: Caller, roomId: unknown): string {
    if (caller.kind !== 'agent') return String(roomId);
    // Agents may leave it out or give the room's name; either means their own room.
    const own = this.store.getRoom(caller.roomId);
    const byName = typeof roomId === 'string' && !!own && roomId.trim().toLowerCase() === own.name.trim().toLowerCase();
    if (roomId !== undefined && roomId !== null && roomId !== '' && roomId !== caller.roomId && !byName) throw new HubError(404, 'unknown_room', 'You can use only the room of your current turn');
    return caller.roomId;
  }

  taskRoom(taskId: string): string | null {
    return this.store.getTask(taskId)?.roomId ?? null;
  }

  /**
   * A message an agent posts with its MCP tools during its turn: it carries the agent's id and
   * name, and its mentions hand off like mentions in a reply.
   */
  postAgentToolMessage(agentId: string, roomId: string, body: Record<string, unknown>): Message {
    const room = this.mustRoom(roomId);
    const agent = this.record(agentId);
    if (!agent || !room.agentIds.includes(agentId)) throw new HubError(400, 'invalid_agent', `${agentId} is not in this room`);
    const text = str(body.text, 'text');
    const replyTo = this.replyToField(roomId, body.replyTo);
    const msg = this.insert(roomId, { kind: 'agent', id: agent.id, name: agent.name }, text, replyTo);
    if (!room.paused) {
      const { targets, unknown } = resolveMentions(text, room.agentIds, agent.id);
      this.reportUnknown(roomId, unknown);
      this.enqueue(roomId, targets.map((id) => ({ agentId: id, triggerId: msg.id })));
    }
    return msg;
  }

  /** A message from an MCP client. It can mention agents but does not count as the owner. */
  postMcpMessage(roomId: string, body: Record<string, unknown>, clientName: string): Message {
    const room = this.mustRoom(roomId);
    const text = str(body.text, 'text');
    const replyTo = this.replyToField(roomId, body.replyTo);
    const msg = this.insert(roomId, this.mcpAuthor(clientName), text, replyTo);
    if (!room.paused) {
      const { targets, unknown } = resolveMentions(text, room.agentIds, null);
      this.reportUnknown(roomId, unknown);
      this.enqueue(roomId, targets.map((agentId) => ({ agentId, triggerId: msg.id })));
    }
    return msg;
  }

  mcpAuthor(clientName: string): Author {
    const name = clientName.trim() || 'MCP client';
    return { kind: 'agent', id: null, name: `${name} (MCP)` };
  }

  /**
   * Posts a message for one agent and waits for its reply, up to timeoutSeconds.
   * On timeout returns the reply as it stands; the turn continues.
   */
  async askAgent(roomId: string, agentId: string, text: string, timeoutSeconds: number, clientName: string): Promise<Message> {
    const room = this.mustRoom(roomId);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600)
      throw new HubError(400, 'invalid_request', 'timeoutSeconds must be 1 to 600');
    if (room.paused) throw new HubError(409, 'room_paused', 'The room is paused. The owner must post a message to continue');
    if (!room.agentIds.includes(agentId)) throw new HubError(400, 'invalid_agent', `${agentId} is not in this room`);
    str(text, 'text');
    const msg = this.insert(roomId, this.mcpAuthor(clientName), text, null);
    const { targets, unknown } = resolveMentions(text, room.agentIds, null);
    this.reportUnknown(roomId, unknown);
    return new Promise<Message>((resolve, reject) => {
      let current: Message | null = null;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (current) resolve(this.getMessage(current.id) ?? current);
        else reject(new HubError(504, 'timeout', 'The agent has not started its reply yet. Read replies later with read_messages'));
      }, timeoutSeconds * 1000);
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const waiter: Waiter = {
        onStart: (m) => {
          current = m;
        },
        onEnd: (m) => done(() => resolve(m)),
        onCancel: (reason) => done(() => reject(new HubError(409, 'turn_cancelled', reason))),
      };
      const turns: QueuedTurn[] = [{ agentId, triggerId: msg.id, waiter }];
      for (const t of targets) if (t !== agentId) turns.push({ agentId: t, triggerId: msg.id });
      this.enqueue(roomId, turns);
    });
  }

  private reportUnknown(roomId: string, unknown: string[]): void {
    if (unknown.length)
      this.postSystem(roomId, `Not in this room: ${unknown.map((u) => '@' + u).join(', ')}. No reply was started for ${unknown.length > 1 ? 'them' : 'it'}.`);
  }

  // Turn-taking --------------------------------------------------------------------------------

  private runtime(roomId: string): RoomRuntime {
    let rt = this.runtimes.get(roomId);
    if (!rt) {
      rt = { queue: [], running: null };
      this.runtimes.set(roomId, rt);
    }
    return rt;
  }

  private dropQueued(rt: RoomRuntime, pred: (q: QueuedTurn) => boolean, reason: string): void {
    const keep: QueuedTurn[] = [];
    for (const q of rt.queue) {
      if (pred(q)) q.waiter?.onCancel(reason);
      else keep.push(q);
    }
    rt.queue = keep;
  }

  private enqueue(roomId: string, turns: QueuedTurn[]): void {
    if (!turns.length) return;
    const rt = this.runtime(roomId);
    rt.queue.push(...turns);
    this.pump(roomId);
  }

  /** Whether a turn is running or queued in the room. */
  isActive(roomId: string): boolean {
    const rt = this.runtimes.get(roomId);
    return !!rt && (!!rt.running || rt.queue.length > 0);
  }

  /** Stops the running turn and drops the queue. Pending approvals in the room expire. */
  stopRoom(roomId: string, opts: { expireApprovals?: boolean } = {}): void {
    this.mustRoom(roomId);
    if (opts.expireApprovals ?? true) this.expireApprovals((a) => a.roomId === roomId, 'The room was stopped');
    const rt = this.runtimes.get(roomId);
    if (!rt) return;
    this.dropQueued(rt, () => true, 'The room was stopped');
    rt.running?.abort.abort();
  }

  private pump(roomId: string): void {
    const rt = this.runtimes.get(roomId);
    if (!rt || rt.running || rt.queue.length === 0) return;
    const room = this.store.getRoom(roomId);
    if (!room) {
      this.dropQueued(rt, () => true, 'The room was deleted');
      return;
    }
    if (room.paused) {
      this.dropQueued(rt, () => true, 'The room is paused');
      return;
    }
    if (this.store.getStreak(roomId) >= this.turnLimit) {
      this.dropQueued(rt, () => true, 'The room paused after too many agent turns in a row');
      this.store.updateRoom(roomId, { paused: true });
      this.emitRoom(roomId);
      this.postSystem(
        roomId,
        `Paused after ${this.turnLimit} agent turns in a row, to protect your usage. Send a message to continue.`,
      );
      return;
    }
    const next = rt.queue.shift()!;
    const running: RunningTurn = { agentId: next.agentId, abort: new AbortController(), messageId: null };
    rt.running = running;
    void this.runTurn(room, next, running).finally(() => {
      if (rt.running === running) rt.running = null;
      this.pump(roomId);
    });
  }

  private setBusy(agentId: string, roomId: string, on: boolean): void {
    let set = this.busy.get(agentId);
    if (!set) this.busy.set(agentId, (set = new Set()));
    if (on) set.add(roomId);
    else set.delete(roomId);
    this.emitAgent(agentId);
  }

  private async runTurn(room: Room, turn: QueuedTurn, running: RunningTurn): Promise<void> {
    const agent = this.record(turn.agentId);
    const trigger = this.store.getMessage(turn.triggerId);
    if (!agent || !trigger || !room.agentIds.includes(agent.id)) {
      turn.waiter?.onCancel('The agent is no longer in the room');
      return;
    }
    const cwd = this.roomFolder(room);
    const canEdit = room.access === 'edit' || !room.projectPath;
    // Locks: edit turns in the same or nested folders, and one turn per Grok Bot.
    const folders = room.access === 'edit' && room.projectPath ? [folderKey(room.projectPath)] : [];
    const names = agent.provider === 'grokbot' ? [`bot:${agent.id}`] : [];
    let release: () => void;
    try {
      release = await this.locks.acquire(folders, names, running.abort.signal);
    } catch {
      turn.waiter?.onCancel('The room was stopped');
      return;
    }
    try {
      // The room may have changed while waiting.
      const current = this.store.getRoom(room.id);
      if (!current || !current.agentIds.includes(agent.id) || running.abort.signal.aborted) {
        turn.waiter?.onCancel('The turn was cancelled');
        return;
      }
      this.store.setStreak(room.id, this.store.getStreak(room.id) + 1);
      const author: Author = { kind: 'agent', id: agent.id, name: agent.name };
      const reason = this.unavailableReason(agent);
      if (reason) {
        const failed = this.insert(room.id, author, '', trigger.id, 'failed', reason);
        turn.waiter?.onStart(failed);
        this.addUsage(room.id, agent.id, { inputTokens: null, outputTokens: null });
        turn.waiter?.onEnd(failed);
        return;
      }
      const msg = this.insert(room.id, author, '', trigger.id, 'streaming');
      running.messageId = msg.id;
      turn.waiter?.onStart(msg);
      this.liveText.set(msg.id, '');
      this.setBusy(agent.id, room.id, true);
      let final: Message;
      let result: TurnResult = { inputTokens: null, outputTokens: null };
      let turnToken: string | null = null;
      try {
        const driver = this.drivers[agent.provider]!;
        let webhook: { url: string; key: string } | undefined;
        if (agent.provider === 'grokbot') {
          const key = await this.secrets.get(agent.id).catch(() => null);
          if (!key || !agent.webhookUrl) throw new AdapterError('The webhook key or URL for this Grok Bot is missing');
          webhook = { url: agent.webhookUrl, key };
        }
        if (this.mcpUrl && MCP_PROVIDERS.has(agent.provider)) {
          turnToken = this.issueTurnToken(agent.id, room.id);
        }
        const history = this.store.listMessages(room.id, null, 40) ?? [];
        const roomAgents = current.agentIds
          .map((id) => this.record(id))
          .filter((a): a is AgentRecord => !!a)
          .map((a) => ({ id: a.id, name: a.name }));
        result = await driver.run({
          agentId: agent.id,
          agentName: agent.name,
          model: agent.model,
          instructions: agent.instructions,
          access: canEdit ? 'edit' : 'read',
          projectPath: current.projectPath,
          roomId: room.id,
          roomName: current.name,
          messageId: msg.id,
          prompt: buildPrompt({
            agent,
            roomName: current.name,
            others: roomAgents.filter((a) => a.id !== agent.id),
            cwd,
            canEdit,
            history: history.filter((m) => m.id !== msg.id),
            trigger,
            tools: !!turnToken,
            roomId: room.id,
          }),
          trigger: { id: trigger.id, authorName: trigger.author.name, authorKind: trigger.author.kind, text: trigger.text },
          roomAgents,
          cwd,
          hubFolder: !current.projectPath,
          signal: running.abort.signal,
          onDelta: (text) => {
            if (!text || running.abort.signal.aborted) return;
            const before = this.liveText.get(msg.id) ?? '';
            this.liveText.set(msg.id, before + text);
            this.store.setMessageText(msg.id, before + text);
            this.emitEvent({ type: 'message.delta', messageId: msg.id, offset: before.length, text }, room.id);
          },
          postSystem: (text) => {
            this.postSystem(room.id, text);
          },
          webhook,
          mcp: turnToken && this.mcpUrl ? { url: this.mcpUrl, token: turnToken } : undefined,
        });
        final = { ...msg, text: this.liveText.get(msg.id) ?? '', status: running.abort.signal.aborted ? 'stopped' : 'complete' };
      } catch (err) {
        const text = this.liveText.get(msg.id) ?? '';
        if (running.abort.signal.aborted || isAbort(err)) {
          final = { ...msg, text, status: 'stopped' };
        } else {
          const message = err instanceof Error ? err.message : String(err);
          final = { ...msg, text, status: 'failed', error: message || 'The agent failed' };
          if (err instanceof AdapterError && err.authProblem && agent.provider !== 'grokbot') {
            this.authFailures.set(agent.provider, { reason: message, until: Date.now() + AUTH_FAILURE_MS });
          }
        }
      }
      if (turnToken) this.revokeTurnToken(turnToken);
      this.liveText.delete(msg.id);
      if (this.store.getMessage(msg.id)) {
        this.store.updateMessage(final);
        this.emitEvent({ type: 'message.updated', message: final }, room.id);
        this.addUsage(room.id, agent.id, result);
      }
      this.setBusy(agent.id, room.id, false);
      turn.waiter?.onEnd(final);
      // Hand-off: mentions in a completed reply queue more turns.
      if (final.status === 'complete' && final.text) {
        const latest = this.store.getRoom(room.id);
        if (latest && !latest.paused) {
          const { targets, unknown } = resolveMentions(final.text, latest.agentIds, agent.id);
          this.reportUnknown(room.id, unknown);
          const rt = this.runtime(room.id);
          rt.queue.push(...targets.map((agentId) => ({ agentId, triggerId: final.id })));
        }
      }
    } finally {
      release();
    }
  }

  private addUsage(roomId: string, agentId: string, r: TurnResult): void {
    if (!this.store.getRoom(roomId)) return;
    const usage = this.store.addUsage(roomId, agentId, r.inputTokens, r.outputTokens);
    this.emitEvent({ type: 'usage.updated', usage }, roomId);
  }

  // Tasks and usage ----------------------------------------------------------------------------

  listTasks(roomId: string): Task[] {
    this.mustRoom(roomId);
    return this.store.listTasks(roomId);
  }

  private assigneeField(room: Room, v: unknown): string | null {
    if (v == null) return null;
    if (typeof v !== 'string' || !this.record(v)) throw new HubError(400, 'invalid_agent', `Unknown agent: ${String(v)}`);
    return v;
  }

  createTask(roomId: string, body: Record<string, unknown>): Task {
    const room = this.mustRoom(roomId);
    const task: Task = {
      id: newId('task'),
      roomId,
      title: str(body.title, 'title', { max: 500 }).trim(),
      assigneeId: this.assigneeField(room, body.assigneeId),
      status: 'todo',
      createdAt: nowIso(),
    };
    this.store.insertTask(task);
    this.emitEvent({ type: 'task.updated', task }, roomId);
    return task;
  }

  updateTask(id: string, body: Record<string, unknown>): Task {
    const t = this.store.getTask(id);
    if (!t) throw new HubError(404, 'not_found', 'No such task');
    const room = this.mustRoom(t.roomId);
    const next = { ...t };
    if (body.title !== undefined) next.title = str(body.title, 'title', { max: 500 }).trim();
    if (body.assigneeId !== undefined) next.assigneeId = this.assigneeField(room, body.assigneeId);
    if (body.status !== undefined) {
      if (!['todo', 'doing', 'done'].includes(body.status as string))
        throw new HubError(400, 'invalid_request', "status must be 'todo', 'doing' or 'done'");
      next.status = body.status as TaskStatus;
    }
    this.store.updateTask(next);
    this.emitEvent({ type: 'task.updated', task: next }, t.roomId);
    return next;
  }

  listUsage(roomId: string): Usage[] {
    const room = this.mustRoom(roomId);
    const rows = this.store.listUsage(roomId);
    const seen = new Set(rows.map((r) => r.agentId));
    for (const id of room.agentIds) if (!seen.has(id)) rows.push({ agentId: id, turns: 0, inputTokens: null, outputTokens: null });
    return rows;
  }

  /** Stops every running turn, for shutdown. */
  stopAll(): void {
    if (this.noticeTimer) clearInterval(this.noticeTimer);
    for (const id of this.runtimes.keys()) {
      try {
        this.stopRoom(id, { expireApprovals: false });
      } catch {
        // room already gone
      }
    }
  }

  static isLocalProvider(p: Provider): boolean {
    return LOCAL_PROVIDERS.includes(p);
  }
}
