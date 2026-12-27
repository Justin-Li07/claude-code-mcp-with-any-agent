// What the app knows about waiting commands, in every room: one per signed-in Api, shared by the open
// room and the sidebar. The rule that matters most here: a command counts as allowed only when the
// hub says so, never because the owner pressed a button.
import { ApiError, type Api } from '../../api/client';
import type { HubEvent } from '../../api/types';
import type { AppController } from '../../state/appController';
import { isolate } from '../../lib/safeText';
import { Store } from '../../state/store';
import type { AllowedCommand, CommandRequest, Decision } from './types';

export const NOTE_MAX = 1000;
const RETRY_MS = [3_000, 10_000, 30_000];

export interface Entry {
  request: CommandRequest;
  /** The answer on its way to the hub now. */
  sending: Decision | null;
  /** The last answer sent from this tab, also when nobody knows whether it arrived. */
  sent: Decision | null;
  /** An answer was sent, and the hub never said what became of it. */
  uncertain: boolean;
  /** The hub refused the last answer: its reason, ready to show as plain text. */
  refused: string | null;
  /** Why the last answer did not count, in plain words. */
  error: string | null;
  /** No longer waiting, and the hub has not told this page how it ended. */
  gone: boolean;
  /** When this page learned that it was over. */
  settledAt: number | null;
  hidden: boolean;
}

export interface CommandsState {
  entries: Record<string, Entry>;
  /** false: a hub without these routes. null: not known yet. */
  supported: boolean | null;
  /** The list could not be loaded; it is tried again by itself. */
  failed: boolean;
  /** Goes up when the list of allowed commands may have changed. */
  rules: number;
}

const EMPTY: CommandsState = { entries: {}, supported: null, failed: false, rules: 0 };

export const isWaiting = (e: Entry) => e.request.status === 'pending' && !e.gone;

/** What a click on a card is about. If any of it changes, the click no longer counts. */
export const signature = (r: CommandRequest) => JSON.stringify([r.id, r.roomId, r.agentId, r.kind, r.command, r.cwd, r.why, r.warnings]);

/** Past its time by this computer's clock. The hub still has the last word. */
export function timeIsUp(r: CommandRequest, now = Date.now()): boolean {
  const end = Date.parse(r.expiresAt);
  return !Number.isNaN(end) && now >= end;
}

const text = (v: unknown) => (typeof v === 'string' ? v : '');

/** Only something that can be shown completely and answered. Anything else is ignored, so nothing half-read can be allowed. */
export function readRequest(v: unknown): CommandRequest | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id || typeof r.roomId !== 'string' || typeof r.command !== 'string') return null;
  if (!['pending', 'allowed', 'denied', 'expired'].includes(r.status as string)) return null;
  return {
    id: r.id,
    roomId: r.roomId,
    messageId: text(r.messageId),
    agentId: text(r.agentId),
    kind: r.kind === 'app' ? 'app' : 'command',
    command: r.command,
    why: typeof r.why === 'string' && r.why ? r.why : null,
    cwd: text(r.cwd),
    warnings: (Array.isArray(r.warnings) ? r.warnings.filter((w) => typeof w === 'string') : []) as CommandRequest['warnings'],
    status: r.status as CommandRequest['status'],
    scope: r.scope === 'once' || r.scope === 'room' ? r.scope : null,
    note: typeof r.note === 'string' ? r.note : null,
    createdAt: text(r.createdAt),
    expiresAt: text(r.expiresAt),
    decidedAt: typeof r.decidedAt === 'string' ? r.decidedAt : null,
  };
}

function readAllowed(v: unknown): AllowedCommand | null {
  const r = v as Partial<AllowedCommand> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.command !== 'string') return null;
  return { id: r.id, roomId: text(r.roomId), agentId: text(r.agentId), kind: r.kind === 'app' ? 'app' : 'command', command: r.command, cwd: text(r.cwd), createdAt: text(r.createdAt) };
}

export class CommandHub {
  readonly store = new Store<CommandsState>(EMPTY);
  /** Requests a screen reader has been told about. */
  readonly announced = new Set<string>();
  /** The owner's unsent notes, by request, so looking at another card does not lose one. */
  readonly drafts = new Map<string, string>();
  /** The card that had the focus as it closed; its result takes the focus over. */
  focusResult: string | null = null;

  private users = 0;
  private apps = new Map<AppController, { count: number; stop: () => void }>();
  /** Requests that ended before this page saw them waiting: a late "pending" must not bring them back. */
  private closed = new Set<string>();
  /** Goes up with each event, to tell what changed while a list was loading. */
  private tick = 0;
  private touched = new Map<string, number>();
  private loading = false;
  private again = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private fails = 0;
  private generation = 0;

  constructor(private readonly api: Api) {}

  /** Keeps the state while something shows it. Returns the function that lets go. */
  retain(): () => void {
    if (++this.users === 1) void this.refresh();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.users > 0) return;
      this.generation++;
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
      this.fails = 0;
      this.loading = this.again = false;
      this.announced.clear();
      this.drafts.clear();
      this.closed.clear();
      this.touched.clear();
      this.store.set(EMPTY);
    };
  }

  /** retain(), and follow every room through the app-wide socket. */
  attach(app: AppController): () => void {
    const release = this.retain();
    let a = this.apps.get(app);
    if (!a) {
      const offEvents = app.subscribeEvents((e) => this.onEvent(e));
      let conn = app.store.get().conn;
      const offStore = app.store.subscribe(() => {
        const next = app.store.get().conn;
        if (next !== conn && next === 'live') void this.refresh();
        conn = next;
      });
      a = { count: 0, stop: () => (offEvents(), offStore()) };
      this.apps.set(app, a);
    }
    const held = a;
    held.count++;
    return () => {
      if (--held.count === 0) {
        held.stop();
        this.apps.delete(app);
      }
      release();
    };
  }

  onEvent(e: HubEvent) {
    if (e.type === 'command-request.updated') {
      const r = readRequest(e.request);
      if (!r) return;
      this.touched.set(r.id, ++this.tick);
      this.apply(r);
    } else if (e.type === 'room.deleted') {
      this.store.update((s) => {
        const left = Object.entries(s.entries).filter(([, x]) => x.request.roomId !== e.roomId);
        return left.length === Object.keys(s.entries).length ? s : { ...s, entries: Object.fromEntries(left) };
      });
    }
  }

  /** Takes in the hub's own word on one request. A request only moves forward, so repeats and late events change nothing. */
  private apply(r: CommandRequest) {
    const s = this.store.get();
    const held = s.entries[r.id];
    if (!held) {
      if (r.status !== 'pending') this.closed.add(r.id);
      if (this.closed.has(r.id)) return;
      this.put({ request: r, sending: null, sent: null, uncertain: false, refused: null, error: null, gone: false, settledAt: null, hidden: false });
      return;
    }
    if (held.request.status !== 'pending') return;
    if (r.status === 'pending') {
      if (held.gone || JSON.stringify(held.request) !== JSON.stringify(r)) this.put({ ...held, request: r, gone: false, settledAt: null });
      return;
    }
    this.drafts.delete(r.id);
    this.put({ ...held, request: r, sending: null, error: null, gone: false, settledAt: Date.now() });
    if (r.scope === 'room') this.store.update((x) => ({ ...x, rules: x.rules + 1 }));
  }

  private put(e: Entry) {
    this.store.update((s) => ({ ...s, entries: { ...s.entries, [e.request.id]: e } }));
  }

  private patch(id: string, p: Partial<Entry>) {
    const e = this.store.get().entries[id];
    if (e) this.put({ ...e, ...p });
  }

  /** Fetches every waiting request: at the start, after a reconnect, and when an answer went wrong. */
  async refresh(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const generation = this.generation;
    const since = this.tick;
    const before = Object.values(this.store.get().entries).filter(isWaiting);
    try {
      const list = await this.api.request<unknown>('GET', '/command-requests?status=pending');
      if (generation !== this.generation) return;
      if (!Array.isArray(list)) throw new Error('not a list');
      this.fails = 0;
      const fresh = list.map(readRequest).filter((r): r is CommandRequest => r?.status === 'pending');
      const ids = new Set(fresh.map((r) => r.id));
      const newer = (id: string) => (this.touched.get(id) ?? 0) > since;
      for (const r of fresh) if (!newer(r.id)) this.apply(r);
      for (const { request: r } of before) {
        const now = this.store.get().entries[r.id];
        if (ids.has(r.id) || newer(r.id) || !now || !isWaiting(now) || now.sending) continue;
        this.patch(r.id, { gone: true, error: null, settledAt: Date.now() });
      }
      this.store.update((s) => (s.supported && !s.failed ? s : { ...s, supported: true, failed: false }));
    } catch (err) {
      if (generation !== this.generation) return;
      const missing = !(err instanceof ApiError) ? typeof this.api.request !== 'function' : err.status === 404 || err.status === 405;
      if (missing) this.store.update((s) => (s.supported === false && !s.failed ? s : { ...s, supported: false, failed: false }));
      else if (!(err instanceof ApiError && err.status === 401)) {
        this.store.update((s) => (s.failed ? s : { ...s, failed: true }));
        this.retry = setTimeout(() => void this.refresh(), RETRY_MS[Math.min(this.fails++, RETRY_MS.length - 1)]);
      }
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        if (this.again) {
          this.again = false;
          void this.refresh();
        }
      }
    }
  }

  /** Sends the owner's answer. `shown` is the signature of the request as it was on screen at the click. */
  async decide(id: string, decision: Decision, note: string, shown: string): Promise<void> {
    const e = this.store.get().entries[id];
    if (!e || !isWaiting(e) || e.sending || signature(e.request) !== shown || timeIsUp(e.request)) return;
    this.patch(id, { sending: decision, sent: decision, error: null, refused: null });
    const trimmed = note.trim();
    try {
      const r = readRequest(await this.api.request('POST', `/command-requests/${encodeURIComponent(id)}`, { decision, ...(trimmed ? { note: trimmed } : {}) }));
      if (r?.id === id && r.status !== 'pending') {
        this.apply(r);
        return;
      }
      this.fail(id, 'Tessera did not confirm your answer. The command is not shown as allowed until it does.', { uncertain: true });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      const status = err instanceof ApiError ? err.status : 0;
      if (code === 'already_decided') {
        const mine = this.store.get().entries[id]?.uncertain;
        this.fail(id, 'This request was already answered, perhaps in another tab. This answer changed nothing.', mine ? {} : { sent: null });
      } else if (status === 404) {
        this.fail(id, 'This request no longer exists.', { sent: null });
      } else if (status === 0) {
        this.fail(id, 'Tessera could not be reached, so your answer may not have arrived. The command is not shown as allowed until Tessera confirms it.', { uncertain: true });
      } else if (status >= 500) {
        this.fail(id, 'Tessera had a problem with your answer. The command is not shown as allowed until Tessera confirms it.', { uncertain: true });
      } else {
        // Any other refusal: the hub's own reason. It may quote an agent, so hidden characters are shown.
        const reason = isolate((err as Error).message);
        this.fail(id, `Your answer was not accepted, and the command is not allowed. Tessera says: ${reason}`, { sent: null, refused: reason });
      }
    }
    await this.refresh();
  }

  /** After a failed answer. An event may have settled the request meanwhile: then that stands. */
  private fail(id: string, error: string, p: Partial<Entry>) {
    const e = this.store.get().entries[id];
    if (!e) return;
    if (e.request.status !== 'pending') this.patch(id, { ...p, sending: null });
    else this.patch(id, { ...p, sending: null, error });
  }

  hide(id: string) {
    this.patch(id, { hidden: true });
  }

  /** null: a hub without this route. */
  async allowed(roomId: string): Promise<AllowedCommand[] | null> {
    try {
      const list = await this.api.request<unknown>('GET', `/rooms/${encodeURIComponent(roomId)}/allowed-commands`);
      return (Array.isArray(list) ? list : []).map(readAllowed).filter((x): x is AllowedCommand => !!x);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Resolves when the rule is gone, also if it was gone already. */
  async takeBack(roomId: string, commandId: string): Promise<void> {
    try {
      await this.api.request('DELETE', `/rooms/${encodeURIComponent(roomId)}/allowed-commands/${encodeURIComponent(commandId)}`);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
  }
}

const hubs = new WeakMap<Api, CommandHub>();

export function commandHub(api: Api): CommandHub {
  let h = hubs.get(api);
  if (!h) hubs.set(api, (h = new CommandHub(api)));
  return h;
}

const byTime = (a: Entry, b: Entry) => (a.request.createdAt < b.request.createdAt ? -1 : a.request.createdAt > b.request.createdAt ? 1 : 0);

/** Waiting requests, oldest first. */
export function waiting(s: CommandsState, roomId?: string): Entry[] {
  return Object.values(s.entries)
    .filter((e) => isWaiting(e) && (roomId === undefined || e.request.roomId === roomId))
    .sort(byTime);
}

/** Requests in this room that ended while this page was open, newest first, until hidden. */
export function results(s: CommandsState, roomId: string): Entry[] {
  return Object.values(s.entries)
    .filter((e) => !isWaiting(e) && !e.hidden && e.request.roomId === roomId)
    .sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0));
}
