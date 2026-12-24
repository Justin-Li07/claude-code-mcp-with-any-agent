// Mirrors docs/PROTOCOL.md v1.11, phase 1 (frozen at v1.6 plus fixes). Keep in sync with the contract.

export type Provider = 'claude' | 'gemini' | 'grok' | 'grokbot' | 'gpt' | 'mock';

export interface Agent {
  id: string;
  name: string;
  provider: Provider;
  model: string | null;
  /** busy: at least one turn is running somewhere. */
  status: 'ready' | 'busy' | 'unavailable';
  /** Rooms where a turn is running now. */
  busyRoomIds: string[];
  statusReason: string | null;
  /** The agent's role, sent with every turn; may be empty. */
  instructions: string;
  /** grokbot only: host of the write-only webhook URL. */
  webhookHost: string | null;
  /** grokbot only: whether a webhook key is stored. The key itself is never returned. */
  hasWebhookKey: boolean;
  /** Set for a helper that belongs to one team (phase 2). */
  teamRoomId: string | null;
}

export interface Room {
  id: string;
  name: string;
  projectPath: string | null;
  agentIds: string[];
  paused: boolean;
  createdAt: string;
  /** What agents may do in projectPath. */
  access: 'read' | 'edit';
  /** Grok Bots on the owner's account may look this room up later (gateway `recall`). Default true. */
  recall: boolean;
  /** Phase 2; default false. Not used in phase 1. */
  shareToGitHub: boolean;
  /** null for an ordinary room. Teams are phase 2; the shape is kept so nesting stays possible. */
  team: Team | null;
}

export interface Team {
  parentRoomId: string;
  goal: string;
  startedBy: { id: string; name: string };
  branch: string | null;
  turnLimit: number;
  status: 'waiting' | 'working' | 'paused' | 'finished' | 'stopped';
  summary: string | null;
}

export type MessageStatus = 'streaming' | 'complete' | 'failed' | 'stopped';

export interface Message {
  id: string;
  roomId: string;
  author: { kind: 'user' | 'agent' | 'system'; id: string | null; name: string };
  text: string;
  status: MessageStatus;
  error: string | null;
  replyTo: string | null;
  createdAt: string;
}

export interface Task {
  id: string;
  roomId: string;
  title: string;
  assigneeId: string | null;
  status: 'todo' | 'doing' | 'done';
  createdAt: string;
}

export interface Usage {
  agentId: string;
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

export type HubEvent =
  | { type: 'message.created'; message: Message }
  | { type: 'message.delta'; messageId: string; offset: number; text: string }
  | { type: 'message.updated'; message: Message }
  | { type: 'agent.updated'; agent: Agent }
  | { type: 'agent.deleted'; agentId: string }
  | { type: 'room.updated'; room: Room }
  | { type: 'room.deleted'; roomId: string }
  | { type: 'usage.updated'; usage: Usage }
  | { type: 'task.updated'; task: Task };

/** WebSocket close code: room is missing or deleted. Never reconnect after it. */
export const CLOSE_ROOM_GONE = 4404;

/** Error codes the hub documents. Others may appear; show `message` for those. */
export type ApiErrorCode =
  | 'invalid_cursor'
  | 'invalid_agent'
  | 'invalid_project_path'
  | 'invalid_name'
  | 'invalid_provider'
  | 'invalid_webhook'
  | 'builtin_agent'
  | 'credential_store_unavailable'
  | 'forbidden_host'
  | 'forbidden_origin'
  | 'forbidden_proxy'
  | 'uncommitted_changes';

/** Agents that belong to a team (phase 2) are not offered in ordinary rooms. */
export function isTeamHelper(a: Agent): boolean {
  return a.teamRoomId !== null;
}
