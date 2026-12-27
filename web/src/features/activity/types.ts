// From docs/contract/activity.md. Keep in step with the contract.

export type ActivityKind = 'read' | 'change' | 'command' | 'search' | 'web' | 'tool' | 'plan' | 'subagent' | 'cloud' | 'more';

/** One step of an agent's turn, as its own program reported it. */
export interface Activity {
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  /** cloud: what the hub saw of a Grok Bot's turn. more: the last entry, when further steps were not kept. */
  kind: ActivityKind;
  /** The hub's own plain words; never agent text. */
  label: string;
  /** Untrusted, one line: a path, a command, search words, an address or a tool's name. */
  detail: string | null;
  /** Untrusted paths, relative to the turn's folder. Only for 'change', and at most 50. */
  files: { path: string; change: 'added' | 'changed' | 'deleted' }[];
  /** stopped: the turn ended first. */
  status: 'running' | 'done' | 'failed' | 'refused' | 'stopped';
  startedAt: string;
  /** null only while running. */
  endedAt: string | null;
}

/** On the room's socket. Refetch after a reconnect. */
export type ActivityEvent = { type: 'activity.updated'; activity: Activity };
