import { ApiError, isSignedOutError, type AfkStart, type Api } from '../api/client';
import type { HubEvent, Task } from '../api/types';
import { ACCEPT_PHRASE, readBotCommits, type BotCommit, type BotCommitPage } from '../features/botReview/types';
import { LiveSocket, type WebSocketCtor } from './liveSocket';
import { applyEvent, applySnapshot, applyBotCommits, applySnapshotAfk, upsertNote, initialRoomState, prependOlder, upsertMessage, type RoomState } from './roomState';
import { Store } from './store';

export interface RoomControllerDeps {
  api: Api;
  /** Builds the WebSocket URL; `roomId` undefined means the app-wide feed. */
  wsUrl: (roomId?: string) => string;
  WebSocketImpl?: WebSocketCtor;
  pageSize?: number;
  delays?: number[];
  /**
   * Called when the socket closed before it could sync. A /ws upgrade without a session is
   * refused like a hub that is down, so the app asks REST whether the browser is signed out.
   */
  onConnectionLost?: () => void;
  /** The room's socket closed with 4401: the session ended. */
  onSignedOut?: () => void;
}

let tempSeq = 0;

/** Owns one room's live state: socket, sync, sending and paging. */
export class RoomController {
  readonly store: Store<RoomState>;
  private socket: LiveSocket;
  private readonly pageSize: number;

  constructor(
    readonly roomId: string,
    private readonly deps: RoomControllerDeps,
  ) {
    this.pageSize = deps.pageSize ?? 50;
    this.store = new Store(initialRoomState(roomId));
    this.socket = new LiveSocket({
      url: deps.wsUrl(roomId),
      WebSocketImpl: deps.WebSocketImpl,
      session: deps.api.session,
      delays: deps.delays,
      onOpen: () => this.sync(),
      onEvent: (e) => this.onEvent(e),
      onSignedOut: () => deps.onSignedOut?.(),
      onStatus: (conn, detail) => {
        this.store.update((s) => {
          if (s.deleted) return { ...s, conn: 'gone' };
          if (conn === 'gone') return { ...s, conn, deleted: true };
          return { ...s, conn, syncError: detail ?? (conn === 'live' ? null : s.syncError) };
        });
        if (conn === 'reconnecting' && !detail) deps.onConnectionLost?.();
      },
    });
  }

  get state() {
    return this.store.get();
  }

  start() {
    this.socket.start();
  }

  dispose() {
    this.socket.dispose();
  }

  private onEvent(e: HubEvent): boolean {
    if (e.type === 'bot-commits.updated') this.botCommitEvents++;
    const { state, refetch } = applyEvent(this.store.get(), e);
    this.store.set(state);
    return refetch;
  }

  private async sync() {
    const { api } = this.deps;
    const id = this.roomId;
    const [rooms, agents, messages, tasks, usage, notes, afk, botCommits] = await Promise.all([
      api.rooms(),
      api.agents(),
      api.messages(id, { limit: this.pageSize }),
      api.tasks(id),
      api.usage(id),
      // Phase 2: notes must not hold up the chat if they fail; a 401 still ends the sync.
      optional(() => api.notes(id)),
      // Phase 3: refetched after every reconnect, as the contract asks.
      optional(() => api.afkSessions(id)),
      this.fetchBotCommits(),
    ]);
    const room = rooms.find((r) => r.id === id);
    if (!room) {
      this.store.update((s) => ({ ...s, deleted: true, conn: 'gone' }));
      return;
    }
    this.store.update((s) => applySnapshot(s, { room, agents, messages, tasks, usage, notes, afk, botCommits, pageSize: this.pageSize }));
  }

  async loadOlder() {
    const s = this.store.get();
    if (s.loadingOlder || !s.hasMore || s.messages.length === 0) return;
    this.store.set({ ...s, loadingOlder: true });
    try {
      const older = await this.deps.api.messages(this.roomId, { before: s.messages[0].id, limit: this.pageSize });
      this.store.update((st) => prependOlder(st, older, this.pageSize));
    } catch (err) {
      this.store.update((st) => ({ ...st, loadingOlder: false }));
      if (err instanceof ApiError && err.code === 'invalid_cursor') this.socket.resync();
      throw err;
    }
  }

  /** Send a user message. Shows a local bubble until the hub confirms it. */
  async send(text: string, replyTo?: string) {
    const tempId = `local-${++tempSeq}`;
    this.store.update((s) => ({
      ...s,
      pending: [...s.pending, { tempId, text, state: 'sending', error: null, createdAt: new Date().toISOString() }],
    }));
    await this.deliver(tempId, text, replyTo);
  }

  async retry(tempId: string) {
    const p = this.store.get().pending.find((x) => x.tempId === tempId);
    if (!p) return;
    this.store.update((s) => ({
      ...s,
      pending: s.pending.map((x) => (x.tempId === tempId ? { ...x, state: 'sending', error: null } : x)),
    }));
    await this.deliver(tempId, p.text);
  }

  discard(tempId: string) {
    this.store.update((s) => ({ ...s, pending: s.pending.filter((x) => x.tempId !== tempId) }));
  }

  private async deliver(tempId: string, text: string, replyTo?: string) {
    try {
      const msg = await this.deps.api.sendMessage(this.roomId, replyTo ? { text, replyTo } : { text });
      this.store.update((s) => ({
        ...s,
        pending: s.pending.filter((x) => x.tempId !== tempId),
        messages: upsertMessage(s.messages, msg, 'created'),
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.update((s) => ({
        ...s,
        pending: s.pending.map((x) => (x.tempId === tempId ? { ...x, state: 'error', error: message } : x)),
      }));
    }
  }

  stop() {
    return this.deps.api.stop(this.roomId);
  }

  async createTask(title: string, assigneeId?: string) {
    const t = await this.deps.api.createTask(this.roomId, assigneeId ? { title, assigneeId } : { title });
    this.onEvent({ type: 'task.updated', task: t });
    return t;
  }

  async updateTask(id: string, patch: { title?: string; assigneeId?: string | null; status?: Task['status'] }) {
    const t = await this.deps.api.updateTask(id, patch);
    this.onEvent({ type: 'task.updated', task: t });
    return t;
  }

  // ---------------------------------------------------------------- phase 2: notes

  /** Owner edit. Empty or over 500 characters: 400 invalid_text. */
  async updateNote(id: string, text: string) {
    const note = await this.deps.api.updateNote(id, text);
    this.store.update((s) => ({ ...s, notes: upsertNote(s.notes, note) }));
    return note;
  }

  async deleteNote(id: string) {
    await this.deps.api.deleteNote(id);
    this.store.update((s) => ({ ...s, notes: s.notes.filter((n) => n.id !== id) }));
  }

  // ---------------------------------------------------------------- phase 3: AFK mode

  /** Start a session. Errors are the hub's (see afkErrorText); nothing starts without this call. */
  async startAfk(body: AfkStart) {
    const session = await this.deps.api.startAfk(this.roomId, body);
    this.onEvent({ type: 'afk.updated', session });
    return session;
  }

  /** Stop a running session. On 409 afk_ended the sessions are fetched again, since ours was out of date. */
  async stopAfk(id: string) {
    try {
      const session = await this.deps.api.stopAfk(id);
      this.onEvent({ type: 'afk.updated', session });
      return session;
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'afk_ended' || err.status === 404)) void this.refreshAfk();
      throw err;
    }
  }

  async refreshAfk() {
    try {
      const list = await this.deps.api.afkSessions(this.roomId);
      this.store.update((s) => applySnapshotAfk(s, list));
    } catch {
      // The next sync tries again.
    }
  }

  // ---------------------------------------------------------------- contract v1.34: Grok Bot code

  private botCommitEvents = 0;

  /** The room's list; [] from an older hub without the route, null if it could not be loaded. */
  private async fetchBotCommits(): Promise<BotCommit[] | null> {
    try {
      const list: unknown = await this.deps.api.botCommits(this.roomId);
      return Array.isArray(list) ? readBotCommits(list) : null;
    } catch (err) {
      if (isSignedOutError(err)) throw err;
      return err instanceof ApiError && (err.status === 404 || err.status === 405) ? [] : null;
    }
  }

  /** Ask again, for example after the hub refused something because the list had changed. */
  async refreshBotCommits() {
    const before = this.botCommitEvents;
    const list = await this.fetchBotCommits().catch(() => null);
    // An event that arrived meanwhile is as new as this answer, or newer.
    if (before === this.botCommitEvents) this.store.update((s) => ({ ...s, ...applyBotCommits(s, list) }));
  }

  /**
   * The app-wide socket carries the same event. While the room's own socket is live, that one alone
   * counts, so a copy that arrives late on the other cannot bring back an older list.
   */
  takeAppEvent(e: HubEvent) {
    if (e.type === 'bot-commits.updated' && this.store.get().conn !== 'live') this.onEvent(e);
  }

  /** One page of a commit's file list, or with `file` of that file's diff. Never an answer about another commit or file. */
  async botCommitPage(commit: string, q: { file?: string; page: number }): Promise<BotCommitPage> {
    try {
      const r = await this.deps.api.botCommitPage(this.roomId, commit, q);
      const pages = typeof r?.pages === 'number' && r.pages >= 1 ? r.pages : 1;
      if (r?.commit !== commit || (q.file !== undefined && r.file !== undefined && r.file !== q.file)) {
        throw new ApiError(502, 'wrong_answer', 'the app answered about other code');
      }
      return { ...r, pages };
    } catch (err) {
      // Merged or replaced meanwhile: the list will say so.
      if (err instanceof ApiError && err.status === 404) void this.refreshBotCommits();
      throw err;
    }
  }

  /** Only for the owner's confirmed choice about this exact commit (features/botReview/AcceptDialog). */
  async acceptBotCommit(commit: string, confirm: typeof ACCEPT_PHRASE) {
    await this.deps.api.acceptBotCommit(this.roomId, commit, confirm);
  }

  /** Delete every lesson in the room (DELETE /api/rooms/:id/lessons). */
  async clearLessons() {
    await this.deps.api.clearLessons(this.roomId);
    this.store.update((s) => ({ ...s, notes: s.notes.filter((n) => n.lesson !== true) }));
  }
}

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
