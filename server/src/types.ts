// Types from docs/PROTOCOL.md. Keep in step with the contract.

export type Provider = 'claude' | 'gemini' | 'grok' | 'grokbot' | 'gpt' | 'mock';

export interface Agent {
  id: string;
  name: string;
  provider: Provider;
  model: string | null;
  status: 'ready' | 'busy' | 'unavailable';
  busyRoomIds: string[];
  statusReason: string | null;
  instructions: string;
  webhookHost: string | null;
  hasWebhookKey: boolean;
  teamRoomId: string | null;
}

export type Access = 'read' | 'edit';

export interface Team {
  parentRoomId: string;
  goal: string;
  startedBy: { id: string; name: string };
  branch: string | null;
  turnLimit: number;
  status: 'waiting' | 'working' | 'paused' | 'finished' | 'stopped';
  summary: string | null;
}

export interface Room {
  id: string;
  name: string;
  projectPath: string | null;
  agentIds: string[];
  paused: boolean;
  createdAt: string;
  access: Access;
  /** Grok Bots may look this room up later with the gateway's recall tool. Default true. */
  recall: boolean;
  /** Phase 2. Always false in phase 1. */
  shareToGitHub: boolean;
  team: Team | null;
}

export type MessageStatus = 'streaming' | 'complete' | 'failed' | 'stopped';

export interface Author {
  kind: 'user' | 'agent' | 'system';
  id: string | null;
  name: string;
}

export interface Message {
  id: string;
  roomId: string;
  author: Author;
  text: string;
  status: MessageStatus;
  error: string | null;
  replyTo: string | null;
  createdAt: string;
}

export type TaskStatus = 'todo' | 'doing' | 'done';

export interface Task {
  id: string;
  roomId: string;
  title: string;
  assigneeId: string | null;
  status: TaskStatus;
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
  | { type: 'task.updated'; task: Task }
  | { type: 'notice'; notice: Notice };

export interface Notice {
  id: string;
  kind: 'sign_in' | 'owner_key_shown' | 'sign_in_link_created' | 'recall_used';
  text: string;
  createdAt: string;
}

/** Error with a contract error code and HTTP status. */
export class HubError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
