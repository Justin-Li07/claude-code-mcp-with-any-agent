import type { AfkSession, Agent, HubEvent, Message, Note, Room, Task, Usage } from '../api/types';
import { readBotCommits, type BotCommit } from '../features/botReview/types';
import { upsertSession } from './afk';

/** A message the user typed that the hub has not confirmed yet. */
export interface PendingSend {
  tempId: string;
  text: string;
  state: 'sending' | 'error';
  error: string | null;
  createdAt: string;
}

export type ConnStatus = 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'gone' | 'closed';

export interface RoomState {
  roomId: string;
  room: Room | null;
  /** Oldest first, unique by id. */
  messages: Message[];
  hasMore: boolean;
  loadingOlder: boolean;
  tasks: Task[];
  usage: Record<string, Usage>;
  agents: Record<string, Agent>;
  pending: PendingSend[];
  conn: ConnStatus;
  /** True once the first snapshot has loaded. */
  loaded: boolean;
  /** Last sync error, shown while reconnecting. */
  syncError: string | null;
  /** Set when the hub reported the room deleted (room.deleted or close 4404). */
  deleted: boolean;
  /** Phase 2: the room's notes (remember), oldest first. */
  notes: Note[];
  /** False until notes have loaded once; they load with the room but cannot hold it up. */
  notesLoaded: boolean;
  /** Phase 3: the room's AFK sessions, newest first. */
  afk: AfkSession[];
  /** False until sessions have loaded once; like notes, they cannot hold the room up. */
  afkLoaded: boolean;
  /** Contract v1.34: Grok Bot code not merged yet, or in the folder unreviewed. Empty with an older hub. */
  botCommits: BotCommit[];
  /** The list could not be loaded (not: the hub has no such list). What is held may be out of date. */
  botCommitsFailed: boolean;
}

export function initialRoomState(roomId: string): RoomState {
  return {
    roomId,
    room: null,
    messages: [],
    hasMore: false,
    loadingOlder: false,
    tasks: [],
    usage: {},
    agents: {},
    pending: [],
    conn: 'connecting',
    loaded: false,
    syncError: null,
    deleted: false,
    notes: [],
    notesLoaded: false,
    afk: [],
    afkLoaded: false,
    botCommits: [],
    botCommitsFailed: false,
  };
}

export interface Snapshot {
  room: Room;
  agents: Agent[];
  messages: Message[];
  tasks: Task[];
  usage: Usage[];
  pageSize: number;
  /** null: could not load this time; keep what we hold. */
  notes?: Note[] | null;
  /** null: could not load this time; keep what we hold. */
  afk?: AfkSession[] | null;
  /** null: could not load this time; keep what we hold, and say so. */
  botCommits?: BotCommit[] | null;
}

/**
 * Merge the latest page of messages with what we already hold.
 * If the page overlaps what we hold, older messages we loaded earlier are kept.
 * If it does not (we missed more than a page), the gap cannot be bridged, so we start over.
 */
export function mergeLatestPage(held: Message[], page: Message[], pageSize: number, heldHasMore: boolean) {
  if (page.length === 0) return { messages: [] as Message[], hasMore: false };
  const firstIdx = held.findIndex((m) => m.id === page[0].id);
  if (firstIdx === -1) {
    return { messages: dedupe(page), hasMore: page.length >= pageSize };
  }
  const pageIds = new Set(page.map((m) => m.id));
  const prefix = held.slice(0, firstIdx).filter((m) => !pageIds.has(m.id));
  return { messages: dedupe([...prefix, ...page]), hasMore: heldHasMore || (firstIdx === 0 && page.length >= pageSize) };
}

function dedupe(list: Message[]): Message[] {
  const seen = new Set<string>();
  const out: Message[] = [];
  for (const m of list) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

export function applySnapshot(s: RoomState, snap: Snapshot): RoomState {
  const merged = s.loaded
    ? mergeLatestPage(s.messages, snap.messages, snap.pageSize, s.hasMore)
    : { messages: dedupe(snap.messages), hasMore: snap.messages.length >= snap.pageSize };
  const ids = new Set(merged.messages.map((m) => m.id));
  return {
    ...s,
    room: snap.room,
    agents: Object.fromEntries(snap.agents.map((a) => [a.id, a])),
    messages: merged.messages,
    hasMore: merged.hasMore,
    tasks: snap.tasks,
    usage: Object.fromEntries(snap.usage.map((u) => [u.agentId, u])),
    // A pending send that the hub already stored shows up in the page; drop it.
    pending: s.pending.filter((p) => !ids.has(p.tempId)),
    loaded: true,
    syncError: null,
    ...(snap.notes ? { notes: snap.notes, notesLoaded: true } : {}),
    ...(snap.afk ? { afk: snap.afk.reduce(upsertSession, [] as AfkSession[]), afkLoaded: true } : {}),
    ...(snap.botCommits === undefined ? {} : applyBotCommits(s, snap.botCommits)),
  };
}

/** A fetched list; null if it could not be fetched. */
export function applyBotCommits(s: RoomState, list: BotCommit[] | null): Pick<RoomState, 'botCommits' | 'botCommitsFailed'> {
  if (!list) return { botCommits: s.botCommits, botCommitsFailed: true };
  return { botCommits: list.filter((c) => c.roomId === s.roomId), botCommitsFailed: false };
}

export function applySnapshotAfk(s: RoomState, list: AfkSession[]): RoomState {
  return { ...s, afk: list.reduce(upsertSession, [] as AfkSession[]), afkLoaded: true };
}

export function prependOlder(s: RoomState, older: Message[], pageSize: number): RoomState {
  const ids = new Set(s.messages.map((m) => m.id));
  const fresh = older.filter((m) => !ids.has(m.id));
  return { ...s, messages: [...fresh, ...s.messages], hasMore: older.length >= pageSize, loadingOlder: false };
}

/** Insert or replace a message by id. Never creates a duplicate. */
export function upsertMessage(list: Message[], msg: Message, mode: 'created' | 'replace'): Message[] {
  const i = list.findIndex((m) => m.id === msg.id);
  if (i === -1) return [...list, msg];
  if (mode === 'created') {
    // We already hold this message (e.g. from the POST response or a refetch).
    // A late `created` carries an older state, so keep ours.
    return list;
  }
  const next = list.slice();
  next[i] = msg;
  return next;
}

export interface EventResult {
  state: RoomState;
  /** The event showed we are out of step; refetch messages. */
  refetch: boolean;
}

export function applyEvent(s: RoomState, e: HubEvent): EventResult {
  switch (e.type) {
    case 'message.created':
      if (e.message.roomId !== s.roomId) return { state: s, refetch: false };
      return {
        state: { ...s, messages: upsertMessage(s.messages, e.message, 'created'), pending: settlePending(s.pending, e.message) },
        refetch: false,
      };
    case 'message.updated':
      if (e.message.roomId !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, messages: upsertMessage(s.messages, e.message, 'replace') }, refetch: false };
    case 'message.delta': {
      const i = s.messages.findIndex((m) => m.id === e.messageId);
      if (i === -1) return { state: s, refetch: true };
      const m = s.messages[i];
      const held = m.text.length;
      if (e.offset < held) return { state: s, refetch: false }; // already have it
      if (e.offset > held) return { state: s, refetch: true }; // missed a piece
      const next = s.messages.slice();
      next[i] = { ...m, text: m.text + e.text };
      return { state: { ...s, messages: next }, refetch: false };
    }
    case 'agent.updated':
      return { state: { ...s, agents: { ...s.agents, [e.agent.id]: e.agent } }, refetch: false };
    case 'agent.deleted': {
      const agents = { ...s.agents };
      delete agents[e.agentId];
      return { state: { ...s, agents }, refetch: false };
    }
    case 'room.updated':
      if (e.room.id !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, room: e.room }, refetch: false };
    case 'room.deleted':
      if (e.roomId !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, deleted: true, conn: 'gone' }, refetch: false };
    case 'usage.updated':
      return { state: { ...s, usage: { ...s.usage, [e.usage.agentId]: e.usage } }, refetch: false };
    case 'task.updated': {
      if (e.task.roomId !== s.roomId) return { state: s, refetch: false };
      const i = s.tasks.findIndex((t) => t.id === e.task.id);
      const tasks = i === -1 ? [...s.tasks, e.task] : s.tasks.map((t, j) => (j === i ? e.task : t));
      return { state: { ...s, tasks }, refetch: false };
    }
    case 'note.updated': {
      if (e.note.roomId !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, notes: upsertNote(s.notes, e.note) }, refetch: false };
    }
    case 'note.deleted':
      if (e.roomId !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, notes: s.notes.filter((n) => n.id !== e.noteId) }, refetch: false };
    case 'afk.updated':
      if (e.session.roomId !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, afk: upsertSession(s.afk, e.session) }, refetch: false };
    case 'bot-commits.updated':
      if (e.roomId !== s.roomId) return { state: s, refetch: false };
      return { state: { ...s, ...applyBotCommits(s, readBotCommits(e.commits)) }, refetch: false };
    default:
      return { state: s, refetch: false };
  }
}

/** The hub is doing work in this room: something is streaming or an agent is busy here. */
export function isRunning(s: RoomState): boolean {
  if (s.messages.some((m) => m.status === 'streaming')) return true;
  return Object.values(s.agents).some((a) => a.busyRoomIds?.includes(s.roomId));
}

/** Grok Bot agents whose reply is still pending in this room. */
export function waitingGrokBots(s: RoomState): Agent[] {
  const out: Agent[] = [];
  for (const m of s.messages) {
    if (m.status !== 'streaming' || m.author.kind !== 'agent' || !m.author.id) continue;
    const a = s.agents[m.author.id];
    if (a?.provider === 'grokbot' && !out.includes(a)) out.push(a);
  }
  return out;
}

/**
 * The hub echoes the user's own message as `message.created`, possibly before the POST returns.
 * Hide the matching local bubble at once so the text never shows twice. Matching by id still
 * happens when the POST response arrives.
 */
export function settlePending(pending: PendingSend[], m: Message): PendingSend[] {
  if (m.author.kind !== 'user') return pending;
  const i = pending.findIndex((p) => p.state === 'sending' && p.text === m.text);
  if (i === -1) return pending;
  return pending.filter((_, j) => j !== i);
}

/** Agents in the room, in agentIds order. Ids we do not know (just deleted) are skipped. */
export function roomAgents(s: RoomState) {
  return (s.room?.agentIds ?? []).map((id) => s.agents[id]).filter((a): a is NonNullable<typeof a> => !!a);
}

/** Insert or replace a note by id, keeping the list oldest first. */
export function upsertNote(list: Note[], note: Note): Note[] {
  const i = list.findIndex((n) => n.id === note.id);
  if (i !== -1) return list.map((n, j) => (j === i ? note : n));
  const next = [...list, note];
  next.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return next;
}
