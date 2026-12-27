/**
 * The Git side of `share_branch` and `merge_bot_branch` (Teams, phase 2, see
 * docs/PROTOCOL.md).
 *
 * - `scanForSecrets` checks what a commit of the worktree would really contain.
 * - `commitTeamWorktree` commits a team worktree's non-ignored changes after that check.
 * - `diffAgainstRemote` is the hub's own diff of a commit against what the remote has.
 * - `pushTeamCommit` pushes one exact commit to `refs/heads/team/...`, never forcing.
 * - `fetchBotCommit` fetches a `grokbot/...` commit into a store of its own and lists what it changes.
 * - `botCommitDiff` shows one file of it for the review.
 * - `mergeReviewedCommit` merges that exact commit once a local agent reviewed it.
 *
 * No approval logic lives here; the caller decides when each step may run.
 * Git always runs with an argument array, no shell, and hooks disabled, against
 * the team's recorded Git folders (`TeamGitDirs`), never a repository found
 * from files in the worktree. The remote's URL is read only from the project's
 * own config file. No function changes Git config, or touches anything but the
 * team worktree, its branch and the given remote branch. URLs in results and errors never carry
 * credentials, and secret findings never include the secret.
 */
import { showInvisible as vis } from '../names.js';
import { spawn } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killTree } from '../spawn.js';
import { findUnsafeGitConfig, gitInvocation, hubGitCwd, looksLikeMissingSignIn, notSignedInMessage, teamGitDirsProblem, unsafeConfigMessage, type TeamGitDirs, mergeHeads } from './worktrees.js';

// ---------------------------------------------------------------------------
// Errors and public types

export type TeamSharingErrorCode =
  | 'invalid_argument'
  | 'not_a_directory'
  | 'not_a_team_worktree'
  | 'worktree_redirected'
  | 'unsafe_git_config'
  | 'wrong_branch'
  | 'remote_changed'
  | 'url_rewritten'
  | 'no_identity'
  | 'nothing_to_commit'
  | 'secrets_found'
  | 'uncommitted_changes'
  | 'remote_not_found'
  | 'not_github'
  | 'commit_not_found'
  | 'diff_unavailable'
  | 'branch_not_found'
  | 'branch_moved'
  | 'would_need_force'
  | 'too_many_commits'
  | 'merge_conflict'
  | 'merge_failed'
  | 'fetch_failed'
  | 'push_failed'
  | 'timeout'
  | 'not_signed_in'
  | 'git_unavailable'
  | 'git_failed';

export class TeamSharingError extends Error {
  readonly code: TeamSharingErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: TeamSharingErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(redactCredentials(message));
    this.name = 'TeamSharingError';
    this.code = code;
    this.details = details;
  }
}

export interface SecretFinding {
  /** Path relative to the repository root, with `/` separators. */
  file: string;
  /** The commit the file was found in, for pushes; absent for what would be committed. */
  commit?: string;
  /** Why the file looks like it holds a secret, such as `private key (line 3)`. Never the secret. */
  reasons: string[];
}

export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'type_changed';

export interface FileChange {
  path: string;
  status: FileChangeStatus;
}

export interface CommitResult {
  /** Full hash of the new commit. */
  commit: string;
  parent: string;
  branch: string;
  files: string[];
  changes: FileChange[];
}

export interface RemoteTarget {
  /** Called right before `git push` starts; throwing stops the push with nothing sent. */
  beforePush?: () => void;
  /** The team's recorded Git folders. */
  git: TeamGitDirs;
  /** Name of a configured remote, such as `origin`. Its URL is used directly. */
  remote: string;
  /**
   * The exact URL recorded when the push was requested. When set, the push and diff go to this
   * URL, and fail with `remote_changed` if the remote's URL is no longer exactly this.
   */
  url?: string;
  /** `team/...` branch on the remote. */
  branch: string;
  /** Full commit hash. */
  commit: string;
  /** Only GitHub URLs are accepted unless this is false (for tests and GitHub Enterprise). Default true. */
  requireGitHub?: boolean;
}

export interface DiffFile {
  path: string;
  status: FileChangeStatus;
  /** Lines added and removed; `null` for binary files. */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface RemoteDiff {
  /** Remote URL without credentials. */
  remoteUrl: string;
  branch: string;
  commit: string;
  /** Commit the diff starts from, or `null` if the remote has nothing in common (diff against an empty tree). */
  base: string | null;
  /** Where `base` came from: the remote team branch, the remote's default branch, or nothing. */
  baseSource: 'remote_branch' | 'remote_default_branch' | 'none';
  /** False if the remote team branch exists and pushing would need a force-push. */
  fastForward: boolean;
  files: DiffFile[];
  additions: number;
  deletions: number;
  /** Unified diff text, cut at `MAX_PATCH_BYTES`. */
  patch: string;
  patchTruncated: boolean;
}

export interface PushResult {
  remoteUrl: string;
  branch: string;
  commit: string;
  /** False if the remote branch already pointed at `commit`, so nothing was pushed. */
  pushed: boolean;
  /** True if the remote branch did not exist before. */
  created: boolean;
  /** Commits checked for secrets before pushing. */
  scannedCommits: number;
}

export interface BotCommitTarget {
  /** The team's recorded Git folders. */
  git: TeamGitDirs;
  remote: string;
  /** `grokbot/...` branch on the remote. */
  branch: string;
  /** Full hash the bot named. */
  commit: string;
  /**
   * Folder for the commit's objects, outside the project's repository. Until the review no branch,
   * tag, FETCH_HEAD or object in the project names or holds the commit.
   */
  store: string;
  requireGitHub?: boolean;
}

/** What to read of a fetched commit: the difference between two objects, in the project's repository or the store. */
export interface BotCommitRange {
  git: TeamGitDirs;
  /** Null for a commit that is already in the project's repository. */
  store: string | null;
  /** The worktree's commit. */
  from: string;
  /** What the merge would leave: a tree in the store; with conflicts, the bot's own commit. */
  to: string;
}

export interface FetchedBotCommit extends BotCommitRange {
  store: string;
  files: MergedFile[];
  /** Files the merge cannot settle by itself. */
  conflicts: string[];
}

export interface ReviewedMergeTarget {
  git: TeamGitDirs;
  branch: string;
  commit: string;
  store: string;
  /**
   * Called when everything is ready, before anything of the commit enters the project. The hub ends
   * the turns in the worktree here. If it throws, nothing is merged.
   */
  beforeMerge?: () => Promise<void>;
}

export type ReviewCategory = 'agent_config' | 'script' | 'package' | 'ci' | 'git_config';

export interface MergedFile extends FileChange {
  /** Set for files to review before running anything; these are listed first. */
  category: ReviewCategory | null;
}

export interface MergeResult {
  /** False if the commit was already part of the team branch. */
  merged: boolean;
  fastForward: boolean;
  /** Team branch commit before and after the merge. */
  before: string;
  after: string;
}

export const MAX_PATCH_BYTES = 2 * 1024 * 1024;
export const MAX_SCANNED_COMMITS = 2000;
const MAX_SCANNED_BLOB_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 10_000;
/** Time limit for a command that reaches a remote (ls-remote, fetch, push). */
export const NETWORK_TIMEOUT_MS = 120_000;
/** The limit in use; tests lower it. */
export const gitNetworkLimit = { ms: NETWORK_TIMEOUT_MS };
const LOCAL_TIMEOUT_MS = 120_000;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EMPTY_TREE: Record<string, string> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

// ---------------------------------------------------------------------------
// Credentials in URLs

/** Removes user names, passwords and tokens from URLs, in a URL or in any text. */
export function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@'"]+@/gi, '$1');
}

// ---------------------------------------------------------------------------
// Running Git

interface RunOptions {
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
  /** For commands that reach a remote: its URL, for plain sign-in and time-limit errors. */
  remoteUrl?: string;
  /** What did not happen, for the sign-in error, such as "nothing was pushed". */
  remoteWhat?: string;
  /** Keep at most about this much of the output; the rest is read and dropped. */
  maxBytes?: number;
  /** Commands that need no files (reading, fetching from and pushing to a remote) get no work tree. */
  noWorkTree?: boolean;
}

interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

async function run(t: TeamGitDirs, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const invocation = await gitInvocation(args, options.env, options.noWorkTree ? { gitDir: t.gitDir, commonDir: t.commonDir } : t);
  // Git starts in an empty folder of the hub's own, never in the worktree, where agents write.
  const cwd = await hubGitCwd();
  return new Promise((resolve, reject) => {
    const child = spawn('git', invocation.args, {
      cwd,
      env: invocation.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Git's helper processes (such as git-remote-https) hold the pipes open, so the whole
      // tree is stopped and the call ends now instead of waiting for them to close.
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null);
    }, options.timeoutMs ?? LOCAL_TIMEOUT_MS);
    let kept = 0;
    child.stdout.on('data', (d: Buffer) => {
      if (options.maxBytes !== undefined && kept >= options.maxBytes) return;
      kept += d.length;
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        error.code === 'ENOENT'
          ? new TeamSharingError('git_unavailable', 'Git was not found on PATH.')
          : new TeamSharingError('git_failed', `Could not run git: ${error.message}`),
      );
    });
    child.on('close', (code) => finish(code));
    function finish(code: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        const limit = Math.round((options.timeoutMs ?? LOCAL_TIMEOUT_MS) / 1000);
        reject(
          new TeamSharingError(
            'timeout',
            options.remoteUrl
              ? `Git took longer than ${limit} seconds to reach the remote and was stopped. Check the connection, and that Git is signed in to that host (for GitHub: \`gh auth login\`, then \`gh auth setup-git\`).`
              : `git ${args[0] ?? ''} took longer than ${limit} seconds and was stopped.`,
          ),
        );
        return;
      }
      if (code !== 0 && options.remoteUrl && looksLikeMissingSignIn(Buffer.concat(err).toString('utf8'))) {
        reject(new TeamSharingError('not_signed_in', notSignedInMessage(options.remoteUrl, options.remoteWhat ?? 'Git could not reach the remote')));
        return;
      }
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    }
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

async function git(t: TeamGitDirs, args: string[], options: RunOptions = {}): Promise<string> {
  const result = await run(t, args, options);
  if (result.code !== 0) {
    throw new TeamSharingError('git_failed', `git ${args[0] ?? ''} failed: ${result.stderr.trim()}`, {
      stderr: redactCredentials(result.stderr.trim()),
    });
  }
  return result.stdout.toString('utf8');
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l !== '');
}

// ---------------------------------------------------------------------------
// Validation

function requireSha(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
    throw new TeamSharingError('invalid_argument', `${label} must be a full commit hash.`);
  }
  return value;
}

async function requireBranch(cwd: TeamGitDirs, value: unknown, prefix: 'team/' | 'grokbot/'): Promise<string> {
  if (typeof value !== 'string' || !value.startsWith(prefix) || value.length <= prefix.length) {
    throw new TeamSharingError('invalid_argument', `The branch must start with ${prefix}.`);
  }
  const check = await run(cwd, ['check-ref-format', `refs/heads/${value}`]);
  if (check.code !== 0 || value.includes('\\')) {
    throw new TeamSharingError('invalid_argument', `"${value}" is not a valid branch name.`);
  }
  return value;
}

/**
 * Checks the team's recorded folders before any Git command: the worktree exists, its `.git`
 * file still points at the recorded Git folder, and the repository's own config sets nothing
 * that would run a program or send data elsewhere.
 */
async function requireTeamGit(t: TeamGitDirs): Promise<TeamGitDirs> {
  if (!t || typeof t.root !== 'string' || typeof t.gitDir !== 'string' || typeof t.commonDir !== 'string') {
    throw new TeamSharingError('invalid_argument', 'The team\'s Git folders are missing.');
  }
  const absolute = path.resolve(t.root);
  let isDir = false;
  try {
    isDir = (await fs.stat(absolute)).isDirectory();
  } catch {
    // fall through
  }
  if (!isDir) throw new TeamSharingError('not_a_directory', `Not a folder: ${absolute}`);
  const problem = await teamGitDirsProblem(t);
  if (problem) {
    throw new TeamSharingError('worktree_redirected', `${problem} Nothing was committed or pushed; restore the file or delete the team.`);
  }
  const unsafe = await findUnsafeGitConfig(t.root, t);
  if (unsafe.length > 0) throw new TeamSharingError('unsafe_git_config', unsafeConfigMessage(unsafe), { settings: unsafe });
  return t;
}

/** True for github.com URLs over HTTPS or SSH. */
export function isGitHubUrl(url: string): boolean {
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)/.exec(url);
  if (scp) return /^(?:ssh\.)?github\.com$/i.test(scp[1] ?? '');
  try {
    const parsed = new URL(url);
    if (!['https:', 'ssh:'].includes(parsed.protocol)) return false;
    return /^(?:ssh\.)?github\.com$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Refuses a URL that url.<base>.insteadOf or pushInsteadOf from any level of Git config
 * (system, global, the repository's, the worktree's, or files they include) would rewrite,
 * since Git applies those even to a URL given on the command line.
 */
async function requireNoUrlRewrite(cwd: TeamGitDirs, url: string): Promise<void> {
  const result = await run(cwd, ['config', '--show-scope', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$']);
  if (result.code !== 0 && result.code !== 1) {
    throw new TeamSharingError('git_failed', `git config failed: ${result.stderr.trim()}`);
  }
  for (const line of lines(result.stdout.toString('utf8'))) {
    const m = /^(\S+)\s+url\..*\.(?:insteadof|pushinsteadof)\s(.*)$/i.exec(line);
    if (!m) continue;
    const [, scope, prefix] = m;
    if (prefix && url.startsWith(prefix)) {
      const where = scope === 'global' ? 'Your global Git config' : scope === 'system' ? 'The system Git config' : "The project's Git config";
      throw new TeamSharingError(
        'url_rewritten',
        `${where} rewrites ${redactCredentials(url)} (url...insteadOf or pushInsteadOf), so the hub will not fetch from or push to it. Remove that setting, or set the remote to the URL it is rewritten to.`,
      );
    }
  }
}

/** The current URL of a configured remote, checked as the hub will use it. */
export async function currentRemoteUrl(t: TeamGitDirs, remote: string, requireGitHub = true): Promise<string> {
  const dir = await requireTeamGit(t);
  const url = await resolveRemoteUrl(dir, remote, requireGitHub);
  await requireNoUrlRewrite(dir, url);
  return url;
}

/**
 * Resolves a remote's URL from the project's own config file only (`<commonDir>/config`, without
 * its includes), ignoring worktree config, push URLs and push settings.
 */
async function resolveRemoteUrl(cwd: TeamGitDirs, remote: unknown, requireGitHub: boolean): Promise<string> {
  if (typeof remote !== 'string' || !REMOTE_NAME_PATTERN.test(remote)) {
    throw new TeamSharingError('invalid_argument', 'remote must be the name of a configured remote, such as origin.');
  }
  // The URL as configured. `git remote get-url` would already apply insteadOf rewriting.
  const result = await run(cwd, ['config', '--file', path.join(cwd.commonDir, 'config'), '--get', `remote.${remote}.url`]);
  const url = lines(result.stdout.toString('utf8'))[0];
  if (result.code !== 0 || !url) {
    throw new TeamSharingError('remote_not_found', `There is no remote named ${remote}.`);
  }
  // `<helper>::<address>` would run a remote helper program.
  if (url.startsWith('-') || /[\0\r\n]/.test(url) || /^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) {
    throw new TeamSharingError('invalid_argument', 'The remote URL is not usable.');
  }
  if (requireGitHub && !isGitHubUrl(url)) {
    throw new TeamSharingError('not_github', `The remote ${remote} is not a GitHub repository: ${redactCredentials(url)}`);
  }
  return url;
}

// ---------------------------------------------------------------------------
// Worktree helpers

interface TeamWorktreeInfo {
  t: TeamGitDirs;
  root: string;
  branch: string;
  head: string;
  objectFormat: string;
}

async function requireTeamWorktree(t: TeamGitDirs, expectedBranch?: string): Promise<TeamWorktreeInfo> {
  const out = await run(t, ['rev-parse', '--show-object-format']);
  const [objectFormat] = lines(out.stdout.toString('utf8'));
  if (out.code !== 0 || !objectFormat) {
    throw new TeamSharingError('not_a_team_worktree', 'The team\'s Git folder is not a Git worktree.');
  }
  const root = t.root;
  const branchResult = await run(t, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = lines(branchResult.stdout.toString('utf8'))[0];
  if (expectedBranch !== undefined) {
    if (branchResult.code !== 0 || !branch) {
      throw new TeamSharingError('wrong_branch', `The worktree is on a detached commit, not on the team's branch ${vis(expectedBranch)}. Switch back to ${vis(expectedBranch)}; nothing was committed.`);
    }
    if (branch !== expectedBranch) {
      throw new TeamSharingError('wrong_branch', `The worktree is on ${vis(branch)}, not on the team's branch ${vis(expectedBranch)}. Switch back to ${vis(expectedBranch)}; nothing was committed.`);
    }
  }
  if (branchResult.code !== 0 || !branch || !branch.startsWith('team/')) {
    throw new TeamSharingError('not_a_team_worktree', 'The worktree is not on a team/... branch.');
  }
  const head = lines(await git(t, ['rev-parse', '--verify', 'HEAD^{commit}']))[0] ?? '';
  return { t, root: path.resolve(root), branch, head, objectFormat };
}

interface Identity {
  name: string;
  email: string;
}

/** The owner's Git identity from Git config. Never invented. */
async function ownerIdentity(cwd: TeamGitDirs): Promise<Identity> {
  const read = async (key: string): Promise<string> => {
    const result = await run(cwd, ['config', '--get', key]);
    return result.code === 0 ? lines(result.stdout.toString('utf8'))[0]?.trim() ?? '' : '';
  };
  const name = await read('user.name');
  const email = await read('user.email');
  if (!name || !email) {
    const missing = [!name && 'user.name', !email && 'user.email'].filter(Boolean).join(' and ');
    throw new TeamSharingError(
      'no_identity',
      `Commits need an author, but Git has no ${missing}. Set it with "git config --global ${missing.split(' ')[0]} ..." and try again.`,
    );
  }
  return { name, email };
}

function identityEnv(identity: Identity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

// ---------------------------------------------------------------------------
// Raw diffs

interface RawEntry {
  path: string;
  status: FileChangeStatus;
  newMode: string;
  newBlob: string;
}

const STATUS_NAMES: Record<string, FileChangeStatus> = { A: 'added', M: 'modified', D: 'deleted', T: 'type_changed' };

/** Parses `--raw -z --no-abbrev --no-renames` output. */
function parseRaw(out: Buffer): RawEntry[] {
  const fields = out.toString('utf8').split('\0');
  const entries: RawEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const header = fields[i] ?? '';
    if (!header.startsWith(':')) continue;
    const parts = header.slice(1).split(' ');
    const file = fields[i + 1] ?? '';
    i++;
    const statusLetter = (parts[4] ?? '').charAt(0);
    entries.push({
      path: file,
      status: STATUS_NAMES[statusLetter] ?? 'modified',
      newMode: parts[1] ?? '',
      newBlob: parts[3] ?? '',
    });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Secret scanning

const NAME_RULES: { test: (base: string, full: string) => boolean; reason: string }[] = [
  {
    test: (b) => /^\.env(\..+)?$/i.test(b) && !/^\.env\.(example|sample|template|dist|defaults)$/i.test(b),
    reason: 'environment file (.env)',
  },
  { test: (b) => /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx|tfstate|tfvars)$/i.test(b), reason: 'key or credential file' },
  { test: (b) => /^id_(rsa|dsa|ecdsa|ed25519)$/i.test(b), reason: 'SSH private key file' },
  {
    test: (b) => /^(\.netrc|_netrc|\.git-credentials|\.pypirc|\.htpasswd|credentials\.json|client_secrets?\.json|secrets?\.(json|ya?ml|toml))$/i.test(b),
    reason: 'credentials file',
  },
  { test: (b) => /^service[-_]?account.*\.json$/i.test(b), reason: 'service account key file' },
  { test: (_b, f) => /(^|\/)\.aws\/credentials$/i.test(f) || /(^|\/)\.ssh\//i.test(f), reason: 'credentials file' },
  { test: (b) => /^grok-bots\.json$/i.test(b), reason: 'Grok Bot settings file' },
];

const CONTENT_RULES: { pattern: RegExp; reason: string }[] = [
  { pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/, reason: 'private key' },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, reason: 'AWS access key' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, reason: 'GitHub token' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{50,}\b/, reason: 'GitHub token' },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/, reason: 'GitLab token' },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, reason: 'Slack token' },
  { pattern: /\b[rs]k_live_[A-Za-z0-9]{20,}\b/, reason: 'Stripe key' },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/, reason: 'Anthropic API key' },
  { pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/, reason: 'OpenAI-style API key' },
  { pattern: /\bxai-[A-Za-z0-9]{20,}\b/, reason: 'xAI API key' },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, reason: 'Google API key' },
  { pattern: /\bnpm_[A-Za-z0-9]{36}\b/, reason: 'npm token' },
  { pattern: /_authToken\s*=\s*[^\s$]{8,}/, reason: 'npm auth token' },
  { pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{3,}@/i, reason: 'password in a URL' },
  { pattern: /"private_key"\s*:\s*"-----BEGIN/, reason: 'private key' },
];

const ASSIGNMENT = /(?:^|[^A-Za-z0-9])((?:api|access|auth|client|secret|private|app)?[_-]?(?:key|secret|token|password|passwd|pwd)|password|passwd|secret|token)["']?\s*[:=]\s*(["'`]?)([^\s"'`,;]+)\2/i;
const PLACEHOLDER = /^(?:\$|\{\{|<|%|\*+$)|process\.env|os\.environ|getenv|example|placeholder|changeme|change_me|your[_-]|xxxx|redacted|dummy|^(?:null|undefined|none|true|false)$/i;

function assignmentLooksSecret(line: string): boolean {
  const match = ASSIGNMENT.exec(line);
  if (!match) return false;
  const quoted = (match[2] ?? '') !== '';
  const value = match[3] ?? '';
  if (PLACEHOLDER.test(value)) return false;
  if (quoted) return value.length >= 8 && !/\s/.test(value);
  // Unquoted: require something that does not look like code, e.g. KEY=a1b2c3d4e5f6.
  return value.length >= 12 && /[0-9]/.test(value) && /[A-Za-z]/.test(value) && !/[()[\]]/.test(value);
}

/** Checks one file's name and content. Returns reasons, never the matched text. */
export function scanFile(file: string, content: Buffer | null): string[] {
  const reasons = new Set<string>();
  const normalized = file.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  for (const rule of NAME_RULES) {
    if (rule.test(base, normalized)) reasons.add(`file name looks like a ${rule.reason}`);
  }
  if (content && content.length <= MAX_SCANNED_BLOB_BYTES && !content.subarray(0, 8000).includes(0)) {
    const textLines = content.toString('utf8').split(/\r?\n/);
    const seen = new Set<string>();
    textLines.forEach((line, index) => {
      if (line.length > 10_000) line = line.slice(0, 10_000);
      for (const rule of CONTENT_RULES) {
        if (!seen.has(rule.reason) && rule.pattern.test(line)) {
          seen.add(rule.reason);
          reasons.add(`${rule.reason} (line ${index + 1})`);
        }
      }
      if (!seen.has('assignment') && assignmentLooksSecret(line)) {
        seen.add('assignment');
        reasons.add(`possible hard-coded password or key (line ${index + 1})`);
      }
    });
  }
  return [...reasons];
}

/** Reads blobs with one `git cat-file --batch`. */
async function readBlobs(cwd: TeamGitDirs, blobs: string[]): Promise<Map<string, Buffer | null>> {
  const result = new Map<string, Buffer | null>();
  const unique = [...new Set(blobs)];
  if (unique.length === 0) return result;
  const out = await run(cwd, ['cat-file', '--batch'], { input: unique.map((b) => `${b}\n`).join('') });
  if (out.code !== 0) throw new TeamSharingError('git_failed', `git cat-file failed: ${out.stderr.trim()}`);
  const buf = out.stdout;
  let offset = 0;
  while (offset < buf.length) {
    const newline = buf.indexOf(0x0a, offset);
    if (newline === -1) break;
    const header = buf.subarray(offset, newline).toString('utf8').split(' ');
    offset = newline + 1;
    const sha = header[0] ?? '';
    if (header[1] === 'missing' || header.length < 3) {
      result.set(sha, null);
      continue;
    }
    const size = Number.parseInt(header[2] ?? '0', 10);
    result.set(sha, header[1] === 'blob' && size <= MAX_SCANNED_BLOB_BYTES ? buf.subarray(offset, offset + size) : null);
    offset += size + 1;
  }
  return result;
}

async function scanEntries(cwd: TeamGitDirs, entries: RawEntry[], commit?: string): Promise<SecretFinding[]> {
  const present = entries.filter((e) => e.status !== 'deleted' && e.newMode !== '160000' && SHA_PATTERN.test(e.newBlob));
  const blobs = await readBlobs(cwd, present.map((e) => e.newBlob));
  const findings: SecretFinding[] = [];
  for (const entry of present) {
    const reasons = scanFile(entry.path, blobs.get(entry.newBlob) ?? null);
    if (reasons.length > 0) findings.push(commit ? { file: entry.path, commit, reasons } : { file: entry.path, reasons });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// What would be committed

interface StagedSnapshot {
  tree: string;
  entries: RawEntry[];
  cleanup: () => Promise<void>;
}

/**
 * Stages every non-ignored change into a temporary copy of the worktree's
 * index, so the real index is untouched until a commit actually happens.
 */
async function stageSnapshot(wt: TeamWorktreeInfo): Promise<StagedSnapshot> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-share-'));
  const cleanup = () => fs.rm(tempDir, { recursive: true, force: true });
  try {
    const realIndex = lines(await git(wt.t, ['rev-parse', '--path-format=absolute', '--git-path', 'index']))[0] ?? '';
    const tempIndex = path.join(tempDir, 'index');
    try {
      await fs.copyFile(realIndex, tempIndex);
    } catch {
      // No index yet: start from HEAD.
      await git(wt.t, ['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: tempIndex } });
    }
    const env = { GIT_INDEX_FILE: tempIndex };
    await git(wt.t, ['add', '--all', '--', ':/'], { env });
    const tree = lines(await git(wt.t, ['write-tree'], { env }))[0] ?? '';
    const raw = await run(wt.t, ['diff-index', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', 'HEAD', '--'], { env });
    if (raw.code !== 0) throw new TeamSharingError('git_failed', `git diff-index failed: ${raw.stderr.trim()}`);
    return { tree, entries: parseRaw(raw.stdout), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Checks the changes a commit of this team worktree would really contain. */
export async function scanForSecrets(t: TeamGitDirs): Promise<SecretFinding[]> {
  const wt = await requireTeamWorktree(await requireTeamGit(t));
  const snapshot = await stageSnapshot(wt);
  try {
    return await scanEntries(wt.t, snapshot.entries);
  } finally {
    await snapshot.cleanup();
  }
}

/**
 * Commits every non-ignored change in a team worktree with the owner's Git
 * identity. Commits nothing if the secret check finds anything.
 */
export async function commitTeamWorktree(options: { git: TeamGitDirs; message: string; /** The team's own branch; any other refuses. */ branch?: string }): Promise<CommitResult> {
  const message = options.message;
  if (typeof message !== 'string' || message.trim() === '' || message.length > MAX_MESSAGE_LENGTH || message.includes('\0')) {
    throw new TeamSharingError('invalid_argument', `The commit message must be 1 to ${MAX_MESSAGE_LENGTH} characters.`);
  }
  const wt = await requireTeamWorktree(await requireTeamGit(options.git), options.branch);
  const identity = await ownerIdentity(wt.t);

  const snapshot = await stageSnapshot(wt);
  try {
    const headTree = lines(await git(wt.t, ['rev-parse', `${wt.head}^{tree}`]))[0];
    if (snapshot.entries.length === 0 || snapshot.tree === headTree) {
      throw new TeamSharingError('nothing_to_commit', 'There are no changes to commit.');
    }
    const findings = await scanEntries(wt.t, snapshot.entries);
    if (findings.length > 0) {
      throw new TeamSharingError(
        'secrets_found',
        `Nothing was committed: ${findings.length} file(s) may contain secrets: ${findings.map((f) => vis(f.file)).join(', ')}.`,
        { findings },
      );
    }

    // The exact tree that was checked becomes the commit. No hooks, no signing prompts.
    const commit = lines(
      await git(wt.t, ['commit-tree', '--no-gpg-sign', '-p', wt.head, '-F', '-', snapshot.tree], {
        env: identityEnv(identity),
        input: message.endsWith('\n') ? message : `${message}\n`,
      }),
    )[0] ?? '';
    requireSha(commit, 'The new commit');

    // Moves the branch only if it still points where it did, so concurrent changes are not lost.
    const update = await run(wt.t, ['update-ref', '-m', 'share_branch: commit', `refs/heads/${wt.branch}`, commit, wt.head], {
      env: identityEnv(identity),
    });
    if (update.code !== 0) {
      throw new TeamSharingError('branch_moved', 'The team branch changed while committing; nothing was committed. Try again.');
    }
    // Bring the real index up to the new commit; working files are not touched.
    await git(wt.t, ['reset', '--quiet', '--mixed', commit, '--']);

    const changes = snapshot.entries.map((e) => ({ path: e.path, status: e.status }));
    return { commit, parent: wt.head, branch: wt.branch, files: changes.map((c) => c.path), changes };
  } finally {
    await snapshot.cleanup();
  }
}

// ---------------------------------------------------------------------------
// The remote's state

interface RemoteState {
  url: string;
  heads: Map<string, string>;
  defaultHead: string | null;
  /** Remote tips whose commits exist locally. */
  localTips: string[];
}

async function readRemoteState(cwd: TeamGitDirs, url: string): Promise<RemoteState> {
  const result = await run(cwd, ['ls-remote', '--quiet', '--', url, 'HEAD', 'refs/heads/*'], { timeoutMs: gitNetworkLimit.ms, remoteUrl: url, remoteWhat: 'the hub could not read the remote', noWorkTree: true });
  if (result.code !== 0) {
    throw new TeamSharingError('fetch_failed', `Could not read the remote ${url}: ${result.stderr.trim()}`, {
      stderr: redactCredentials(result.stderr.trim()),
    });
  }
  const heads = new Map<string, string>();
  let defaultHead: string | null = null;
  for (const line of lines(result.stdout.toString('utf8'))) {
    const [sha, ref] = line.split('\t');
    if (!sha || !ref || !SHA_PATTERN.test(sha)) continue;
    if (ref === 'HEAD') defaultHead = sha;
    else if (ref.startsWith('refs/heads/')) heads.set(ref.slice('refs/heads/'.length), sha);
  }
  const candidates = [...new Set([...heads.values(), ...(defaultHead ? [defaultHead] : [])])];
  const localTips: string[] = [];
  if (candidates.length > 0) {
    const check = await run(cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      input: candidates.map((c) => `${c}\n`).join(''),
    });
    for (const line of lines(check.stdout.toString('utf8'))) {
      const [sha, type] = line.split(' ');
      if (sha && type === 'commit') localTips.push(sha);
    }
  }
  return { url, heads, defaultHead, localTips };
}

/** Whether the repository has the commit. Throws on a Git error, which is not the same as "no". */
async function hasCommit(cwd: TeamGitDirs, sha: string): Promise<boolean> {
  const result = await run(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  if (result.code === 0) return true;
  // A commit that is not there gives exit code 1 and no message.
  if (result.code === 1 && result.stderr.trim() === '') return false;
  throw new TeamSharingError('git_failed', `Git could not look up commit ${sha}: ${result.stderr.trim()}`);
}

async function requireCommit(cwd: TeamGitDirs, sha: string): Promise<void> {
  if (!(await hasCommit(cwd, sha))) {
    throw new TeamSharingError('commit_not_found', `The commit ${sha} is not in this repository.`);
  }
}

/** Fetches a remote branch's objects without creating or moving any local ref. */
/** One entry for GIT_ALTERNATE_OBJECT_DIRECTORIES, quoted so that no character in it splits it. */
function alternate(dir: string): string {
  return `"${path.resolve(dir).replace(/\\/g, '/').replace(/"/g, '\\"')}"`;
}

/** Git reads the project's objects but writes new ones only into the store. */
function storeOnly(t: TeamGitDirs, store: string): Record<string, string> {
  return { GIT_OBJECT_DIRECTORY: store, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate(path.join(t.commonDir, 'objects')) };
}

/** For commands that only read: the store beside the project's own objects. Nothing missing is fetched. */
function withStore(store: string | null): RunOptions {
  if (!store) return { noWorkTree: true, env: { GIT_NO_LAZY_FETCH: '1' } };
  return { noWorkTree: true, env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate(store), GIT_NO_LAZY_FETCH: '1' } };
}

async function fetchObjects(cwd: TeamGitDirs, url: string, branch: string, store?: string): Promise<void> {
  const result = await run(
    cwd,
    [
      '-c', 'fetch.fsckObjects=true',
      '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false',
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-prune',
      '--', url, `refs/heads/${branch}`,
    ],
    { timeoutMs: gitNetworkLimit.ms, remoteUrl: url, remoteWhat: 'nothing was fetched', noWorkTree: true, ...(store ? { env: storeOnly(cwd, store) } : {}) },
  );
  if (result.code !== 0) {
    throw new TeamSharingError('fetch_failed', `Could not fetch ${vis(branch)} from ${url}: ${result.stderr.trim()}`, {
      stderr: redactCredentials(result.stderr.trim()),
    });
  }
}

async function isAncestor(cwd: TeamGitDirs, ancestor: string, descendant: string): Promise<boolean> {
  const result = await run(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new TeamSharingError('git_failed', `git merge-base failed: ${result.stderr.trim()}`);
}

interface PushPlan {
  wtRoot: TeamGitDirs;
  objectFormat: string;
  url: string;
  remoteTip: string | null;
  base: string | null;
  baseSource: RemoteDiff['baseSource'];
  fastForward: boolean;
  state: RemoteState;
}

async function planPush(target: RemoteTarget): Promise<PushPlan> {
  const root = await requireTeamGit(target.git);
  const commit = requireSha(target.commit, 'commit');
  const branch = await requireBranch(root, target.branch, 'team/');
  const info = await run(root, ['rev-parse', '--show-object-format']);
  const [objectFormat] = lines(info.stdout.toString('utf8'));
  if (info.code !== 0 || !objectFormat) {
    throw new TeamSharingError('not_a_team_worktree', 'The team\'s Git folder is not a Git repository.');
  }
  await requireCommit(root, commit);
  const current = await resolveRemoteUrl(root, target.remote, target.requireGitHub ?? true);
  if (target.url !== undefined && current !== target.url) {
    throw new TeamSharingError(
      'remote_changed',
      `The project's remote ${target.remote} now points at ${redactCredentials(current)}, not ${redactCredentials(target.url)} as when this was requested. Nothing was pushed; ask for a new approval.`,
    );
  }
  const url = target.url ?? current;
  await requireNoUrlRewrite(root, url);
  const state = await readRemoteState(root, url);

  const remoteTip = state.heads.get(branch) ?? null;
  if (remoteTip !== null) {
    if (!(await hasCommit(root, remoteTip))) {
      await fetchObjects(root, url, branch);
      if (!(await hasCommit(root, remoteTip))) {
        throw new TeamSharingError('branch_moved', `The remote branch ${vis(branch)} moved while it was being read. Try again.`);
      }
      state.localTips.push(remoteTip);
    }
    return {
      wtRoot: root, objectFormat, url, remoteTip, state,
      base: remoteTip, baseSource: 'remote_branch',
      fastForward: await isAncestor(root, remoteTip, commit),
    };
  }
  if (state.defaultHead !== null && state.localTips.includes(state.defaultHead)) {
    const mb = await run(root, ['merge-base', commit, state.defaultHead]);
    const base = lines(mb.stdout.toString('utf8'))[0];
    if (mb.code === 0 && base) {
      return { wtRoot: root, objectFormat, url, remoteTip, state, base, baseSource: 'remote_default_branch', fastForward: true };
    }
  }
  return { wtRoot: root, objectFormat, url, remoteTip, state, base: null, baseSource: 'none', fastForward: true };
}

// ---------------------------------------------------------------------------
// diffAgainstRemote

/** The hub's own diff of `commit` against what the remote already has, with line counts per file. */
export async function diffAgainstRemote(target: RemoteTarget): Promise<RemoteDiff> {
  const plan = await planPush(target);
  const from = plan.base ?? EMPTY_TREE[plan.objectFormat] ?? EMPTY_TREE.sha1!;
  const common = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];

  const numstat = await git(plan.wtRoot, ['diff', ...common, '--numstat', '-z', from, target.commit, '--']);
  const nameStatus = await git(plan.wtRoot, ['diff', ...common, '--name-status', '-z', from, target.commit, '--']);
  const statuses = new Map<string, FileChangeStatus>();
  const nsFields = nameStatus.split('\0');
  for (let i = 0; i + 1 < nsFields.length; i += 2) {
    statuses.set(nsFields[i + 1] ?? '', STATUS_NAMES[(nsFields[i] ?? '').charAt(0)] ?? 'modified');
  }
  const files: DiffFile[] = [];
  for (const record of numstat.split('\0')) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    const binary = match[1] === '-';
    const file = match[3] ?? '';
    files.push({
      path: file,
      status: statuses.get(file) ?? 'modified',
      additions: binary ? null : Number(match[1]),
      deletions: binary ? null : Number(match[2]),
      binary,
    });
  }

  const patchOut = await run(plan.wtRoot, ['diff', ...common, '--patch', '--full-index', from, target.commit, '--']);
  if (patchOut.code !== 0) throw new TeamSharingError('git_failed', `git diff failed: ${patchOut.stderr.trim()}`);
  const patchTruncated = patchOut.stdout.length > MAX_PATCH_BYTES;
  const patch = patchOut.stdout.subarray(0, MAX_PATCH_BYTES).toString('utf8');

  return {
    remoteUrl: redactCredentials(plan.url),
    branch: target.branch,
    commit: target.commit,
    base: plan.base,
    baseSource: plan.baseSource,
    fastForward: plan.fastForward,
    files,
    additions: files.reduce((n, f) => n + (f.additions ?? 0), 0),
    deletions: files.reduce((n, f) => n + (f.deletions ?? 0), 0),
    patch,
    patchTruncated,
  };
}

// ---------------------------------------------------------------------------
// pushTeamCommit

/** Checks every commit that a push would send for likely secrets. */
async function scanCommitsToPush(cwd: TeamGitDirs, commit: string, excludeTips: string[]): Promise<{ count: number; findings: SecretFinding[] }> {
  const input = [commit, '--not', ...excludeTips].map((r) => `${r}\n`).join('');
  const list = lines(await git(cwd, ['rev-list', '--stdin'], { input }));
  if (list.length > MAX_SCANNED_COMMITS) {
    throw new TeamSharingError(
      'too_many_commits',
      `The push would send ${list.length} commits that the remote does not have, more than the ${MAX_SCANNED_COMMITS} that can be checked.`,
    );
  }
  const findings: SecretFinding[] = [];
  for (const sha of list) {
    const parents = (lines(await git(cwd, ['rev-list', '--parents', '-n', '1', sha]))[0] ?? '').split(' ').slice(1);
    // Root commits are compared with nothing; merges with their first parent, which covers what they bring in.
    const args = parents[0]
      ? ['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-renames', parents[0], sha, '--']
      : ['diff-tree', '-r', '--root', '--raw', '-z', '--no-abbrev', '--no-renames', sha, '--'];
    const raw = await run(cwd, args);
    if (raw.code !== 0) throw new TeamSharingError('git_failed', `git diff-tree failed: ${raw.stderr.trim()}`);
    findings.push(...(await scanEntries(cwd, parseRaw(raw.stdout), sha)));
  }
  return { count: list.length, findings };
}

/**
 * Pushes exactly `commit` to `refs/heads/<branch>` on the given remote's URL.
 * Upstream, push URLs and push settings are ignored. Never forces, and fails
 * if the remote branch has moved in a way that would need a force-push.
 */
export async function pushTeamCommit(target: RemoteTarget): Promise<PushResult> {
  const plan = await planPush(target);
  const remoteUrl = redactCredentials(plan.url);
  const base = { remoteUrl, branch: target.branch, commit: target.commit };

  if (plan.remoteTip === target.commit) {
    return { ...base, pushed: false, created: false, scannedCommits: 0 };
  }
  if (!plan.fastForward) {
    throw new TeamSharingError(
      'would_need_force',
      `The remote branch ${target.branch} has commits that ${target.commit} does not include; pushing would need a force-push.`,
    );
  }

  const scan = await scanCommitsToPush(plan.wtRoot, target.commit, plan.state.localTips);
  if (scan.findings.length > 0) {
    throw new TeamSharingError(
      'secrets_found',
      `Nothing was pushed: ${scan.findings.length} file(s) in the commits to push may contain secrets: ${[
        ...new Set(scan.findings.map((f) => vis(f.file))),
      ].join(', ')}.`,
      { findings: scan.findings },
    );
  }

  // A last check by the caller, such as whether the AFK session that allowed this push still runs.
  target.beforePush?.();
  const result = await run(
    plan.wtRoot,
    [
      '-c', 'push.pushOption=',
      '-c', 'push.followTags=false',
      '-c', 'push.gpgSign=false',
      '-c', 'push.recurseSubmodules=no',
      'push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-signed', '--recurse-submodules=no', '--no-atomic',
      '--', plan.url, `${target.commit}:refs/heads/${target.branch}`,
    ],
    { timeoutMs: gitNetworkLimit.ms, remoteUrl: plan.url, remoteWhat: 'nothing was pushed', noWorkTree: true },
  );
  if (result.code !== 0) {
    const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
    if (/non-fast-forward|fetch first|\[rejected\]|stale info/i.test(output)) {
      throw new TeamSharingError(
        'would_need_force',
        `The remote branch ${target.branch} moved and the push would need a force-push; nothing was pushed.`,
      );
    }
    throw new TeamSharingError('push_failed', `The push failed: ${result.stderr.trim()}`, {
      stderr: redactCredentials(result.stderr.trim()),
    });
  }
  return { ...base, pushed: true, created: plan.remoteTip === null, scannedCommits: scan.count };
}

/**
 * Which of `commits` the worktree's HEAD contains, however they got there (a merge, a branch
 * started from them, a branch merged back). A commit missing from the repository is not
 * contained. Throws if the answer cannot be found, so the caller can hold.
 */
export async function headContains(t: TeamGitDirs, commits: string[]): Promise<string[]> {
  const root = await requireTeamGit(t);
  const found: string[] = [];
  for (const c of commits) {
    const sha = requireSha(c, 'commit');
    if (!(await hasCommit(root, sha))) continue;
    for (const tip of ['HEAD', ...(await mergeHeads(root.gitDir))])
      if (await isAncestor(root, sha, tip)) {
        found.push(sha);
        break;
      }
  }
  return found;
}

/** The commit two histories split at, or null. */
export async function mergeBaseOf(t: TeamGitDirs, a: string, b: string): Promise<string | null> {
  const root = await requireTeamGit(t);
  const r = await run(root, ['merge-base', requireSha(a, 'commit'), requireSha(b, 'commit')], { noWorkTree: true });
  return lines(r.stdout.toString('utf8'))[0] ?? null;
}

/** Whether `commit` is one of `tips` or in the history of one. Tips the repository lacks are skipped. */
export async function reachableFrom(t: TeamGitDirs, commit: string, tips: string[]): Promise<boolean> {
  const root = await requireTeamGit(t);
  const known = tips.filter((x) => SHA_PATTERN.test(x));
  if (!known.length) return false;
  const r = await run(root, ['rev-list', '-1', '--ignore-missing', requireSha(commit, 'commit'), '--not', ...known], { noWorkTree: true });
  if (r.code !== 0) throw new TeamSharingError('git_failed', `git rev-list failed: ${r.stderr.trim()}`);
  return r.stdout.toString('utf8').trim() === '';
}

/**
 * Whether a merge of `commit` that was started here left nothing: HEAD does not contain it, no
 * merge is in progress and no file is changed. False when that cannot be told.
 */
export async function mergeLeftNothing(target: TeamGitDirs, commit: string): Promise<boolean> {
  try {
    const t = await requireTeamGit(target);
    if ((await headContains(t, [commit])).length || (await mergeHeads(t.gitDir)).length) return false;
    await requireClean(t);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `commit` is on the remote branch: the branch points at it, or at a commit that
 * includes it. Used after a restart to settle a push that was running. Reads the stored URL.
 */
export async function remoteBranchHasCommit(target: RemoteTarget): Promise<boolean> {
  const root = await requireTeamGit(target.git);
  const commit = requireSha(target.commit, 'commit');
  const branch = await requireBranch(root, target.branch, 'team/');
  const url = target.url ?? (await resolveRemoteUrl(root, target.remote, target.requireGitHub ?? true));
  await requireNoUrlRewrite(root, url);
  const state = await readRemoteState(root, url);
  const tip = state.heads.get(branch) ?? null;
  if (tip === null) return false;
  if (tip === commit) return true;
  if (!(await hasCommit(root, tip))) await fetchObjects(root, url, branch);
  if (!(await hasCommit(root, tip))) return false;
  return isAncestor(root, commit, tip);
}

// ---------------------------------------------------------------------------
// Grok Bot commits: fetched beside the project, reviewed, then merged

const CATEGORY_ORDER: ReviewCategory[] = ['agent_config', 'script', 'package', 'ci', 'git_config'];

/** Files to review before running anything after a merge. */
export function reviewCategory(file: string, mode = ''): ReviewCategory | null {
  const f = file.replace(/\\/g, '/');
  const lower = f.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  // Files an agent's CLI loads by itself: settings, hooks, MCP servers and instructions.
  if (/(^|\/)\.(claude|codex|gemini)(\/|$)/.test(lower) || /^(\.mcp\.json|(claude|claude\.local|agents|agents\.override|gemini)\.md)$/.test(base)) {
    return 'agent_config';
  }
  if (/(^|\/)\.git(attributes|modules|ignore|config)$/.test(lower) || /(^|\/)\.lfsconfig$/.test(lower) || base === 'codeowners') {
    return 'git_config';
  }
  if (
    /^\.github\/(workflows|actions)\//.test(lower) ||
    /^\.github\/dependabot\.ya?ml$/.test(lower) ||
    /(^|\/)(\.gitlab-ci\.ya?ml|\.travis\.ya?ml|azure-pipelines\.ya?ml|jenkinsfile|bitbucket-pipelines\.yml|\.drone\.yml|appveyor\.yml)$/.test(lower) ||
    /^\.(circleci|buildkite)\//.test(lower)
  ) {
    return 'ci';
  }
  if (
    /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|\.npmrc|\.yarnrc(\.yml)?|\.nvmrc|requirements.*\.txt|pyproject\.toml|setup\.py|setup\.cfg|pipfile(\.lock)?|poetry\.lock|uv\.lock|gemfile(\.lock)?|go\.mod|go\.sum|cargo\.toml|cargo\.lock|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|composer\.(json|lock)|deno\.jsonc?|.*\.csproj|.*\.fsproj|nuget\.config|directory\.build\.(props|targets)|vcpkg\.json|conanfile\.(txt|py))$/.test(base)
  ) {
    return 'package';
  }
  if (
    mode === '100755' ||
    /\.(sh|bash|zsh|fish|ps1|psm1|psd1|bat|cmd|vbs|mk|nu)$/.test(base) ||
    /^(makefile|gnumakefile|dockerfile|containerfile|justfile|rakefile|taskfile\.ya?ml|docker-compose\.ya?ml|compose\.ya?ml)$/.test(base) ||
    /^(scripts?|bin|tools|\.husky|\.devcontainer|\.vscode)\//.test(lower) ||
    /(^|\/)(vite|vitest|webpack|rollup|jest|babel|eslint|postcss|tailwind|next|nuxt|svelte|astro)\.config\.[cm]?[jt]s$/.test(lower)
  ) {
    return 'script';
  }
  return null;
}

function sortForReview(files: MergedFile[]): MergedFile[] {
  const rank = (f: MergedFile) => (f.category === null ? CATEGORY_ORDER.length : CATEGORY_ORDER.indexOf(f.category));
  return [...files].sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function changedFiles(cwd: TeamGitDirs, from: string, to: string, options: RunOptions = {}): Promise<MergedFile[]> {
  const raw = await run(cwd, ['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-renames', from, to, '--'], options);
  if (raw.code !== 0) throw new TeamSharingError('git_failed', `git diff-tree failed: ${raw.stderr.trim()}`);
  return sortForReview(
    parseRaw(raw.stdout).map((e) => ({ path: e.path, status: e.status, category: reviewCategory(e.path, e.newMode) })),
  );
}

async function requireClean(t: TeamGitDirs): Promise<void> {
  const status = await git(t, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=no', '--ignore-submodules=all']);
  if (status !== '') {
    throw new TeamSharingError('uncommitted_changes', 'The team worktree has uncommitted changes; share or discard them before merging.');
  }
}

/**
 * Fetches a `grokbot/...` branch into the store, checks it still points at `commit`, and works out
 * from Git objects alone what merging it would change. Writes nothing in the worktree or the
 * project's repository. Null if the team branch already contains the commit.
 */
export async function fetchBotCommit(target: BotCommitTarget): Promise<FetchedBotCommit | null> {
  const commit = requireSha(target.commit, 'commit');
  const wt = await requireTeamWorktree(await requireTeamGit(target.git));
  const branch = await requireBranch(wt.t, target.branch, 'grokbot/');
  const url = await resolveRemoteUrl(wt.t, target.remote, target.requireGitHub ?? true);
  await requireNoUrlRewrite(wt.t, url);
  await requireClean(wt.t);
  await ownerIdentity(wt.t);

  const state = await readRemoteState(wt.t, url);
  const tip = state.heads.get(branch);
  if (tip === undefined) throw new TeamSharingError('branch_not_found', `The remote has no branch ${vis(branch)}.`);
  if (tip !== commit) {
    throw new TeamSharingError('branch_moved', `${vis(branch)} now points at ${tip}, not ${commit}; nothing was fetched.`, { actual: tip });
  }
  const from = wt.head;
  if ((await hasCommit(wt.t, commit)) && (await isAncestor(wt.t, commit, from))) return null;

  await fs.mkdir(target.store, { recursive: true });
  const read = withStore(target.store);
  const there = async () => (await run(wt.t, ['cat-file', '-e', `${commit}^{commit}`], read)).code === 0;
  if (!(await there())) await fetchObjects(wt.t, url, branch, target.store);
  if (!(await there())) {
    throw new TeamSharingError('branch_moved', `${vis(branch)} moved while fetching; ${commit} was not received.`);
  }

  // The merge, made only of objects in the store: a tree, or the files in conflict.
  const tried = await run(wt.t, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', from, commit], {
    noWorkTree: true,
    env: storeOnly(wt.t, target.store),
  });
  const [tree = '', ...names] = tried.stdout.toString('utf8').split('\0');
  if ((tried.code !== 0 && tried.code !== 1) || !SHA_PATTERN.test(tree)) {
    throw new TeamSharingError('merge_failed', `Git could not work out the merge: ${tried.stderr.trim()}`, { stderr: redactCredentials(tried.stderr.trim()) });
  }
  const conflicts = tried.code === 1 ? [...new Set(names.filter(Boolean))] : [];
  const to = tried.code === 1 ? commit : tree;
  const base = tried.code === 1 ? lines((await run(wt.t, ['merge-base', from, commit], read)).stdout.toString('utf8'))[0] ?? from : from;
  return { git: wt.t, store: target.store, from: base, to, conflicts, files: await changedFiles(wt.t, base, to, read) };
}

/** The files of a fetched commit again, those to review first at the top. */
export async function botCommitFiles(r: BotCommitRange): Promise<MergedFile[]> {
  await requireReadable(r);
  return changedFiles(r.git, r.from, r.to, withStore(r.store));
}

async function requireReadable(r: BotCommitRange): Promise<void> {
  for (const o of [r.from, r.to])
    if (!SHA_PATTERN.test(o) || (await run(r.git, ['cat-file', '-e', o], withStore(r.store)).catch(() => null))?.code !== 0)
      throw new TeamSharingError('diff_unavailable', 'Git can no longer show this commit. Call merge_bot_branch again to fetch it anew.');
}

export interface ReviewText {
  text: string;
  /** The file has binary content. */
  binary: boolean;
  /** The diff is longer than the limit; `text` is only its start. */
  truncated: boolean;
}

/** Most of one file's diff that is ever shown, and far less for a file with binary content. */
const MAX_REVIEW_BYTES = MAX_PATCH_BYTES;
const MAX_REVIEW_BINARY_BYTES = 64 * 1024;

/**
 * The diff of one file of a fetched commit, as text to read, made from Git objects: no file is
 * written, and no filter, text converter or diff program runs. Nothing the bot wrote hides code: a
 * .gitattributes cannot make a file binary (`--text`), and invisible or direction-changing
 * characters are written out as [U+202E].
 */
export async function botCommitDiff(r: BotCommitRange, file: string): Promise<ReviewText> {
  await requireReadable(r);
  const result = await run(
    r.git,
    [
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-relative',
      '--submodule=short', '--ignore-submodules=none', '--text', '--full-index', '--patch', '--unified=3', r.from, r.to, '--', file,
    ],
    { ...withStore(r.store), maxBytes: MAX_REVIEW_BYTES + 1 },
  );
  if (result.code !== 0) throw new TeamSharingError('git_failed', `git diff failed: ${result.stderr.trim()}`);
  const binary = result.stdout.includes(0);
  const limit = binary ? MAX_REVIEW_BINARY_BYTES : MAX_REVIEW_BYTES;
  const text = result.stdout
    .subarray(0, limit)
    .toString('utf8')
    .split('\n')
    .map((l) => l.replace(/\r$/, '').split('\t').map(vis).join('\t'))
    .join('\n');
  return { text, binary, truncated: result.stdout.length > limit };
}

/**
 * Copies a store's objects into the project's repository. Objects are named by their content, so a
 * copy cannot change one that is there; an index file goes in after its pack.
 */
async function importObjects(store: string, commonDir: string): Promise<void> {
  const files: string[] = [];
  for (const dir of await fs.readdir(store, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^(?:[0-9a-f]{2}|pack)$/.test(dir.name)) continue;
    const wanted = dir.name === 'pack' ? /^pack-[0-9a-f]+\.(?:pack|rev|idx)$/ : /^[0-9a-f]{38,62}$/;
    for (const f of await fs.readdir(path.join(store, dir.name))) if (wanted.test(f)) files.push(path.join(dir.name, f));
  }
  files.sort((a, b) => Number(a.endsWith('.idx')) - Number(b.endsWith('.idx')));
  for (const f of files) {
    const dest = path.join(commonDir, 'objects', f);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (await fs.stat(dest).then(() => true, () => false)) continue;
    const part = path.join(path.dirname(dest), `tmp_obj_hub_${process.pid}_${path.basename(f)}`);
    await fs.rm(part, { force: true });
    await fs.copyFile(path.join(store, f), part, constants.COPYFILE_EXCL);
    await fs.rename(part, dest);
  }
}

/**
 * Merges the exact commit a local agent reviewed into the team branch, from the store; the remote
 * is not asked again. On a conflict the merge is undone and `merge_conflict` is thrown. The merged
 * code is not run.
 */
export async function mergeReviewedCommit(target: ReviewedMergeTarget): Promise<MergeResult> {
  const commit = requireSha(target.commit, 'commit');
  const wt = await requireTeamWorktree(await requireTeamGit(target.git));
  const branch = await requireBranch(wt.t, target.branch, 'grokbot/');
  const before = wt.head;
  if ((await hasCommit(wt.t, commit)) && (await isAncestor(wt.t, commit, before))) {
    return { merged: false, fastForward: false, before, after: before };
  }
  await requireClean(wt.t);
  const identity = await ownerIdentity(wt.t);
  const read = withStore(target.store);
  if ((await run(wt.t, ['cat-file', '-e', `${commit}^{commit}`], read)).code !== 0) {
    throw new TeamSharingError('diff_unavailable', `Commit ${commit} is no longer in the hub's store. Call merge_bot_branch again to fetch it anew.`);
  }
  const fastForward = (await run(wt.t, ['merge-base', '--is-ancestor', before, commit], read)).code === 0;

  if (target.beforeMerge) {
    await target.beforeMerge();
    // A turn that just ended may have changed files or committed since the checks above.
    await requireClean(wt.t);
    if ((await requireTeamWorktree(await requireTeamGit(target.git))).head !== before)
      throw new TeamSharingError('merge_failed', 'The team branch moved while the merge was prepared; nothing was merged. Try again.');
  }

  await importObjects(target.store, wt.t.commonDir);
  const message = `Merge ${branch} (${commit})`;
  const result = await run(
    wt.t,
    [
      '-c', 'rerere.enabled=false',
      '-c', 'merge.autoStash=false',
      '-c', 'merge.verifySignatures=false',
      'merge', '--ff', '--no-edit', '--no-verify', '--no-gpg-sign', '--no-squash', '--no-autostash',
      '--no-overwrite-ignore', '--no-rerere-autoupdate', '--no-stat', '--quiet', '-m', message, commit,
    ],
    { env: identityEnv(identity) },
  );

  if (result.code !== 0) {
    const conflicts = lines(
      (await run(wt.t, ['diff', '--name-only', '--diff-filter=U', '--no-color'])).stdout.toString('utf8'),
    );
    const inMerge = (await run(wt.t, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;
    if (inMerge) await git(wt.t, ['merge', '--abort']);
    const headNow = lines(await git(wt.t, ['rev-parse', 'HEAD']))[0];
    const clean = (await git(wt.t, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=no', '--ignore-submodules=all'])) === '';
    if (headNow !== before || !clean) {
      throw new TeamSharingError(
        'merge_failed',
        `The merge failed and could not be fully undone; the worktree needs attention: ${result.stderr.trim()}`,
        { stderr: redactCredentials(result.stderr.trim()) },
      );
    }
    if (conflicts.length > 0 || /conflict/i.test(`${result.stdout.toString('utf8')}${result.stderr}`)) {
      throw new TeamSharingError('merge_conflict', `Merging ${vis(branch)} conflicts with the team branch; the merge was undone.`, {
        conflicts,
      });
    }
    throw new TeamSharingError('merge_failed', `The merge failed and was undone: ${result.stderr.trim()}`, {
      stderr: redactCredentials(result.stderr.trim()),
    });
  }

  const after = lines(await git(wt.t, ['rev-parse', 'HEAD']))[0] ?? '';
  return { merged: true, fastForward, before, after };
}
