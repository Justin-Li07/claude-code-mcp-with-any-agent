// Contract v1.34, "Grok Bot code: review first, merge after". Every path, branch, conflict and diff
// here is untrusted text from the bot: plain text only, through lib/safeText.

export type BotCommitState = 'waiting' | 'reviewed' | 'conflict' | 'in_folder';
export type BotFileStatus = 'added' | 'modified' | 'deleted' | 'type_changed';
export type BotFileReview = 'agent_config' | 'script' | 'package' | 'ci' | 'git_config';

export interface BotCommitFile {
  /** Untrusted. Sent back as `file` exactly as received. */
  path: string;
  status: BotFileStatus | (string & {});
  /** Why to look at it first; null for any other file. A newer hub may send a value this app does not know. */
  review: BotFileReview | (string & {}) | null;
}

export interface BotCommit {
  roomId: string;
  /** Full hash. */
  commit: string;
  branch: string;
  /** The Grok Bot the branch names, if there is one. */
  botId: string | null;
  /** in_folder: already in the working folder, and nobody reviewed it. */
  state: BotCommitState | (string & {});
  requestedBy: string | null;
  /** Who has, or had, the review turn. */
  reviewerId: string | null;
  createdAt: string;
  /** The first 200, those to review first at the top. */
  files: BotCommitFile[];
  /** 0 with state in_folder if Git cannot tell. */
  totalFiles: number;
  conflicts: string[];
  /** Error code of the last merge that failed. */
  problem: string | null;
}

export interface BotCommitPage {
  commit: string;
  branch: string;
  /** From 1. */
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

/** The same entry of the list. One commit can be on two branches, each with its own state. */
export const sameEntry = (a: BotCommit, b: BotCommit) => a.commit === b.commit && a.branch === b.branch;

/** Files on one page of the list. */
export const FILES_PER_PAGE = 200;

/** What the hub wants with an accept. Only AcceptDialog may use it, after the owner confirmed that exact commit. */
export const ACCEPT_PHRASE = 'accept unreviewed code';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function readFiles(v: unknown): BotCommitFile[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObject).map((f) => ({ path: text(f.path), status: text(f.status), review: textOrNull(f.review) }));
}

/** The hub's list with every field in place, so one odd entry cannot break the room. */
export function readBotCommits(v: unknown): BotCommit[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObject).map((c) => {
    const files = readFiles(c.files);
    return {
      roomId: text(c.roomId),
      commit: text(c.commit),
      branch: text(c.branch),
      botId: textOrNull(c.botId),
      state: text(c.state),
      requestedBy: textOrNull(c.requestedBy),
      reviewerId: textOrNull(c.reviewerId),
      createdAt: text(c.createdAt),
      files,
      totalFiles: typeof c.totalFiles === 'number' ? c.totalFiles : files.length,
      conflicts: Array.isArray(c.conflicts) ? c.conflicts.filter((x): x is string => typeof x === 'string') : [],
      problem: textOrNull(c.problem),
    };
  });
}
