/** One step of an agent's turn, as its own program reported it (docs/ROADMAP.md, feature 1). */
export interface Activity {
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  kind: 'read' | 'change' | 'command' | 'search' | 'web' | 'tool' | 'plan' | 'subagent';
  /** The hub's own plain words, made from `kind` only. */
  label: string;
  /** Untrusted: a path, a command or search words. At most 500 characters. */
  detail: string | null;
  /** Untrusted paths, relative to the room's folder. */
  files: { path: string; change: 'added' | 'changed' | 'deleted' }[];
  status: 'running' | 'done' | 'failed' | 'refused';
  startedAt: string;
  endedAt: string | null;
}

/** On the room's socket. Refetch after a reconnect. */
export type ActivityEvent = { type: 'activity.updated'; activity: Activity };
