// Mirrors docs/PROTOCOL.md v1.20: phase 1 (frozen at v1.6 plus fixes), phase 2 (Teams, approvals,
// sign-in, notes) and phase 3 (AFK mode). Keep in sync with the contract.
// The types of activity, commands, files and changes are in src/features/<name>/types.ts.

import type { ActivityEvent } from '../features/activity/types';
import type { ChangesEvent } from '../features/changes/types';
import type { CommandsEvent } from '../features/commands/types';
import type { FilesEvent, RoomFile } from '../features/files/types';

export type { Activity } from '../features/activity/types';
export type { CommandRequest } from '../features/commands/types';
export type { RoomFile } from '../features/files/types';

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
  /** Phase 2: a team's local agents may ask to push its branch. Default false. Owner only. */
  shareToGitHub: boolean;
  /**
   * Phase 2, default true: local agents may research on the web with their CLI's own tools. Owner only.
   * Always sent by a phase 2 hub; optional here only so phase 1 fixtures stay valid. Test with `!== false`.
   */
  webAccess?: boolean;
  /** Whether agents may ask to run a command. A hub that does not send it yet means 'off': test with `=== 'ask'`. */
  commands?: 'off' | 'ask';
  /** null for an ordinary room; set for a team's room (phase 2). */
  team: Team | null;
}

export interface Team {
  parentRoomId: string;
  goal: string;
  /** id is null when an MCP client with the owner key started it. */
  startedBy: { id: string | null; name: string };
  /** v1.27: the team's lead (first member). Deleting it stops an unfinished team. null: not recorded. */
  leadId: string | null;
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
  /** Files sent with the message. A hub that does not send it yet means none: use `m.files ?? []`. */
  files?: RoomFile[];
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
  | { type: 'task.updated'; task: Task }
  // Phase 2
  | { type: 'approval.updated'; approval: Approval } // room socket and app-wide socket
  | { type: 'note.updated'; note: Note } // room socket; created or changed
  | { type: 'note.deleted'; roomId: string; noteId: string } // room socket
  | { type: 'notice'; notice: Notice } // app-wide socket only
  // Phase 3
  | { type: 'afk.updated'; session: AfkSession } // room socket and app-wide socket
  // Contract v1.19
  | { type: 'grokbot.connection'; connection: GrokBotConnection } // app-wide socket, on every change
  // Contract v1.20
  | { type: 'agent-options.updated'; options: AgentOption[] } // app-wide socket, after a check that changed anything
  // Contract v1.22: adding a Grok Bot by one message (app-wide socket)
  | { type: 'grokbot.invite'; invite: GrokBotInvite } // message is always null in events
  | { type: 'grokbot.pending'; pending: PendingGrokBot }
  | { type: 'grokbot.pending.deleted'; id: string }
  // Contract v1.35: a turn is over; room socket and app-wide socket
  | { type: 'turn.ended'; roomId: string; agentId: string; messageId: string | null; status: 'complete' | 'failed' | 'stopped' }
  // Each of these is handled by its own feature, not by the room's state
  | ActivityEvent
  | CommandsEvent
  | FilesEvent
  | ChangesEvent;

/** WebSocket close code: room is missing or deleted. Never reconnect after it. */
export const CLOSE_ROOM_GONE = 4404;
/** WebSocket close code: the browser session ended (sign-out or expiry). Never reconnect until signed in again. */
export const CLOSE_SIGNED_OUT = 4401;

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
  | 'uncommitted_changes'
  // Phase 2
  | 'not_signed_in'
  | 'invalid_code'
  | 'invalid_text'
  | 'api_key_not_supported'
  | 'no_diff'
  // Phase 3
  | 'invalid_request'
  | 'invalid_lead'
  | 'needs_edit_access'
  | 'not_a_repository'
  | 'sharing_off'
  | 'room_busy'
  | 'afk_running'
  | 'team_room'
  | 'unsafe_git_config'
  | 'worktree_redirected'
  | 'afk_ended'
  | 'not_found';

/** Agents that belong to a team (phase 2) are not offered in ordinary rooms. */
export function isTeamHelper(a: Agent): boolean {
  return a.teamRoomId !== null;
}

// ------------------------------------------------------------------ phase 2

export type TeamStatus = Team['status'];

export interface ApprovalPush {
  remote: string;
  branch: string;
  /** Full commit hash the hub will push, and nothing after it. */
  commit: string;
  files: string[];
}

export interface Approval {
  id: string;
  roomId: string;
  agentId: string;
  /** Agent-written, untrusted Markdown. */
  title: string;
  /** Agent-written, untrusted Markdown. */
  details: string;
  /** Filled in by the hub for share_branch. null means a request_approval the hub cannot enforce. */
  push: ApprovalPush | null;
  /**
   * v1.21: approving a push makes it `pushing` (set only by the hub, sent as approval.updated), then
   * `approved` once the hub confirmed the commit reached the remote, or `failed` with the reason in
   * `note`. Approvals that are not pushes go straight from `pending` to `approved`.
   */
  status: 'pending' | 'pushing' | 'approved' | 'rejected' | 'expired' | 'failed';
  /** The owner's note; for a failed push, followed by the hub's reason. */
  note: string | null;
  createdAt: string;
  decidedAt: string | null;
  /** Phase 3: true only for an AFK session's standing approval. Set only by the hub; never inferred from the title. */
  standing: boolean;
  /** Phase 3: id of the standing approval that approved this push at once, or null. Set only by the hub. */
  coveredBy: string | null;
}

export type ApprovalStatus = Approval['status'];

/** The hub's own diff for a push approval: facts from the hub, not from the agent. */
export interface ApprovalDiff {
  approvalId: string;
  remote: string;
  branch: string;
  /** null if the branch is not on the remote yet. */
  base: string | null;
  commit: string;
  /** Always complete. */
  files: ApprovalDiffFile[];
  /** Unified diff text; untrusted file contents. May be cut: see `truncated`. */
  patch: string;
  truncated: boolean;
}

export interface ApprovalDiffFile {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
}

/** A short note saved with `remember`, shared by everyone in a room. Up to 500 characters. */
export interface Note {
  id: string;
  roomId: string;
  author: { kind: 'user' | 'agent'; id: string | null; name: string };
  /** Untrusted text. */
  text: string;
  createdAt: string;
  updatedAt: string | null;
  /**
   * Phase 3: a lesson the lead recorded with record_lesson. Lessons have their own limits and do not
   * count toward the 100 notes. Optional so phase 2 fixtures stay valid; test with `=== true`.
   */
  lesson?: boolean;
}

export const NOTE_MAX_LENGTH = 500;
export const NOTES_PER_ROOM = 100;

/** Shown in the app for each new sign-in and each use of the owner key or link commands. */
export interface Notice {
  id: string;
  /** recall_used: a Grok Bot used recall outside a turn; at most one per room every 10 minutes, naming the room. */
  kind: 'sign_in' | 'owner_key_shown' | 'sign_in_link_created' | 'recall_used' | 'grokbot_connection';
  text: string;
  createdAt: string;
}

/** A team is a room whose `team` is set. */
export function isTeamRoom(r: Room): r is Room & { team: Team } {
  return r.team !== null;
}

/** Push approvals are enforced by the hub; others are labelled "Not enforced". */
export function isEnforced(a: Approval): a is Approval & { push: ApprovalPush } {
  return a.push !== null;
}

// ------------------------------------------------------------------ phase 3: AFK mode

export type AfkStatus = 'running' | 'finished' | 'stopped' | 'limit' | 'stuck';
export type AfkPublish = 'hold' | 'team-branches';

export interface AfkSession {
  id: string;
  roomId: string;
  /** The owner's own words. */
  goal: string;
  /** The agent that drives the session and may call finish_afk. */
  leadId: string;
  /** team/afk-<short id>, made by the hub. */
  branch: string;
  /** Agent turns in the room and its teams during the session. */
  turnsUsed: number;
  turnsByAgent: { agentId: string; turns: number }[];
  /** The owner's own settings. */
  allowedCommands: string[];
  publish: AfkPublish;
  /** At their usage limit; until is null when the reset time is unknown. */
  restingAgents: { agentId: string; until: string | null }[];
  status: AfkStatus;
  /** Plain words written by the hub; set when status is not running. */
  endReason: string | null;
  /** Exactly what the lead wrote with finish_afk: untrusted Markdown. */
  leadReport: string | null;
  /** null until the session ends. */
  hubReport: AfkHubReport | null;
  startedAt: string;
  endedAt: string | null;
}

export type AfkReportKind = 'ending' | 'work' | 'teams' | 'approvals' | 'questions' | 'decisions' | 'blocked' | 'reviews' | 'lessons' | 'turns';

export interface AfkHubReport {
  /** In the contract's order, each present. A kind this app does not know may appear from a newer hub. */
  sections: { kind: AfkReportKind | (string & {}); entries: AfkReportEntry[] }[];
}

export interface AfkReportEntry {
  /** Plain text written only by the hub: never agent text, names, ids, agent-chosen branches, commit messages or file paths. */
  text: string;
  /** Every piece of agent-supplied text. text may be '' when the entry only names the agent. */
  quote: { agentId: string | null; agentName: string; text: string } | null;
}

/** Providers whose agents can use the hub's tools, and so can lead a session. */
export const AFK_LEAD_PROVIDERS: Provider[] = ['claude', 'gpt', 'mock'];

export const AFK_GOAL_MAX = 5000;
export const AFK_COMMANDS_MAX = 20;
export const AFK_COMMAND_MAX = 200;
export const LESSON_MAX_LENGTH = 2000;
export const LESSONS_TOTAL_MAX = 10000;

export function isLesson(n: Note): boolean {
  return n.lesson === true;
}

// ------------------------------------------------------------------ contract v1.19: Grok Bot connection

/** Why turning on the Grok Bot connection failed. Others may appear; show plain help and `message`. */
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

export const GROKBOT_CONNECTION_ERRORS: GrokBotConnectionError[] = [
  'ngrok_missing',
  'ngrok_signed_out',
  'ngrok_busy',
  'ngrok_inspecting',
  'no_internet',
  'port_busy',
  'address_check_failed',
  'tunnel_lost',
  'credential_store',
  'environment_invalid',
  'ngrok_failed',
];

/** The gateway that lets Grok Bots read and answer, turned on from the app. Never holds the password. */
export interface GrokBotConnection {
  state: 'off' | 'starting' | 'waiting' | 'connected' | 'failed';
  /** Set only when failed. `message` is plain words from the hub, but treat it as untrusted text. */
  error: { code: GrokBotConnectionError | (string & {}); message: string } | null;
  /** "https://<public host>/mcp" while waiting or connected, else null. Untrusted text from ngrok. */
  serverUrl: string | null;
  headerName: 'Authorization';
  hasPassword: boolean;
  /** Contract v1.21: the owner pasted an ngrok authtoken into the app. The token is never returned. */
  hasNgrokToken: boolean;
  autoStart: boolean;
  setBy: 'app' | 'environment';
  tunnel: 'hub' | 'owner' | null;
  serverUrlChanged: boolean;
  previousServerUrl: string | null;
  lastConnectedAt: string | null;
  notice: string | null;
}

// ------------------------------------------------------------------ contract v1.20: one-button agents

export type OptionProvider = 'claude' | 'gpt' | 'gemini';

export interface SetupStep {
  /** Plain words from the hub. Show as text. */
  text: string;
  /** A command to copy, or null. */
  command: string | null;
  /** A link, or null. */
  url: string | null;
}

/** One provider the owner can add with one button. Always claude, gpt, gemini, in that order. */
export interface AgentOption {
  provider: OptionProvider;
  state: 'ready' | 'not_installed' | 'not_signed_in' | 'checking' | 'error';
  /** Plain words from the hub; null when ready. */
  reason: string | null;
  version: string | null;
  /** id is free right now; model null = provider default. */
  defaults: { id: string; name: string; model: string | null };
  /** The owner's existing agents of this provider (not team helpers). */
  agentIds: string[];
  setup: { install: SetupStep; signIn: SetupStep };
}

// ------------------------------------------------------------------ contract v1.22: adding a Grok Bot by one message

export interface GrokBotInvite {
  /** A join window is open. */
  open: boolean;
  /** 10 minutes after Add Grok Bot was clicked. */
  expiresAt: string | null;
  /** The message to paste to the bot: only in the POST response, null everywhere else. Holds no secret. */
  message: string | null;
}

export interface PendingGrokBot {
  /** "pending-..."; not an agent id. */
  id: string;
  /** Written by the bot: untrusted text, shown as plain text only. */
  name: string;
  /** Host of the routine's POST to address, once known. */
  webhookHost: string | null;
  has: { url: boolean; key: boolean };
  /** What the owner still needs to paste; empty means Allow is possible. */
  missing: ('url' | 'key')[];
  createdAt: string;
  /** Pending bots are dropped after 24 hours. */
  expiresAt: string;
}
