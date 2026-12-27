import type { ActivityFile, ActivityKind } from '../features/activity/types.js';
import type { Provider } from '../types.js';

/**
 * A step of an agent's turn, as its CLI reports it. Raw: the activity feature cleans it. Pass only
 * named fields, never a tool's whole input, its output or a file's contents.
 */
export interface ActivityUpdate {
  /** The CLI's own id for the step. A later update with the same key changes that step. */
  key: string;
  status: 'running' | 'done' | 'failed' | 'refused';
  /** Needed the first time; an update for an unknown key without it is ignored. */
  kind?: Exclude<ActivityKind, 'more'>;
  detail?: string | null;
  /** Shown instead of detail: a path, made relative to the turn's folder. */
  path?: string | null;
  /** Shown instead of detail: an address, without its query. */
  url?: string | null;
  files?: ActivityFile[];
  /** The changed file is new. */
  created?: boolean;
  /** For kind 'cloud': what the hub saw. */
  cloud?: 'sent' | 'read' | 'replied';
}

export interface Detection {
  available: boolean;
  /** Plain words shown to the user when unavailable. */
  reason: string | null;
  model: string | null;
  /** Why it is unavailable, for one-button setup. Missing means error. */
  kind?: 'not_installed' | 'not_signed_in' | 'error';
}

export interface TurnInput {
  agentId: string;
  agentName: string;
  /** Model chosen for this agent, or null for the driver's default. */
  model: string | null;
  /** The agent's role. Already included in `prompt`; given separately for webhook bodies. */
  instructions: string;
  /** What the agent may do in cwd. */
  access: 'read' | 'edit';
  /** Absolute project folder, or null. Never sent off this machine. */
  projectPath: string | null;
  /**
   * For a team with a worktree: its recorded Git folders, which any Git command the driver runs
   * must name instead of discovering a repository from `projectPath`.
   */
  teamGit?: { root: string; gitDir: string; commonDir: string };
  roomId: string;
  roomName: string;
  /** Id of the streaming message this turn fills. */
  messageId: string;
  /** Full prompt: room context, recent messages and the message to answer. */
  prompt: string;
  /** The message being answered. */
  trigger: { id: string; authorName: string; authorKind: 'user' | 'agent' | 'system'; text: string };
  /** Agents in the room, for adapters that describe the room themselves. */
  roomAgents: { id: string; name: string }[];
  /** Folder the agent works in. */
  cwd: string;
  /** True when cwd is the empty folder the hub made for the room. */
  hubFolder: boolean;
  signal: AbortSignal;
  onDelta: (text: string) => void;
  /** Reports a step of the turn, for the activity feature. */
  onActivity?: (update: ActivityUpdate) => void;
  /** Posts a system message in the room (used by the Grok Bot driver). */
  postSystem: (text: string) => void;
  /** Whether the agent may use its own web search and page reading. Default true. */
  webAccess?: boolean;
  /** Grok Bot only: the routine webhook and its key. */
  webhook?: { url: string; key: string };
  /**
   * The hub's MCP tools for this turn: the /mcp URL and a random token that stops working when
   * the turn ends. Adapters pass the token through the environment, never on the command line.
   */
  mcp?: { url: string; token: string };
  /**
   * AFK mode: exact commands the owner allowed for this session, given through the CLI's own
   * documented allow rules. Empty or missing means none.
   */
  allowedCommands?: string[];
  /**
   * AFK mode: Grok Bot code was merged into this worktree and no local agent has reviewed it yet.
   * The turn gets no allowed commands, and Codex runs with its read-only sandbox.
   */
  reviewHold?: boolean;
  /**
   * The room lets the agent ask the owner to run commands, through the hub's tool ask_owner.
   * `waiting` is true while a question is open: that time does not count toward the turn's limit.
   */
  askOwner?: { waiting(): boolean };
  /** Folders outside cwd the agent may read, never change. No driver uses it before slice 3C. */
  readDirs?: string[];
  /** Pictures to show the agent. No driver uses it before slice 3C. */
  images?: string[];
}

export interface TurnResult {
  inputTokens: number | null;
  outputTokens: number | null;
}

/** Runs turns for every agent of one provider. */
export interface Driver {
  readonly provider: Provider;
  /** Checks whether the provider can run on this machine. */
  detect(): Promise<Detection>;
  run(input: TurnInput): Promise<TurnResult>;
  /** Called when an agent is deleted, so anything it was given stops working at once. */
  forgetAgent?(agentId: string): void;
}

/** Thrown for failures the user should read, such as a CLI error. */
export class AdapterError extends Error {
  constructor(
    message: string,
    /** Set when the failure means the agent is not signed in. */
    public readonly authProblem = false,
  ) {
    super(message);
  }
}

export function abortError(): Error {
  const e = new Error('Stopped');
  e.name = 'AbortError';
  return e;
}

export function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

const AUTH_PATTERN =
  /(not (logged|signed) in|log ?in required|please (log|sign) ?in|unauthori[sz]ed|authenticat|invalid api key|api key (is )?(missing|invalid|not set))/i;

export function looksLikeAuthProblem(text: string): boolean {
  return AUTH_PATTERN.test(text);
}

/** Last part of a CLI's stderr, trimmed for an error message. */
export function tail(text: string, max = 600): string {
  const t = text.trim();
  return t.length > max ? '…' + t.slice(-max) : t;
}
