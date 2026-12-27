// Types from docs/contract/activity.md. Keep in step with the contract.

export type ActivityKind = 'read' | 'change' | 'command' | 'search' | 'web' | 'tool' | 'plan' | 'subagent' | 'cloud' | 'more';
export type ActivityStatus = 'running' | 'done' | 'failed' | 'refused' | 'stopped';

export interface ActivityFile {
  path: string;
  change: 'added' | 'changed' | 'deleted';
}

export interface Activity {
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  kind: ActivityKind;
  /** The hub's own plain words; never agent text. */
  label: string;
  /** Untrusted, one line, cleaned and cut. */
  detail: string | null;
  /** Untrusted paths, relative to the turn's folder. */
  files: ActivityFile[];
  status: ActivityStatus;
  startedAt: string;
  endedAt: string | null;
}

export type ActivityEvent = { type: 'activity.updated'; activity: Activity };
