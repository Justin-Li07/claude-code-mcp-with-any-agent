import { ApiError } from '../../api/client';
import type { HubEvent } from '../../api/types';
import { Store } from '../../state/store';
import type { RoomContext, RoomPart } from '../feature';
import type { Activity } from './types';

/** The steps of one message, oldest first. The list is replaced on every change, never edited. */
export type Steps = readonly Activity[];

const NO_STEPS: Steps = [];
/** Requests at once: a long room loads a few messages at a time, and only those on screen. */
const PARALLEL = 3;
/** One quiet second try for a request that failed. */
const RETRY_MS = 3000;

interface Entry {
  store: Store<Steps>;
  /** How many places on screen show it now. */
  watchers: number;
  /** What we hold may miss something: fetch when it is on screen. */
  stale: boolean;
  loading: boolean;
  tries: number;
  /** Steps changed by an event since the running request began: they are newer than its answer. */
  touched: Set<string>;
}

export class ActivityPart implements RoomPart {
  private entries = new Map<string, Entry>();
  private queue: string[] = [];
  private active = 0;
  /** The hub answered 404 before it ever answered a list: it has no such route, so stop asking until the next connection. */
  private noRoute = false;
  private answered = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(private readonly ctx: Pick<RoomContext, 'roomId' | 'api'>) {}

  steps(messageId: string): Store<Steps> {
    return this.entry(messageId).store;
  }

  /** Call while the message is on or near the screen. Loads its steps once, and again after a reconnect. */
  watch(messageId: string): () => void {
    const e = this.entry(messageId);
    e.watchers++;
    this.want(messageId, e);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      e.watchers--;
    };
  }

  /** The turn ended but a step still says it is running: its last event was missed. */
  refresh(messageId: string) {
    const e = this.entry(messageId);
    e.stale = true;
    this.want(messageId, e);
  }

  onEvent(event: HubEvent) {
    if (event.type !== 'activity.updated') return;
    const a = readActivity(event.activity);
    if (!a || a.roomId !== this.ctx.roomId) return;
    // A message we do not know yet is fine: its steps wait here until it appears.
    const e = this.entry(a.messageId);
    if (e.loading) e.touched.add(a.id);
    e.store.update((list) => upsertStep(list, a));
    if (this.noRoute) {
      this.noRoute = false;
      for (const [id, x] of this.entries) if (x.watchers > 0) this.want(id, x);
    }
  }

  onSync() {
    this.noRoute = false;
    for (const [id, e] of this.entries) {
      e.stale = true;
      e.tries = 0;
      if (e.watchers > 0) this.want(id, e);
    }
  }

  dispose() {
    this.disposed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.queue = [];
  }

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) {
      e = { store: new Store(NO_STEPS), watchers: 0, stale: true, loading: false, tries: 0, touched: new Set() };
      this.entries.set(id, e);
    }
    return e;
  }

  private want(id: string, e: Entry) {
    if (!e.stale || e.loading || this.noRoute || this.disposed || this.queue.includes(id)) return;
    this.queue.push(id);
    this.pump();
  }

  private pump() {
    while (this.active < PARALLEL && this.queue.length > 0) {
      // Newest first: what the owner scrolled to last matters most.
      const id = this.queue.pop()!;
      const e = this.entry(id);
      // Scrolled past before its turn came: it stays stale and loads when it is seen again.
      if (e.watchers === 0 || this.noRoute) continue;
      void this.load(id, e);
    }
  }

  private async load(id: string, e: Entry) {
    this.active++;
    e.loading = true;
    e.stale = false;
    e.touched.clear();
    try {
      const enc = encodeURIComponent;
      const data = await this.ctx.api.request<unknown>('GET', `/rooms/${enc(this.ctx.roomId)}/activity?messageId=${enc(id)}`);
      if (this.disposed) return;
      this.answered = true;
      e.tries = 0;
      const fetched = (Array.isArray(data) ? data : []).map(readActivity).filter((a): a is Activity => a !== null && a.messageId === id);
      e.store.update((held) => mergeSteps(held, fetched, e.touched));
    } catch (err) {
      if (this.disposed) return;
      e.stale = true;
      const missing = err instanceof ApiError && err.status === 404;
      if (missing && !this.answered) this.noRoute = true;
      else if (missing) e.stale = false; // this message has none
      else if (e.tries++ === 0) {
        const t = setTimeout(() => {
          this.timers.delete(t);
          if (e.watchers > 0) this.want(id, e);
        }, RETRY_MS);
        this.timers.add(t);
      }
      // Quietly: activity is an extra, and an error here must not worry the owner about the reply.
    } finally {
      e.loading = false;
      this.active--;
      // A reconnect during the request made it stale again.
      if (e.stale && e.tries === 0 && e.watchers > 0) this.want(id, e);
      this.pump();
    }
  }
}

/** Insert or replace by id. A step that has ended never goes back to running, whatever order events come in. */
export function upsertStep(list: Steps, a: Activity): Steps {
  const i = list.findIndex((x) => x.id === a.id);
  if (i !== -1) {
    const held = list[i];
    if (held.status !== 'running' && (a.status === 'running' || same(held, a))) return list;
    const next = list.slice();
    next[i] = a;
    return next;
  }
  // Usually the newest; otherwise find its place by time.
  let at = list.length;
  while (at > 0 && list[at - 1].startedAt > a.startedAt) at--;
  return [...list.slice(0, at), a, ...list.slice(at)];
}

/** The hub's list, plus what events told us while it was on its way. */
export function mergeSteps(held: Steps, fetched: Steps, touched: ReadonlySet<string>): Steps {
  let out: Steps = [];
  const seen = new Set<string>();
  for (const a of fetched) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    (out as Activity[]).push(a);
  }
  const heldById = new Map(held.map((a) => [a.id, a]));
  out = out.map((a) => {
    const h = heldById.get(a.id);
    return h && ((h.status !== 'running' && a.status === 'running') || (touched.has(a.id) && a.status === 'running')) ? h : a;
  });
  for (const h of held) if (touched.has(h.id) && !seen.has(h.id)) out = upsertStep(out, h);
  return out;
}

function same(a: Activity, b: Activity) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const STATUSES: string[] = ['running', 'done', 'failed', 'refused'];
const CHANGES: string[] = ['added', 'changed', 'deleted'];

/** Takes only what the app understands, so a newer or broken hub cannot break the chat. */
export function readActivity(v: unknown): Activity | null {
  if (typeof v !== 'object' || v === null) return null;
  const a = v as Record<string, unknown>;
  const text = (k: string) => typeof a[k] === 'string';
  if (!['id', 'roomId', 'messageId', 'agentId', 'kind', 'label', 'startedAt'].every(text) || !STATUSES.includes(a.status as string)) return null;
  const files = (Array.isArray(a.files) ? a.files : []).filter(
    (f): f is Activity['files'][number] => typeof f?.path === 'string' && CHANGES.includes(f.change),
  );
  return {
    ...(v as Activity),
    detail: typeof a.detail === 'string' && a.detail !== '' ? a.detail : null,
    files,
    endedAt: typeof a.endedAt === 'string' ? a.endedAt : null,
  };
}
