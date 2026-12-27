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
  /** id is null when an MCP client with the owner key started it. */
  startedBy: { id: string | null; name: string };
  /** The agent that leads the team: deleting it stops an unfinished team. Not always startedBy. */
  leadId: string | null;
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
  /** Phase 2, default true: agents may research on the web. */
  webAccess: boolean;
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
  | { type: 'notice'; notice: Notice }
  | { type: 'grokbot.connection'; connection: GrokBotConnection }
  | { type: 'agent-options.updated'; options: AgentOption[] }
  | { type: 'grokbot.invite'; invite: GrokBotInvite }
  | { type: 'grokbot.pending'; pending: PendingGrokBot }
  | { type: 'grokbot.pending.deleted'; id: string }
  | { type: 'approval.updated'; approval: Approval }
  | { type: 'note.updated'; note: Note }
  | { type: 'note.deleted'; roomId: string; noteId: string }
  | { type: 'afk.updated'; session: AfkSession }
  | { type: 'bot-commits.updated'; roomId: string; commits: BotCommit[] };

/** A Grok Bot commit that is not merged, or that is in the room's folder without a review. All its text is the bot's. */
export interface BotCommit {
  roomId: string;
  commit: string;
  branch: string;
  botId: string | null;
  state: 'waiting' | 'reviewed' | 'conflict' | 'in_folder';
  requestedBy: string | null;
  reviewerId: string | null;
  createdAt: string;
  /** The first 200, those to review first at the top. */
  files: BotCommitFile[];
  totalFiles: number;
  conflicts: string[];
  problem: string | null;
}

export interface BotCommitFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'type_changed';
  review: 'agent_config' | 'script' | 'package' | 'ci' | 'git_config' | null;
}

/** One page of a commit's file list, or of one file's diff. */
export interface BotCommitPage {
  commit: string;
  branch: string;
  page: number;
  pages: number;
  files?: BotCommitFile[];
  totalFiles?: number;
  file?: string;
  status?: BotCommitFile['status'];
  diff?: string;
  binary?: boolean;
  truncated?: boolean;
}

export interface Note {
  id: string;
  roomId: string;
  author: { kind: 'user' | 'agent'; id: string | null; name: string };
  text: string;
  createdAt: string;
  updatedAt: string | null;
  /** Phase 3: a lesson recorded by an AFK session's lead. */
  lesson: boolean;
}

/** Phase 3: an AFK session (see "AFK mode" in docs/PROTOCOL.md). */
export interface AfkSession {
  id: string;
  roomId: string;
  goal: string;
  leadId: string;
  branch: string;
  turnsUsed: number;
  turnsByAgent: { agentId: string; turns: number }[];
  allowedCommands: string[];
  publish: 'hold' | 'team-branches';
  /** At their usage limit; until is null if the reset time is unknown. */
  restingAgents: { agentId: string; until: string | null }[];
  status: 'running' | 'finished' | 'stopped' | 'limit' | 'stuck';
  endReason: string | null;
  /** Exactly what the lead wrote with finish_afk; untrusted Markdown. */
  leadReport: string | null;
  /** Null until the session ends. */
  hubReport: AfkHubReport | null;
  startedAt: string;
  endedAt: string | null;
}

export type AfkReportKind = 'ending' | 'work' | 'teams' | 'approvals' | 'questions' | 'decisions' | 'blocked' | 'reviews' | 'lessons' | 'turns';

export interface AfkReportEntry {
  /** Plain text written only by the hub: never agent text, agent names or ids, or agent-chosen branch names. */
  text: string;
  /** Every piece of agent-supplied text; text may be '' when the entry only names the agent. */
  quote: { agentId: string | null; agentName: string; text: string } | null;
}

export interface AfkHubReport {
  sections: { kind: AfkReportKind; entries: AfkReportEntry[] }[];
}

/** One search_memory or recall result. */
export interface MemoryHit {
  kind: 'message' | 'note';
  id: string;
  roomId: string;
  roomName: string;
  author: { kind: string; id: string | null; name: string };
  text: string;
  createdAt: string;
}

export interface ApprovalDiff {
  approvalId: string;
  remote: string;
  branch: string;
  /** null if the branch is not on the remote yet */
  base: string | null;
  commit: string;
  files: { path: string; oldPath: string | null; status: 'added' | 'modified' | 'deleted' | 'renamed'; additions: number; deletions: number; binary: boolean }[];
  /** files is always complete; only patch may be cut */
  patch: string;
  truncated: boolean;
}

export type ApprovalStatus = 'pending' | 'pushing' | 'approved' | 'rejected' | 'expired' | 'failed';

export interface ApprovalPush {
  remote: string;
  branch: string;
  commit: string;
  files: string[];
}

export interface Approval {
  id: string;
  roomId: string;
  agentId: string;
  /** Agent-written, untrusted Markdown. */
  title: string;
  details: string;
  push: ApprovalPush | null;
  status: ApprovalStatus;
  note: string | null;
  createdAt: string;
  decidedAt: string | null;
  /** Phase 3: true only for an AFK session's standing approval. Set only by the hub. */
  standing: boolean;
  /** Phase 3: the standing approval that approved this push. Set only by the hub. */
  coveredBy: string | null;
}

export interface Notice {
  id: string;
  kind: 'sign_in' | 'owner_key_shown' | 'sign_in_link_created' | 'recall_used' | 'grokbot_connection';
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

export type GrokBotConnectionError =
  | 'ngrok_missing'
  | 'ngrok_signed_out'
  | 'ngrok_busy'
  | 'ngrok_inspecting'
  | 'no_internet'
  | 'port_busy'
  | 'address_check_failed'
  | 'tunnel_lost'
  | 'credential_store'
  | 'environment_invalid'
  | 'ngrok_failed';

/** See "Grok Bot connection" in docs/PROTOCOL.md. Never holds the password. */
export interface GrokBotConnection {
  state: 'off' | 'starting' | 'waiting' | 'connected' | 'failed';
  error: { code: GrokBotConnectionError; message: string } | null;
  serverUrl: string | null;
  headerName: 'Authorization';
  hasPassword: boolean;
  hasNgrokToken: boolean;
  autoStart: boolean;
  setBy: 'app' | 'environment';
  tunnel: 'hub' | 'owner' | null;
  serverUrlChanged: boolean;
  previousServerUrl: string | null;
  lastConnectedAt: string | null;
  notice: string | null;
}

/** See "One-button agents" in docs/PROTOCOL.md. */
export interface SetupStep {
  text: string;
  command: string | null;
  url: string | null;
}
export interface AgentOption {
  provider: 'claude' | 'gpt' | 'gemini';
  state: 'ready' | 'not_installed' | 'not_signed_in' | 'checking' | 'error';
  reason: string | null;
  version: string | null;
  defaults: { id: string; name: string; model: string | null };
  agentIds: string[];
  setup: { install: SetupStep; signIn: SetupStep };
}

/** See "Adding a Grok Bot by one message" in docs/PROTOCOL.md. */
export interface GrokBotInvite {
  open: boolean;
  expiresAt: string | null;
  message: string | null;
}
export interface PendingGrokBot {
  id: string;
  name: string;
  webhookHost: string | null;
  has: { url: boolean; key: boolean };
  missing: ('url' | 'key')[];
  createdAt: string;
  expiresAt: string;
}
