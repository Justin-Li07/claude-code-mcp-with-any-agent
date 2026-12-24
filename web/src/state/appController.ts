import { ApiError, isSignedOutError, type AgentCreate, type AgentQuickCreate, type AgentPatch, type Api, type ApprovalDecision } from '../api/client';
import type { AfkSession, Agent, Approval, ApprovalDiff, HubEvent, Notice, Room } from '../api/types';
import { LiveSocket, type WebSocketCtor } from './liveSocket';
import { Store } from './store';

export interface AppState {
  agents: Agent[];
  rooms: Room[];
  loaded: boolean;
  conn: 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'gone';
  error: string | null;
  // Phase 2
  /**
   * unknown: checking; signingIn: exchanging the link's code; signedIn; signedOut: the hub said
   * 401 not_signed_in, so show the signed-out screen (the owner opens a new link from server/).
   */
  auth: 'unknown' | 'signingIn' | 'signedIn' | 'signedOut';
  /**
   * Why the sign-in link did not work: invalid_code (unknown, used or expired: the hub does not
   * say which), network, or error. null if there was no link or it worked. The code itself is never kept.
   */
  signInFailed: 'invalid_code' | 'network' | 'error' | null;
  /** Pending approvals from the last sync plus any seen since (any status), newest first. */
  approvals: Approval[];
  /** True once the full history (GET /api/approvals) has been loaded with loadApprovalHistory. */
  approvalHistoryLoaded: boolean;
  /** Newest first, at most 50. */
  notices: Notice[];
  // Phase 3
  /** Each ordinary room's newest AFK session, by room id, so the sidebar shows running ones from any project. */
  afk: Record<string, AfkSession>;
}

export function applyAppEvent(s: AppState, e: HubEvent): AppState {
  switch (e.type) {
    case 'agent.updated':
      return { ...s, agents: upsertById(s.agents, e.agent) };
    case 'agent.deleted':
      return {
        ...s,
        agents: s.agents.filter((a) => a.id !== e.agentId),
        rooms: s.rooms.map((r) =>
          r.agentIds.includes(e.agentId) ? { ...r, agentIds: r.agentIds.filter((x) => x !== e.agentId) } : r,
        ),
      };
    case 'room.updated':
      return { ...s, rooms: upsertById(s.rooms, e.room) };
    case 'room.deleted': {
      // A deleted parent takes its team rooms with it; the hub sends room.deleted for each.
      const afk = { ...s.afk };
      delete afk[e.roomId];
      return { ...s, rooms: s.rooms.filter((r) => r.id !== e.roomId), afk };
    }
    case 'afk.updated': {
      const held = s.afk[e.session.roomId];
      // Keep the newest session per room; an update to an older one does not replace it.
      if (held && held.id !== e.session.id && held.startedAt > e.session.startedAt) return s;
      return { ...s, afk: { ...s.afk, [e.session.roomId]: e.session } };
    }
    case 'approval.updated': {
      const held = s.approvals.find((a) => a.id === e.approval.id);
      // A status only moves forward: an event that arrives after the answer to the decision is older.
      if (held && STATUS_STEP[held.status] > STATUS_STEP[e.approval.status]) return s;
      return { ...s, approvals: upsertNewestFirst(s.approvals, e.approval) };
    }
    case 'notice':
      return {
        ...s,
        notices: upsertNewestFirst(s.notices, e.notice).slice(0, MAX_NOTICES),
      };
    default:
      return s;
  }
}

const MAX_NOTICES = 50;
/** App-wide events arriving within this many ms are applied together (about one frame). */
export const APP_EVENT_BATCH_MS = 16;

function newestFirst<T extends { createdAt: string; id: string }>(list: T[]): T[] {
  return list.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** Replace in place if held; otherwise put it first (events arrive newest last, even within one millisecond). */
function upsertNewestFirst<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [item, ...list];
  const next = list.slice();
  next[i] = item;
  return next;
}

const STATUS_STEP: Record<Approval['status'], number> = { pending: 0, pushing: 1, approved: 2, rejected: 2, expired: 2, failed: 2 };

/** Statuses only move forward (pending, then pushing, then settled), so of two copies the later step wins; on a tie, `fresh`. */
export function laterApproval(held: Approval | undefined, fresh: Approval): Approval {
  return held && STATUS_STEP[held.status] > STATUS_STEP[fresh.status] ? held : fresh;
}

/** Fresh lists from the hub, but never a copy older than the one held. */
function freshOverHeld(held: Approval[], fresh: Approval[]): Approval[] {
  const byId = new Map(held.map((a) => [a.id, a]));
  return fresh.map((a) => laterApproval(byId.get(a.id), a));
}

/**
 * After a sync: the fresh pending and pushing lists, plus settled approvals we already hold. Held
 * pending or pushing ones that are in neither list were settled while away: they are dropped until
 * the history is loaded again. Without a pushing list (an older hub), held pushing ones stay.
 */
export function mergeApprovals(held: Approval[], pending: Approval[], pushing: Approval[] | null = null): Approval[] {
  const fresh = freshOverHeld(held, [...pending, ...(pushing ?? [])]);
  const ids = new Set(fresh.map((a) => a.id));
  return newestFirst([...fresh, ...held.filter((a) => !ids.has(a.id) && a.status !== 'pending' && (pushing === null || a.status !== 'pushing'))]);
}

/** Held approvals that were pushing but are in neither fresh list: settled while away, outcome unknown here. */
function settledWhileAway(held: Approval[], pending: Approval[], pushing: Approval[] | null): boolean {
  if (!pushing) return false;
  const ids = new Set([...pending, ...pushing].map((a) => a.id));
  return held.some((a) => a.status === 'pushing' && !ids.has(a.id));
}

// ---------------------------------------------------------------- selectors for screens

export function pendingApprovals(s: AppState, roomId?: string): Approval[] {
  return s.approvals.filter((a) => a.status === 'pending' && (roomId === undefined || a.roomId === roomId));
}

/** Pushes the hub is making now: not waiting for the owner, not settled either. */
export function pushingApprovals(s: AppState): Approval[] {
  return s.approvals.filter((a) => a.status === 'pushing');
}

/** Running AFK sessions, oldest start first. */
export function runningAfk(s: AppState): AfkSession[] {
  return Object.values(s.afk)
    .filter((x) => x.status === 'running' && s.rooms.some((r) => r.id === x.roomId))
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

export function approvalsForRoom(s: AppState, roomId: string): Approval[] {
  return s.approvals.filter((a) => a.roomId === roomId);
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

/** App-wide state for the sidebar and agents screen, fed by `/ws` without a room id. */
export class AppController {
  readonly store = new Store<AppState>({
    agents: [],
    rooms: [],
    loaded: false,
    conn: 'connecting',
    error: null,
    auth: 'unknown',
    signInFailed: null,
    approvals: [],
    approvalHistoryLoaded: false,
    notices: [],
    afk: {},
  });
  private socket: LiveSocket;
  private probing = false;
  private started = false;
  /**
   * Events from the app-wide socket wait here briefly and are applied together. Each store
   * update re-renders the sidebar and the open screen, so applying a burst of N room events one
   * by one cost N renders of a growing list and stalled the page for seconds.
   */
  private queued: HubEvent[] = [];
  /** Parts with their own state (such as the Grok Bot connection) listen to raw app-wide events here. */
  private eventListeners = new Set<(e: HubEvent) => void>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly api: Api,
    wsUrl: string,
    WebSocketImpl?: WebSocketCtor,
    delays?: number[],
    /** How long app-wide events may wait to be applied together, in ms. */
    private readonly batchMs = APP_EVENT_BATCH_MS,
  ) {
    this.socket = new LiveSocket({
      url: wsUrl,
      WebSocketImpl,
      session: api.session,
      delays,
      onOpen: async () => {
        // Events from before this sync are older than what it fetches.
        this.flushEvents();
        try {
          const [agents, rooms, pending, pushing, notices] = await Promise.all([
            this.api.agents(),
            this.api.rooms(),
            optional(() => this.api.approvals({ status: 'pending' })),
            optional(() => this.api.approvals({ status: 'pushing' })),
            optional(() => this.api.notices()),
          ]);
          let reloadHistory = false;
          this.store.update((s) => {
            // A push that settled while away, or a history screen already open: load the history again, so
            // the outcome (and pushes approved in advance meanwhile) are right.
            reloadHistory = !!pending && (s.approvalHistoryLoaded || settledWhileAway(s.approvals, pending, pushing));
            return {
              ...s,
              agents,
              rooms,
              loaded: true,
              error: null,
              auth: 'signedIn',
              approvals: pending ? mergeApprovals(s.approvals, pending, pushing) : s.approvals,
              notices: notices ? notices.slice(0, MAX_NOTICES) : s.notices,
            };
          });
          if (reloadHistory) void this.loadApprovalHistory().catch(() => undefined);
          // After the rooms: every ordinary room's sessions, so the sidebar is right after a reconnect.
          void this.refreshAfk();
        } catch (err) {
          if (isSignedOutError(err)) this.signedOut();
          throw err;
        }
      },
      onSignedOut: () => this.signedOut(),
      onEvent: (e) => {
        for (const l of this.eventListeners) l(e);
        this.queued.push(e);
        if (this.batchMs <= 0) this.flushEvents();
        else this.flushTimer ??= setTimeout(() => this.flushEvents(), this.batchMs);
        return false;
      },
      onStatus: (conn, detail) => {
        this.store.update((s) => ({ ...s, conn, error: detail ?? (conn === 'live' ? null : s.error) }));
        // A /ws upgrade without a session is refused before it opens, so the socket alone
        // cannot tell "signed out" from "hub down". Ask REST.
        if (conn === 'reconnecting' && !detail) void this.probe();
      },
    });
  }

  /**
   * Start the app. With `signInCode` (from takeSignInCode, before the router reads the hash),
   * exchange it for a session token first. The code is used once and not kept.
   */
  start(opts: { signInCode?: string | null } = {}) {
    if (this.started) {
      // React StrictMode or a second call: just make sure the socket runs if signed in.
      if (this.store.get().auth === 'signedIn') this.socket.start();
      return;
    }
    this.started = true;
    this.followOtherTabs();
    if (opts.signInCode === undefined || opts.signInCode === null) this.startWithoutCode();
    else void this.begin(opts.signInCode);
  }

  /**
   * A sign-in link opened in a tab that is already running (the fragment changed without a reload).
   * The caller has already taken the code out of the address bar.
   */
  signInFromLink(code: string) {
    if (!this.started) this.followOtherTabs();
    this.started = true;
    void this.begin(code);
  }

  private unfollow: (() => void) | null = null;

  /** Another tab signed in or out: the token in localStorage changed. */
  private followOtherTabs() {
    this.unfollow ??= this.api.session.onOtherTab((token) => {
      if (!token) this.signedOut();
      else if (this.store.get().auth !== 'signedIn') void this.recheck();
    });
  }

  /** Listen to every event from the app-wide socket as it arrives. Returns the unsubscribe function. */
  subscribeEvents(l: (e: HubEvent) => void): () => void {
    this.eventListeners.add(l);
    return () => this.eventListeners.delete(l);
  }

  /** Hide the "link did not work" message. */
  dismissSignInFailed() {
    this.store.update((s) => (s.signInFailed === null ? s : { ...s, signInFailed: null }));
  }

  private async begin(code: string) {
    this.store.update((s) => ({ ...s, auth: 'signingIn', signInFailed: null }));
    let failed: AppState['signInFailed'] = null;
    try {
      if (!code) throw new ApiError(401, 'invalid_code', 'The sign-in link has no code');
      await this.api.signIn(code);
    } catch (err) {
      // Only the error code is kept: never the request, the body or the code.
      failed = err instanceof ApiError ? (err.code === 'invalid_code' ? 'invalid_code' : err.status === 0 ? 'network' : 'error') : 'error';
    }
    this.store.update((s) => ({ ...s, signInFailed: failed }));
    // A failed link may still leave an earlier session in place, so check either way.
    await this.recheck();
  }

  private startWithoutCode() {
    // No token: signed out, without asking the hub.
    if (!this.api.session.get()) {
      this.signedOut();
      return;
    }
    // Open the feed at once; a probe in parallel tells "signed out" apart from "hub down".
    this.socket.start();
    void this.probe();
  }

  /**
   * Check whether the browser is signed in, and start the live feed if so.
   * Screens call this from the signed-out screen after the owner opened a new link in another tab.
   */
  async recheck() {
    if (!this.api.session.get()) {
      this.signedOut();
      return;
    }
    if (await this.probe()) this.socket.start();
  }

  /** Returns true unless the hub says not_signed_in. A hub that cannot be reached counts as true: the socket shows that. */
  private async probe(): Promise<boolean> {
    if (this.probing) return this.store.get().auth !== 'signedOut';
    this.probing = true;
    try {
      const notices = await this.api.notices();
      this.store.update((s) => ({
        ...s,
        auth: 'signedIn',
        notices: notices.slice(0, MAX_NOTICES),
      }));
      return true;
    } catch (err) {
      if (isSignedOutError(err)) {
        this.signedOut();
        return false;
      }
      if (this.store.get().auth === 'unknown' || this.store.get().auth === 'signingIn')
        this.store.update((s) => ({ ...s, auth: 'unknown' }));
      return true;
    } finally {
      this.probing = false;
    }
  }

  /** The hub said 401 not_signed_in. Stops the live feed; main.tsx also calls this from the API's onSignedOut. */
  signedOut() {
    this.socket.dispose();
    this.queued = [];
    // Nothing from the session stays in memory or on screen (such as the approval count in the tab title).
    this.store.update((s) =>
      s.auth === 'signedOut'
        ? s
        : { ...s, auth: 'signedOut', agents: [], rooms: [], approvals: [], approvalHistoryLoaded: false, notices: [], afk: {}, loaded: false },
    );
  }

  dispose() {
    this.unfollow?.();
    this.unfollow = null;
    this.socket.dispose();
    this.flushEvents();
  }

  /** Sign this browser out (DELETE /api/session) and remove the token. Other tabs follow through the storage event, and their sockets close with 4401. */
  async signOut() {
    try {
      await this.api.signOut();
    } finally {
      this.signedOut();
      this.store.update((s) => ({ ...s, signInFailed: null }));
    }
  }

  /** Apply every queued app-wide event in one store update (one render). */
  flushEvents() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.queued.length === 0) return;
    const events = this.queued;
    this.queued = [];
    this.store.update((s) => events.reduce(applyAppEvent, s));
  }

  private apply(e: HubEvent) {
    // Keep the order: anything the socket already delivered comes first.
    this.flushEvents();
    this.store.update((s) => applyAppEvent(s, e));
  }

  async createRoom(body: Parameters<Api['createRoom']>[0]) {
    const room = await this.api.createRoom(body);
    this.apply({ type: 'room.updated', room });
    return room;
  }
  async updateRoom(id: string, body: Parameters<Api['updateRoom']>[1]) {
    const room = await this.api.updateRoom(id, body);
    this.apply({ type: 'room.updated', room });
    return room;
  }
  async deleteRoom(id: string) {
    await this.api.deleteRoom(id);
    this.apply({ type: 'room.deleted', roomId: id });
  }
  async createAgent(body: AgentCreate | AgentQuickCreate) {
    const agent = await this.api.createAgent(body);
    this.apply({ type: 'agent.updated', agent });
    return agent;
  }
  async updateAgent(id: string, body: AgentPatch) {
    const agent = await this.api.updateAgent(id, body);
    this.apply({ type: 'agent.updated', agent });
    return agent;
  }
  async deleteAgent(id: string) {
    await this.api.deleteAgent(id);
    this.apply({ type: 'agent.deleted', agentId: id });
  }

  // ---------------------------------------------------------------- phase 2

  /**
   * Approve or reject. 409 if already decided; the store then holds the hub's latest. For a push the
   * answer comes only after the push has finished: "pushing" is shown from the approval.updated event.
   */
  async decideApproval(id: string, body: ApprovalDecision) {
    const approval = await this.api.decideApproval(id, body);
    this.apply({ type: 'approval.updated', approval });
    return approval;
  }

  /** The hub's diff for a push approval. Not cached: it is the hub's view at the time asked. */
  approvalDiff(id: string): Promise<ApprovalDiff> {
    return this.api.approvalDiff(id);
  }

  /** Fetch the pending list again, e.g. after a decision failed because another tab decided first. */
  async refreshApprovals() {
    const [pending, pushing] = await Promise.all([this.api.approvals({ status: 'pending' }), optional(() => this.api.approvals({ status: 'pushing' }))]);
    this.store.update((s) => ({ ...s, approvals: mergeApprovals(s.approvals, pending, pushing) }));
  }

  // ---------------------------------------------------------------- phase 3

  private afkGeneration = 0;

  /**
   * After connecting or reconnecting: every running session in one call (GET /api/afk?status=running).
   * Held sessions that are no longer running ended while we were away and are dropped from the
   * running list; a failed call keeps what we hold. Each room's history loads only when it is open.
   */
  async refreshAfk() {
    const gen = ++this.afkGeneration;
    let running: AfkSession[];
    try {
      running = await this.api.allAfkSessions({ status: 'running' });
    } catch (err) {
      if (isSignedOutError(err)) this.signedOut();
      return;
    }
    if (gen !== this.afkGeneration) return;
    // Events that arrived while fetching are as new as what we fetched; apply them first, then merge.
    this.flushEvents();
    this.store.update((s) => {
      const afk: Record<string, AfkSession> = {};
      for (const [roomId, held] of Object.entries(s.afk)) if (held.status !== 'running') afk[roomId] = held;
      // Newest first, so the first per room wins.
      for (const x of running) if (!afk[x.roomId] || afk[x.roomId].status !== 'running') afk[x.roomId] = x;
      return { ...s, afk };
    });
  }

  /** Load every approval (history), newest first. */
  async loadApprovalHistory() {
    const all = await this.api.approvals();
    this.store.update((s) => {
      // Events and decision answers applied while loading are as new as the list, or newer.
      return { ...s, approvals: newestFirst(freshOverHeld(s.approvals, all)), approvalHistoryLoaded: true };
    });
    return all;
  }
}

/** For phase 2 lists that must not break the phase 1 sync if missing; 401 still propagates. */
function optional<T>(fn: () => Promise<T>): Promise<T | null> | null {
  try {
    return fn().catch((err: unknown) => {
      if (isSignedOutError(err)) throw err;
      return null;
    });
  } catch {
    return null;
  }
}
