/**
 * Git worktrees for Teams (phase 2, see docs/PROTOCOL.md).
 *
 * Each team with `edit` access works in its own worktree on the branch
 * `team/<name>-<short id>`. This module creates, inspects and removes those
 * worktrees. It never merges, pushes, commits, force-removes, deletes
 * branches, or changes the owner's checkout or Git config.
 *
 * Git always runs through `execFile` with an argument array (no shell), every
 * user-derived value is validated or placed after `--`, and repository hooks
 * are disabled for every command this module runs.
 *
 * Files inside a worktree never decide which repository the hub uses. When a
 * team is made, the project's common Git folder and the worktree's own Git
 * folder are recorded (`TeamGitDirs`), and every later command for that team
 * names them explicitly with `--git-dir`, `--work-tree` and `GIT_COMMON_DIR`.
 * Before each use the worktree's `.git` file must still point at the recorded
 * folder (`worktree_redirected` otherwise), and settings in the repository's
 * own config that would make Git run a program or send data elsewhere are
 * refused (`unsafe_git_config`), since agents can write that config.
 */
import { showInvisible as vis } from '../names.js';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs, rmdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Public types

export type TeamWorktreeErrorCode =
  | 'not_a_directory'
  | 'not_a_repository'
  | 'no_commits'
  | 'invalid_name'
  | 'already_exists'
  | 'not_a_team_worktree'
  | 'uncommitted_changes'
  | 'worktree_locked'
  | 'files_locked'
  | 'remove_failed'
  | 'worktree_redirected'
  | 'unsafe_git_config'
  | 'git_unavailable'
  | 'git_failed';

export class TeamWorktreeError extends Error {
  readonly code: TeamWorktreeErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: TeamWorktreeErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'TeamWorktreeError';
    this.code = code;
    this.details = details;
  }
}

export function isTeamWorktreeError(value: unknown): value is TeamWorktreeError {
  return value instanceof TeamWorktreeError;
}

export type ProjectInspection =
  | { isRepo: false }
  | {
      isRepo: true;
      /** False for a repository with no commits yet. */
      hasCommits: boolean;
      /** Top-level folder of the working tree. */
      root: string;
      /** Path of `projectPath` relative to `root`, with `/` separators; `''` at the root. */
      subdir: string;
      /** Current branch, or `null` if HEAD is detached. */
      branch: string | null;
      /** Current commit, or `null` if there are no commits. */
      commit: string | null;
      /** True if there are staged, unstaged or untracked changes anywhere in the repository. */
      uncommittedChanges: boolean;
    };

/**
 * The Git folders a team's commands use, recorded when the team is made. All three are real
 * (symlink-free) absolute paths.
 */
export interface TeamGitDirs {
  /** Root of the team worktree. */
  root: string;
  /** The worktree's own Git folder, `<commonDir>/worktrees/<name>`. */
  gitDir: string;
  /** The project's common Git folder, normally `<project>/.git`. */
  commonDir: string;
}

export interface CreateTeamWorktreeOptions {
  projectPath: string;
  teamName: string;
  shortId: string;
  /** Folder that holds team worktrees. Created if missing. Should be outside the repository. */
  worktreesDir: string;
  /** Start from this full commit hash (which must exist in the repository) instead of the project's current commit. */
  baseCommit?: string;
}

export interface TeamWorktree {
  /** Folder to work in: the worktree root, or the same subfolder as `projectPath`. */
  path: string;
  /** Root of the new worktree. */
  root: string;
  branch: string;
  baseCommit: string;
  /** True if the parent checkout had uncommitted or untracked changes, which are not in the worktree. */
  uncommittedInParent: boolean;
  /** The folders to record and to run every later Git command for this team against. */
  git: TeamGitDirs;
}

export interface TeamWorktreeCommit {
  hash: string;
  subject: string;
}

export interface TeamWorktreeStatus {
  root: string;
  branch: string | null;
  head: string;
  baseCommit: string | null;
  /** Tracked files with staged or unstaged changes (paths relative to `root`, `/` separators). */
  uncommitted: string[];
  /** Untracked, not ignored files. Directories that are wholly untracked end in `/`. */
  untracked: string[];
  /** Ignored files and folders (such as `node_modules/` or `.env`). They are deleted with the worktree. */
  ignored: string[];
  /** Number of commits on HEAD since `baseCommit`, or `null` if the base is unknown. */
  commitsSinceBase: number | null;
  /** Up to `MAX_LISTED_COMMITS` of those commits, newest first. */
  commits: TeamWorktreeCommit[];
  /** True if there are no uncommitted or untracked changes, so the worktree can be removed. */
  clean: boolean;
}

export interface TeamWorktreeStatusOptions {
  /** Base commit returned by `createTeamWorktree`. Found from the branch's reflog if omitted. */
  baseCommit?: string;
}

export interface RemoveTeamWorktreeOptions {
  /** The folders recorded when the team was made. */
  git: TeamGitDirs;
  worktreesDir: string;
}

export interface RemovedTeamWorktree {
  root: string;
  /** The branch, which is kept. */
  branch: string | null;
  /** Ignored files and folders that were deleted with the worktree. */
  deletedIgnored: string[];
}

export const BRANCH_PREFIX = 'team/';
export const MAX_LISTED_COMMITS = 50;
const MAX_SLUG_LENGTH = 40;
const SHORT_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/;
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// ---------------------------------------------------------------------------
// Running Git

const isWindows = process.platform === 'win32';

/** Environment variables that would redirect Git away from the folder we pass as `cwd`. */
const STRIPPED_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_INTERNAL_SUPER_PREFIX',
];

/** Which repository a command runs against: a team's recorded folders, or a main repository's Git folder. */
export interface GitTarget {
  gitDir: string;
  commonDir: string;
  /** The work tree, or undefined for commands that need none (such as `worktree list`). */
  root?: string;
}

/**
 * Settings that keep every Git process the hub starts from waiting on a person: no terminal
 * prompt, no askpass program (Git's, SSH's or Git Credential Manager's window), and SSH in batch
 * mode unless the owner set their own SSH command. Credential helpers stay on, so a stored
 * sign-in (such as Git Credential Manager's or `gh auth setup-git`) still works silently; a
 * missing sign-in fails at once instead of opening a window.
 */
export function nonInteractiveGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = '';
  env.SSH_ASKPASS = '';
  env.SSH_ASKPASS_REQUIRE = 'never';
  env.GCM_INTERACTIVE = 'never';
  env.GCM_GUI_PROMPT = 'false';
  // Git takes GIT_SSH_COMMAND first, then GIT_SSH, then core.sshCommand. The owner's own command
  // (and so their key or program) is kept, with batch mode added to it.
  if (env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = withBatchMode(env.GIT_SSH_COMMAND);
  else if (!env.GIT_SSH) env.GIT_SSH_COMMAND = withBatchMode(ownerSshCommand(env) ?? 'ssh');
  return env;
}

/** An SSH command with batch mode added: `-o BatchMode=yes` for OpenSSH, `-batch` for PuTTY's plink. */
export function withBatchMode(command: string): string {
  const first = (/^\s*("[^"]*"|'[^']*'|\S+)/.exec(command)?.[1] ?? '').replace(/^["']|["']$/g, '');
  const name = path.basename(first.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (/batchmode/i.test(command) || /(^|\s)-batch(\s|$)/.test(command)) return command;
  if (name === 'ssh') return `${command} -o BatchMode=yes`;
  if (name === 'plink' || name === 'tortoiseplink') return `${command} -batch`;
  return command; // another program of the owner's: kept as it is
}

let sshCache: { key: string; at: number; value: string | null } | null = null;

/**
 * The owner's core.sshCommand from their global or system Git config. Repository-level values
 * are never read here (the hub refuses them), and relative programs are refused by
 * findUnsafeGitConfig before a team's Git runs.
 */
function ownerSshCommand(env: NodeJS.ProcessEnv): string | null {
  // A change to the owner's global config file is seen at once; the system file within 2 seconds.
  const globalFile = env.GIT_CONFIG_GLOBAL || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.gitconfig');
  let stamp = '';
  try {
    const st = statSync(globalFile);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    // No global config file.
  }
  const key = [globalFile, stamp, env.GIT_CONFIG_SYSTEM, env.GIT_CONFIG_NOSYSTEM].join('\0');
  if (sshCache && sshCache.key === key && Date.now() - sshCache.at < 2_000) return sshCache.value;
  let value: string | null = null;
  for (const scope of ['--global', '--system']) {
    try {
      const out = execFileSync('git', ['config', scope, '--get', 'core.sshCommand'], {
        cwd: os.tmpdir(),
        env: { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_TERMINAL_PROMPT: '0' },
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }).trim();
      if (out) {
        value = out;
        break;
      }
    } catch {
      // Not set at this level, or Git could not be run.
    }
  }
  sshCache = { key, at: Date.now(), value };
  return value;
}

/** `-c` settings with the same purpose: an askpass program set in any Git config is not used. */
export const NON_INTERACTIVE_GIT_ARGS = ['-c', 'core.askPass='];

/** Plain words for a remote that needs a sign-in Git does not have. */
export function notSignedInMessage(url: string, what: string): string {
  let host = 'that host';
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/.exec(url);
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) host = new URL(url).host || host;
    else if (scp) host = scp[1]!;
  } catch {
    // keep the general words
  }
  return (
    `Git is not signed in to ${host}, so ${what}. Sign in once in a terminal, for example with ` +
    '`gh auth login` and then `gh auth setup-git` for GitHub (or add your SSH key for an SSH address), then try again. ' +
    'The hub never opens a sign-in window itself.'
  );
}

/** Whether Git's error output means the remote wanted a sign-in that Git could not give. */
export function looksLikeMissingSignIn(stderr: string): boolean {
  return /could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Invalid username or password|HTTP Basic: Access denied|returned error: 40[13]|Permission denied \((?:publickey|password|keyboard-interactive)|Host key verification failed|unable to get password|No anonymous write access|fatal: authentication/i.test(stderr);
}

let noHooksDir: Promise<string> | undefined;

/** An empty folder used as `core.hooksPath` so no repository hook can run. */
function getNoHooksDir(): Promise<string> {
  noHooksDir ??= fs.mkdtemp(path.join(os.tmpdir(), 'team-worktrees-no-hooks-')).then((dir) => {
    process.once('exit', () => {
      try {
        rmdirSync(dir);
      } catch {
        // Best effort; the folder is empty.
      }
    });
    return dir;
  });
  return noHooksDir;
}

let neutralDir: Promise<string> | undefined;

/**
 * An empty folder of the hub's own, outside every worktree and project, used as the working
 * folder for Git commands that name their repository with `--git-dir`. A relative program or a
 * file Git looks up from its working folder can then never be one an agent wrote.
 */
export function hubGitCwd(): Promise<string> {
  neutralDir ??= fs.mkdtemp(path.join(os.tmpdir(), 'hub-git-cwd-')).then((dir) => {
    process.once('exit', () => {
      try {
        rmdirSync(dir);
      } catch {
        // Best effort; the folder is empty.
      }
    });
    return dir;
  });
  return neutralDir;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * The arguments and environment every Git command in the Teams modules uses:
 * hooks disabled, no prompts, no variables that redirect Git elsewhere, and
 * English messages. For use by other modules in `server/src/teams/` only.
 */
export async function gitInvocation(
  args: string[],
  extraEnv: Record<string, string> = {},
  target?: GitTarget,
): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const hooks = await getNoHooksDir();
  const env: NodeJS.ProcessEnv = nonInteractiveGitEnv(process.env);
  for (const name of Object.keys(env)) {
    if (STRIPPED_GIT_ENV.includes(name.toUpperCase())) delete env[name];
  }
  // Read-only commands must not take the index lock or rewrite the index.
  env.GIT_OPTIONAL_LOCKS = '0';
  // English messages, so failures can be recognised.
  env.LC_ALL = 'C';
  env.LANGUAGE = 'C';
  // The recorded common folder, so the `commondir` file is not consulted either.
  if (target) env.GIT_COMMON_DIR = target.commonDir;
  Object.assign(env, extraEnv);

  return {
    args: [
      '-c', `core.hooksPath=${hooks}`,
      ...NON_INTERACTIVE_GIT_ARGS,
      '-c', 'core.fsmonitor=false',
      '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=false',
      // Never descend into submodules, whose config the worktree controls, and never run `ext::` URLs.
      '-c', 'submodule.recurse=false',
      '-c', 'protocol.ext.allow=never',
      ...(target ? ['--git-dir', target.gitDir, ...(target.root ? ['--work-tree', target.root] : [])] : []),
      ...args,
    ],
    env,
  };
}

const LOCAL_GIT_TIMEOUT_MS = 120_000;

async function runGit(cwd: string, args: string[], target?: GitTarget): Promise<GitResult> {
  const { args: fullArgs, env } = await gitInvocation(args, {}, target);
  // With the repository named explicitly, Git starts outside it; commands that need the files
  // move into the work tree themselves.
  if (target) cwd = await hubGitCwd();

  return new Promise((resolve, reject) => {
    execFile(
      'git',
      fullArgs,
      // Commands here are local; the limit only stops one that hangs.
      { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', timeout: LOCAL_GIT_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          if ((error as { killed?: boolean }).killed) {
            reject(new TeamWorktreeError('git_failed', `git ${args[0] ?? ''} took longer than ${LOCAL_GIT_TIMEOUT_MS / 1000} seconds and was stopped.`, { args }));
            return;
          }
          const errno = (error as NodeJS.ErrnoException).code;
          if (typeof errno === 'string') {
            if (errno === 'ENOENT') {
              // Either git is missing or cwd does not exist; cwd is checked before every call.
              reject(new TeamWorktreeError('git_unavailable', 'Git was not found on PATH.'));
              return;
            }
            reject(new TeamWorktreeError('git_failed', `Could not run git: ${error.message}`, { args }));
            return;
          }
          const code = typeof error.code === 'number' ? error.code : 1;
          resolve({ code, stdout, stderr });
          return;
        }
        resolve({ code: 0, stdout, stderr });
      },
    );
  });
}

/** Runs Git and throws `git_failed` on a non-zero exit. */
async function git(cwd: string, args: string[], target?: GitTarget): Promise<string> {
  const result = await runGit(cwd, args, target);
  if (result.code !== 0) {
    throw new TeamWorktreeError('git_failed', `git ${args[0] ?? ''} failed: ${result.stderr.trim()}`, {
      args,
      stderr: result.stderr.trim(),
      exitCode: result.code,
    });
  }
  return result.stdout;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? '';
}

// ---------------------------------------------------------------------------
// Paths

/** Absolute path in the platform's form (Git prints `C:/x` on Windows). */
function toNative(p: string): string {
  return path.resolve(p);
}

/** Key for comparing paths: case-insensitive on Windows and macOS defaults. */
function pathKey(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  const withRoot = resolved.length === 0 ? path.sep : resolved;
  return isWindows || process.platform === 'darwin' ? withRoot.toLowerCase() : withRoot;
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** True if `child` is strictly inside `parent`. */
function isStrictlyInside(child: string, parent: string): boolean {
  const c = pathKey(child);
  const p = pathKey(parent);
  if (c === p) return false;
  const rel = path.relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isInsideOrSame(child: string, parent: string): boolean {
  return samePath(child, parent) || isStrictlyInside(child, parent);
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

async function requireDirectory(p: string, label: string): Promise<string> {
  const absolute = path.resolve(p);
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    throw new TeamWorktreeError('not_a_directory', `${label} does not exist: ${absolute}`, { path: absolute });
  }
  if (!stat.isDirectory()) {
    throw new TeamWorktreeError('not_a_directory', `${label} is not a folder: ${absolute}`, { path: absolute });
  }
  return absolute;
}

// ---------------------------------------------------------------------------
// Names

/** Turns a team name into a branch-safe slug: lowercase ASCII letters, digits and single hyphens. */
export function slugifyTeamName(teamName: string): string {
  const slug = teamName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
  return slug === '' ? 'team' : slug;
}

/** The branch a team works on: `team/<name>-<short id>`. */
export function teamBranchName(teamName: string, shortId: string): string {
  if (typeof shortId !== 'string' || !SHORT_ID_PATTERN.test(shortId)) {
    throw new TeamWorktreeError('invalid_name', 'shortId must be 1 to 32 ASCII letters or digits.', { shortId });
  }
  if (typeof teamName !== 'string') {
    throw new TeamWorktreeError('invalid_name', 'teamName must be a string.');
  }
  return `${BRANCH_PREFIX}${slugifyTeamName(teamName)}-${shortId.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Per-repository lock and retries

const repoQueues = new Map<string, Promise<unknown>>();

/** Serialises worktree changes per repository inside this process. */
async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = repoQueues.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  repoQueues.set(key, settled);
  try {
    return await run;
  } finally {
    if (repoQueues.get(key) === settled) repoQueues.delete(key);
  }
}

function isLockContention(stderr: string): boolean {
  return /\.lock'?:? File exists|Unable to create '.*\.lock'|cannot lock ref|could not lock|Another git process/i.test(stderr);
}

/** Retries a Git command that lost a race for a lock file held by another process. */
async function runGitRetryingLocks(cwd: string, args: string[], target?: GitTarget): Promise<GitResult> {
  let delay = 50;
  for (let attempt = 0; ; attempt++) {
    const result = await runGit(cwd, args, target);
    if (result.code === 0 || attempt >= 6 || !isLockContention(result.stderr)) return result;
    await new Promise((r) => setTimeout(r, delay + Math.floor(Math.random() * delay)));
    delay *= 2;
  }
}

// ---------------------------------------------------------------------------
// Repository helpers

interface RepoInfo {
  root: string;
  subdir: string;
  commonDir: string;
}

async function getRepoInfo(dir: string): Promise<RepoInfo | null> {
  const inside = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || firstLine(inside.stdout).trim() !== 'true') return null;
  const out = await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--show-prefix']);
  const lines = out.split(/\r?\n/);
  const root = lines[0];
  const commonDir = lines[1];
  if (!root || !commonDir) return null;
  const prefix = (lines[2] ?? '').replace(/\/+$/, '');
  return { root: toNative(root), commonDir: toNative(commonDir), subdir: prefix };
}

async function headCommit(dir: string, target?: GitTarget): Promise<string | null> {
  const result = await runGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], target);
  if (result.code !== 0) return null;
  const sha = firstLine(result.stdout).trim();
  return SHA_PATTERN.test(sha) ? sha : null;
}

async function currentBranch(dir: string, target?: GitTarget): Promise<string | null> {
  const result = await runGit(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], target);
  return result.code === 0 ? firstLine(result.stdout).trim() || null : null;
}

interface StatusEntries {
  uncommitted: string[];
  untracked: string[];
  ignored: string[];
}

async function readStatus(dir: string, includeIgnored: boolean, target?: GitTarget): Promise<StatusEntries> {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--no-renames'];
  args.push(includeIgnored ? '--ignored=traditional' : '--ignored=no');
  // A team's submodules are never entered: their config is inside the worktree.
  if (target) args.push('--ignore-submodules=all');
  const out = await git(dir, args, target);
  const entries: StatusEntries = { uncommitted: [], untracked: [], ignored: [] };
  for (const record of out.split('\0')) {
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    const file = record.slice(3);
    if (xy === '??') entries.untracked.push(file);
    else if (xy === '!!') entries.ignored.push(file);
    else entries.uncommitted.push(file);
  }
  return entries;
}

interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
  bare: boolean;
}

async function listWorktrees(dir: string, target?: GitTarget): Promise<WorktreeEntry[]> {
  const out = await git(dir, ['worktree', 'list', '--porcelain', '-z'], target);
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const field of out.split('\0')) {
    if (field === '') {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const space = field.indexOf(' ');
    const key = space === -1 ? field : field.slice(0, space);
    const value = space === -1 ? '' : field.slice(space + 1);
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: toNative(value), head: null, branch: null, locked: false, prunable: false, bare: false };
    } else if (current) {
      if (key === 'HEAD') current.head = value;
      else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'locked') current.locked = true;
      else if (key === 'prunable') current.prunable = true;
      else if (key === 'bare') current.bare = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

// ---------------------------------------------------------------------------
// Recorded folders and unsafe settings

/**
 * Settings that make Git run a program, ask a program for credentials, or send data somewhere
 * other than the remote. Matched against keys as `git config --get-regexp` prints them (section
 * and name in lowercase). They are refused when they come from the repository's own config
 * (`local` or `worktree` scope, including files those include), which agents can write; the
 * owner's global and system settings, such as a credential helper for GitHub, still apply.
 * `core.hooksPath` and `core.fsmonitor` are not listed because every command overrides them.
 */
const UNSAFE_CONFIG_KEYS =
  '^(' +
  [
    'credential\\..*helper',
    'core\\.(sshcommand|gitproxy|askpass|alternaterefscommand|editor|pager)',
    'sequence\\.editor',
    'filter\\..*\\.(clean|smudge|process)',
    'diff\\.external',
    'diff\\..*\\.(command|textconv)',
    'merge\\..*\\.driver',
    'gpg\\..*program',
    'protocol\\..*allow',
    'remote\\..*\\.(proxy|uploadpack|receivepack|vcs)',
    'http\\..*(proxy|sslverify|sslcainfo|sslcapath|sslcert|sslkey|curloptresolve|extraheader|cookiefile|proxysslcert|proxysslkey|proxysslcainfo)',
    'submodule\\..*\\.update',
  ].join('|') +
  ')$';

export interface UnsafeSetting {
  scope: string;
  key: string;
  /** Why: set in the repository's own config, or a program given as a relative path (any level). */
  reason: 'repository_config' | 'relative_program';
}

/**
 * Settings that name a program Git runs: filter, diff and merge programs (run on file contents
 * during status, add, checkout, diff and merge), the SSH command, the askpass program and
 * credential helpers. A relative program in any of them, at any level, is refused.
 */
const PROGRAM_KEYS =
  '^(filter\\..*\\.(clean|smudge|process)|diff\\.external|diff\\..*\\.(command|textconv)|merge\\..*\\.driver|core\\.(sshcommand|askpass)|credential\\.(.*\\.)?helper)$';

/** Programs that run a script named after them, resolving a relative script from the working folder. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'busybox', 'cmd', 'pwsh', 'powershell']);
const INTERPRETERS = new Set([
  'node', 'nodejs', 'deno', 'bun', 'tsx', 'ts-node', 'python', 'python2', 'python3', 'py', 'pythonw', 'pypy', 'pypy3',
  'perl', 'ruby', 'php', 'lua', 'luajit', 'tclsh', 'wish', 'rscript', 'java', 'groovy', 'osascript', 'wscript', 'cscript',
]);
/** Tools that read their instructions from the working folder (a Makefile, package.json). */
const FOLDER_RUNNERS = new Set(['make', 'gmake', 'npm', 'npx', 'yarn', 'pnpm', 'bunx', 'uv', 'uvx', 'pipx', 'poetry', 'cargo', 'go', 'mvn', 'gradle']);
/** Options of a shell whose next word is a command line, checked in turn. */
const SHELL_COMMAND_OPTIONS = new Set(['-c', '/c', '/k', '-command', '-encodedcommand', '-ec', '-file', '-f']);

function programName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? word).toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
}

/** A path Git's shell resolves without the working folder: absolute, or under the home folder. */
function isAnchoredPath(word: string): boolean {
  return (
    word.startsWith('/') ||
    word.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(word) ||
    /^(~|\$HOME|\$\{HOME\})[\\/]/.test(word)
  );
}

/** Git's own placeholders, such as `%f`, `%O`, `%A`, `%B`, `%L` and `%P`. */
function isGitPlaceholder(word: string): boolean {
  return /^%[A-Za-z]$/.test(word);
}

/**
 * True if a program setting could run something Git would find in its working folder, where an
 * agent can write: any word that is a path with a separator but not absolute or under the home
 * folder (`./x.sh`, `tools/x`, `%USERPROFILE%\x`, which Git's `sh` does not expand), or the
 * script after a shell or interpreter (`sh x.sh`, `node clean.js`, `python -m tool`). Bare
 * program names found on PATH (`git-lfs`, `ssh`), absolute and `~/`/`$HOME/` paths and Git
 * placeholders are fine. Credential helpers are checked only when they start with `!`.
 */
export function namesRelativePath(command: string, key = ''): boolean {
  let text = command.trim();
  if (/^credential\./i.test(key)) {
    // Without `!`, Git runs `git credential-<value>` or an absolute path; never from the working folder.
    if (!text.startsWith('!')) return false;
    text = text.slice(1);
  }
  const words = (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));
  return wordsNameRelative(words, key.toLowerCase() === 'core.askpass');
}

function wordsNameRelative(words: string[], wholeIsPath = false): boolean {
  if (wholeIsPath && words.length) return !isAnchoredPath(words.join(' ')) && /[\\/]/.test(words.join(' '));
  for (const word of words) {
    if (word === '' || isGitPlaceholder(word) || /^-/.test(word)) continue;
    if (word === '.' || word === '..') return true;
    if (/[\\/]/.test(word) && !isAnchoredPath(word)) return true;
  }
  // The program and, after a shell or interpreter, the script or command it runs.
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++; // VAR=value prefixes
  const first = words[i];
  if (first === undefined) return false;
  const name = programName(first);
  if (name === 'env' || name === 'exec' || name === 'command' || name === 'nice' || name === 'nohup') {
    let j = i + 1;
    while (j < words.length && (/^-/.test(words[j]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j]!))) j++;
    return wordsNameRelative(words.slice(j));
  }
  if (FOLDER_RUNNERS.has(name)) return true;
  if (SHELLS.has(name)) {
    for (let j = i + 1; j < words.length; j++) {
      const w = words[j]!;
      if (SHELL_COMMAND_OPTIONS.has(w.toLowerCase())) {
        const next = words[j + 1];
        if (next === undefined) return false;
        // `-File x.ps1` names a script; `-c "..."` a command line to check in turn.
        if (/^-?f(ile)?$/i.test(w)) return !isAnchoredPath(next);
        const inner = (next.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((x) => x.replace(/^["']|["']$/g, ''));
        return wordsNameRelative(inner);
      }
      if (/^[-/]/.test(w) && !isAnchoredPath(w)) continue;
      return !isAnchoredPath(w); // the script
    }
    return false;
  }
  if (INTERPRETERS.has(name)) {
    for (let j = i + 1; j < words.length; j++) {
      const w = words[j]!;
      // Inline code, modules and preloads can load files from the working folder.
      if (/^(-[ecmrpIx]|--(eval|print|require|import|loader|experimental-loader|module|file|prefix|cwd|dir)(=.*)?)$/.test(w)) return true;
      if (/^-/.test(w)) continue;
      if (isGitPlaceholder(w)) return false;
      return !isAnchoredPath(w); // the script
    }
    return false;
  }
  return false;
}

/**
 * Settings that would let a hub Git command run a program or send data elsewhere: any listed
 * setting from the repository's own config (including the worktree's config and included files),
 * and, from any level, a filter, diff or merge program given as a relative path.
 */
export async function findUnsafeGitConfig(cwd: string, target?: GitTarget): Promise<UnsafeSetting[]> {
  const read = async (pattern: string): Promise<string[]> => {
    const result = await runGit(cwd, ['config', '--show-scope', '--get-regexp', pattern], target);
    if (result.code !== 0 && result.code !== 1) {
      throw new TeamWorktreeError('git_failed', `git config failed: ${result.stderr.trim()}`);
    }
    return result.stdout.split(/\r?\n/);
  };
  const found: UnsafeSetting[] = [];
  for (const line of await read(UNSAFE_CONFIG_KEYS)) {
    const m = /^(\S+)\s+(\S+)/.exec(line);
    if (!m) continue;
    const [, scope, key] = m;
    if (scope === 'local' || scope === 'worktree') found.push({ scope: scope!, key: key!, reason: 'repository_config' });
  }
  for (const line of await read(PROGRAM_KEYS)) {
    const m = /^(\S+)\s+(\S+)(?: (.*))?$/.exec(line);
    if (!m) continue;
    const [, scope, key, value] = m;
    if (scope === 'command') continue;
    if (namesRelativePath(value ?? '', key) && !found.some((f) => f.key === key)) found.push({ scope: scope!, key: key!, reason: 'relative_program' });
  }
  return found;
}

export function unsafeConfigMessage(found: UnsafeSetting[]): string {
  const parts: string[] = [];
  const own = [...new Set(found.filter((f) => f.reason === 'repository_config').map((f) => f.key))];
  if (own.length) {
    parts.push(
      `The project's own Git config sets ${own.join(', ')}, which could make the hub's Git commands run a program or send data elsewhere. Remove ${own.length === 1 ? 'it' : 'them'} from the project's .git/config (or the worktree's config); global settings are fine.`,
    );
  }
  const rel = found.filter((f) => f.reason === 'relative_program');
  if (rel.length) {
    const list = rel.map((f) => `${f.key} (${f.scope})`).join(', ');
    parts.push(`Git config names a program by a relative path in ${list}, which could resolve to a file an agent wrote in the worktree. Use the program's full path (or one starting with $HOME/ or ~/) or a bare name found on PATH.`);
  }
  return `${parts.join(' ')} The hub will not run Git for this team until then.`;
}

/**
 * Why the worktree's `.git` file no longer points at the recorded Git folder, or null if it
 * does. Nothing inside the worktree is trusted beyond this one check.
 */
export async function teamGitDirsProblem(dirs: TeamGitDirs): Promise<string | null> {
  const dotGit = path.join(dirs.root, '.git');
  let stat;
  try {
    stat = await fs.lstat(dotGit);
  } catch {
    return `The team worktree ${dirs.root} has no .git file.`;
  }
  if (!stat.isFile()) return `The .git in the team worktree ${dirs.root} is not the file Git made.`;
  let text: string;
  try {
    text = await fs.readFile(dotGit, 'utf8');
  } catch {
    return `The .git file in the team worktree ${dirs.root} cannot be read.`;
  }
  const m = /^gitdir: ?(.+?)\s*$/.exec(text.split(/\r?\n/)[0] ?? '');
  const points = m ? await realpathOrNull(path.resolve(dirs.root, m[1]!)) : null;
  const gitDir = await realpathOrNull(dirs.gitDir);
  const commonDir = await realpathOrNull(dirs.commonDir);
  if (gitDir === null || commonDir === null) {
    return `The team's Git folder ${dirs.gitDir} no longer exists in the project's repository.`;
  }
  if (!isStrictlyInside(gitDir, path.join(commonDir, 'worktrees'))) {
    return `The team's Git folder ${dirs.gitDir} is not inside the project's repository.`;
  }
  if (points === null || !samePath(points, gitDir)) {
    return `The .git file in the team worktree ${dirs.root} no longer points at the team's Git folder ${dirs.gitDir} in the project's repository.`;
  }
  return null;
}

/** Checks the recorded folders and the repository's own config before a team Git command. */
async function requireSafeTeamGit(dirs: TeamGitDirs): Promise<void> {
  const problem = await teamGitDirsProblem(dirs);
  if (problem) {
    throw new TeamWorktreeError('worktree_redirected', `${problem} The hub will not run Git there; restore the file or delete the team.`, { path: dirs.root });
  }
  const unsafe = await findUnsafeGitConfig(dirs.root, dirs);
  if (unsafe.length > 0) throw new TeamWorktreeError('unsafe_git_config', unsafeConfigMessage(unsafe), { settings: unsafe });
}

/**
 * The Git folders of a team made before they were recorded: the project's common folder as the
 * project checkout reports it, and the registered worktree folder there whose `gitdir` file
 * names `<worktreeRoot>/.git`. Nothing inside the worktree is read. Null if not found.
 */
export async function findTeamGitDirs(projectPath: string, worktreeRoot: string): Promise<TeamGitDirs | null> {
  const dir = await realpathOrNull(path.resolve(projectPath));
  const root = await realpathOrNull(path.resolve(worktreeRoot));
  if (dir === null || root === null) return null;
  const out = await runGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const commonDir = out.code === 0 ? await realpathOrNull(firstLine(out.stdout).trim()) : null;
  if (commonDir === null) return null;
  let names: string[];
  try {
    names = await fs.readdir(path.join(commonDir, 'worktrees'));
  } catch {
    return null;
  }
  for (const name of names) {
    const gitDir = path.join(commonDir, 'worktrees', name);
    let pointer: string;
    try {
      pointer = (await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8')).trim();
    } catch {
      continue;
    }
    const target = path.resolve(gitDir, pointer);
    if (samePath(path.dirname(target), root) || samePath(path.dirname((await realpathOrNull(target)) ?? target), root)) {
      return { root, gitDir: (await realpathOrNull(gitDir)) ?? gitDir, commonDir };
    }
  }
  return null;
}

/** The commits a merge that is not finished yet is bringing into a worktree. */
export async function mergeHeads(gitDir: string): Promise<string[]> {
  try {
    return (await fs.readFile(path.join(gitDir, 'MERGE_HEAD'), 'utf8')).split(/\r?\n/).filter((l) => SHA_PATTERN.test(l));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Which of these commits the HEAD of a project folder, or a merge in progress there, contains, for a room that works in the
 * owner's own checkout. A commit the repository does not have is left out, and a folder in no
 * repository has none. Throws if the answer cannot be found, so the caller can hold.
 */
export async function projectContains(projectPath: string, commits: string[]): Promise<string[]> {
  const info = await getRepoInfo(projectPath);
  if (!info) {
    for (let dir = path.resolve(projectPath); ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, '.git'))) throw new TeamWorktreeError('git_failed', `Git could not read the repository at ${dir}.`);
      if (path.dirname(dir) === dir) return [];
    }
  }
  const gitDir = (await runGit(info.root, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  if (!gitDir) throw new TeamWorktreeError('git_failed', `Git could not read the repository at ${info.root}.`);
  const tips = ['HEAD', ...(await mergeHeads(gitDir))];
  const found: string[] = [];
  for (const commit of commits) {
    if (!SHA_PATTERN.test(commit)) continue;
    // A commit that is not in the repository gives exit code 1 and no message; the rest is an error.
    const there = await runGit(info.root, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
    if (there.code === 1 && there.stderr.trim() === '') continue;
    if (there.code !== 0) throw new TeamWorktreeError('git_failed', `Git could not look up commit ${commit}: ${there.stderr.trim()}`);
    for (const tip of tips) {
      const result = await runGit(info.root, ['merge-base', '--is-ancestor', commit, tip]);
      if (result.code === 0) {
        found.push(commit);
        break;
      }
      if (result.code !== 1) throw new TeamWorktreeError('git_failed', `git merge-base failed: ${result.stderr.trim()}`);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// inspectProject

/** Reports whether `projectPath` is inside a Git working tree, and its state. */
export async function inspectProject(projectPath: string): Promise<ProjectInspection> {
  const dir = await requireDirectory(projectPath, 'Project folder');
  const info = await getRepoInfo(dir);
  if (!info) return { isRepo: false };
  const commit = await headCommit(dir);
  const branch = await currentBranch(dir);
  const status = await readStatus(info.root, false);
  return {
    isRepo: true,
    hasCommits: commit !== null,
    root: info.root,
    subdir: info.subdir,
    branch,
    commit,
    uncommittedChanges: status.uncommitted.length > 0 || status.untracked.length > 0,
  };
}

// ---------------------------------------------------------------------------
// createTeamWorktree

/**
 * Creates a worktree on the new branch `team/<name>-<short id>` from the
 * project's current commit. Uncommitted work in the parent is not included;
 * `uncommittedInParent` tells the caller to warn about it.
 */
export async function createTeamWorktree(options: CreateTeamWorktreeOptions): Promise<TeamWorktree> {
  const branch = teamBranchName(options.teamName, options.shortId);
  const project = await inspectProject(options.projectPath);
  if (!project.isRepo) {
    throw new TeamWorktreeError('not_a_repository', 'The project folder is not inside a Git repository.', {
      projectPath: path.resolve(options.projectPath),
    });
  }
  if (!project.hasCommits || project.commit === null) {
    throw new TeamWorktreeError('no_commits', 'The repository has no commits yet, so there is nothing to base a team branch on.');
  }
  let baseCommit = project.commit;
  if (options.baseCommit !== undefined) {
    if (!SHA_PATTERN.test(options.baseCommit)) throw new TeamWorktreeError('invalid_name', 'baseCommit must be a full commit hash.', { baseCommit: options.baseCommit });
    const found = await runGit(project.root, ['cat-file', '-e', `${options.baseCommit}^{commit}`]);
    if (found.code !== 0) throw new TeamWorktreeError('invalid_name', 'baseCommit is not a commit in this repository.', { baseCommit: options.baseCommit });
    baseCommit = options.baseCommit;
  }

  const check = await runGit(project.root, ['check-ref-format', '--branch', branch]);
  if (check.code !== 0) {
    throw new TeamWorktreeError('invalid_name', `"${vis(branch)}" is not a valid branch name.`, { branch });
  }

  await fs.mkdir(path.resolve(options.worktreesDir), { recursive: true });
  const worktreesDir = await fs.realpath(path.resolve(options.worktreesDir));
  const dirName = branch.slice(BRANCH_PREFIX.length);
  const root = path.join(worktreesDir, dirName);

  const info = await getRepoInfo(project.root);
  const commonDir = info ? await realpathOrNull(info.commonDir) : null;
  if (commonDir === null) {
    throw new TeamWorktreeError('not_a_repository', 'The project\'s Git folder could not be found.', { projectPath: project.root });
  }
  const lockKey = pathKey(commonDir);
  // Checking out the worktree would run any filter the project's own config defines.
  const unsafe = await findUnsafeGitConfig(project.root);
  if (unsafe.length > 0) throw new TeamWorktreeError('unsafe_git_config', unsafeConfigMessage(unsafe), { settings: unsafe });

  return withRepoLock(lockKey, async () => {
    if (await realpathOrNull(root)) {
      throw new TeamWorktreeError('already_exists', `A folder already exists at ${root}.`, { path: root });
    }
    const existing = await runGit(project.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (existing.code === 0) {
      throw new TeamWorktreeError('already_exists', `The branch ${vis(branch)} already exists.`, { branch });
    }

    // `-b` creates the branch; the base is a full commit hash, so nothing here is read as an option.
    const result = await runGitRetryingLocks(project.root, [
      'worktree', 'add', '--quiet', '--no-track', '-b', branch, '--', root, baseCommit,
    ]);
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      if (/already exists/i.test(stderr)) {
        throw new TeamWorktreeError('already_exists', `Could not create the worktree: ${stderr}`, { branch, path: root });
      }
      throw new TeamWorktreeError('git_failed', `Could not create the worktree: ${stderr}`, { branch, path: root, stderr });
    }

    // The worktree's own Git folder, as the project's repository records it (not from the new
    // worktree's .git file).
    const dirs = await findTeamGitDirs(project.root, root);
    if (dirs === null || !samePath(dirs.commonDir, commonDir)) {
      throw new TeamWorktreeError('git_failed', `The new worktree at ${root} is not registered in the project's repository.`, { path: root });
    }
    const subdirParts = project.subdir === '' ? [] : project.subdir.split('/');
    return {
      path: path.join(root, ...subdirParts),
      root,
      branch,
      baseCommit,
      uncommittedInParent: options.baseCommit === undefined && project.uncommittedChanges,
      git: dirs,
    };
  });
}

// ---------------------------------------------------------------------------
// getTeamWorktreeStatus

async function findBaseFromReflog(dir: string, branch: string, target?: GitTarget): Promise<string | null> {
  const result = await runGit(dir, ['log', '--walk-reflogs', '--format=%H', `refs/heads/${branch}`, '--'], target);
  if (result.code !== 0) return null;
  const hashes = result.stdout.split(/\r?\n/).filter((line) => SHA_PATTERN.test(line.trim()));
  const oldest = hashes[hashes.length - 1];
  return oldest ? oldest.trim() : null;
}

/** Uncommitted, untracked and ignored files in a team worktree, and its commits since the base. */
export async function getTeamWorktreeStatus(
  dirs: TeamGitDirs,
  options: TeamWorktreeStatusOptions = {},
): Promise<TeamWorktreeStatus> {
  const root = await requireDirectory(dirs.root, 'Worktree folder');
  await requireSafeTeamGit(dirs);
  const info = { root };
  const head = await headCommit(root, dirs);
  if (head === null) {
    throw new TeamWorktreeError('no_commits', 'The worktree has no commits.', { path: root });
  }
  const branch = await currentBranch(root, dirs);
  const status = await readStatus(root, true, dirs);

  let baseCommit: string | null = null;
  if (options.baseCommit !== undefined) {
    if (!SHA_PATTERN.test(options.baseCommit)) {
      throw new TeamWorktreeError('invalid_name', 'baseCommit must be a full commit hash.', { baseCommit: options.baseCommit });
    }
    baseCommit = options.baseCommit;
  } else if (branch !== null) {
    baseCommit = await findBaseFromReflog(info.root, branch, dirs);
  }

  let commitsSinceBase: number | null = null;
  let commits: TeamWorktreeCommit[] = [];
  if (baseCommit !== null) {
    const range = `${baseCommit}..HEAD`;
    const count = await runGit(info.root, ['rev-list', '--count', range, '--'], dirs);
    if (count.code === 0) {
      commitsSinceBase = Number.parseInt(firstLine(count.stdout).trim(), 10);
      const log = await git(info.root, ['log', `--max-count=${MAX_LISTED_COMMITS}`, '--format=%H%x00%s%x00', range, '--'], dirs);
      const fields = log.split('\0');
      commits = [];
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const hash = (fields[i] ?? '').trim();
        if (SHA_PATTERN.test(hash)) commits.push({ hash, subject: fields[i + 1] ?? '' });
      }
    } else {
      baseCommit = null;
    }
  }

  return {
    root: info.root,
    branch,
    head,
    baseCommit,
    uncommitted: status.uncommitted,
    untracked: status.untracked,
    ignored: status.ignored,
    commitsSinceBase,
    commits,
    clean: status.uncommitted.length === 0 && status.untracked.length === 0,
  };
}

// ---------------------------------------------------------------------------
// removeTeamWorktree

function isLockedFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/**
 * On Windows, a folder cannot be renamed while any file inside it is open.
 * Renaming the worktree away and back checks this before Git starts deleting,
 * so a locked file does not leave a half-removed worktree.
 */
async function assertNoLockedFiles(root: string): Promise<void> {
  if (!isWindows) return;
  const probe = `${root}.remove-check-${randomBytes(4).toString('hex')}`;
  try {
    await fs.rename(root, probe);
  } catch (error) {
    if (isLockedFileError(error)) {
      throw new TeamWorktreeError(
        'files_locked',
        `The worktree at ${root} is in use: another program has a file or folder in it open. Close it and try again.`,
        { path: root },
      );
    }
    throw error;
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await fs.rename(probe, root);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
  throw new TeamWorktreeError(
    'remove_failed',
    `The worktree was moved to ${probe} while checking for open files and could not be moved back. Rename it to ${root}.`,
    { path: root, movedTo: probe, cause: String(lastError) },
  );
}

/**
 * Removes a team worktree if it has no uncommitted or untracked changes.
 * Ignored files are deleted with it. Never forces, and never deletes the branch.
 */
export async function removeTeamWorktree(options: RemoveTeamWorktreeOptions): Promise<RemovedTeamWorktree> {
  const dirs = options.git;
  const worktreesDir = await realpathOrNull(path.resolve(options.worktreesDir));
  const target = await realpathOrNull(path.resolve(dirs.root));
  const commonDir = await realpathOrNull(path.resolve(dirs.commonDir));
  if (worktreesDir === null || target === null || commonDir === null) {
    throw new TeamWorktreeError('not_a_team_worktree', 'The worktree, the worktrees folder or the project\'s Git folder does not exist.', {
      path: path.resolve(dirs.root),
    });
  }
  // The project's own repository, named explicitly; nothing is discovered from a working folder.
  const main: GitTarget = { gitDir: commonDir, commonDir };

  const lockKey = pathKey(commonDir);
  return withRepoLock(lockKey, async () => {
    const worktrees = await listWorktrees(commonDir, main);
    // The first entry is the main working tree, which is never removed.
    let match: { entry: WorktreeEntry; real: string } | null = null;
    for (const entry of worktrees.slice(1)) {
      if (entry.bare) continue;
      const real = await realpathOrNull(entry.path);
      if (real === null) continue;
      if (isInsideOrSame(target, real) && (match === null || real.length > match.real.length)) {
        match = { entry, real };
      }
    }
    const mainReal = worktrees[0] ? await realpathOrNull(worktrees[0].path) : null;

    if (match === null || !isStrictlyInside(match.real, worktreesDir) || (mainReal !== null && samePath(match.real, mainReal))) {
      throw new TeamWorktreeError(
        'not_a_team_worktree',
        'Refusing to remove a folder that is not a registered worktree of this repository inside the worktrees folder.',
        { path: target, worktreesDir },
      );
    }
    const { entry, real } = match;
    if (!samePath(real, target)) {
      throw new TeamWorktreeError('not_a_team_worktree', 'The recorded folder is inside a worktree, not its root.', { path: target });
    }
    if (entry.locked) {
      throw new TeamWorktreeError('worktree_locked', `The worktree at ${real} is locked with "git worktree lock".`, { path: real });
    }

    const status = await getTeamWorktreeStatus(dirs);
    if (!status.clean) {
      throw new TeamWorktreeError('uncommitted_changes', 'The worktree has uncommitted or untracked changes.', {
        path: real,
        branch: entry.branch,
        uncommitted: status.uncommitted,
        untracked: status.untracked,
      });
    }

    await assertNoLockedFiles(real);

    // No --force: Git itself refuses if changes appeared since the check above.
    const result = await runGitRetryingLocks(commonDir, ['worktree', 'remove', '--', entry.path], main);
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      if (/modified or untracked files/i.test(stderr)) {
        throw new TeamWorktreeError('uncommitted_changes', 'The worktree has uncommitted or untracked changes.', {
          path: real,
          branch: entry.branch,
          stderr,
        });
      }
      const stillExists = (await realpathOrNull(real)) !== null;
      const locked = /permission denied|being used by another process|resource busy|directory not empty|failed to delete/i.test(stderr);
      throw new TeamWorktreeError(
        locked ? 'files_locked' : 'remove_failed',
        `Git could not remove the worktree: ${stderr}` +
          (stillExists ? ' Some files may already be deleted; close any program using the folder and try again.' : ''),
        { path: real, stderr, partiallyRemoved: stillExists },
      );
    }

    return { root: real, branch: entry.branch, deletedIgnored: status.ignored };
  });
}

/** The commit a team worktree is on, read through its recorded folders after the safety checks. */
export async function teamHead(dirs: TeamGitDirs): Promise<string> {
  await requireSafeTeamGit(dirs);
  const head = await headCommit(dirs.root, dirs);
  if (head === null) throw new TeamWorktreeError('no_commits', 'The worktree has no commits.', { path: dirs.root });
  return head;
}

export interface SessionWork {
  /** Newest first, at most MAX_LISTED_COMMITS. */
  commits: { hash: string; author: string; subject: string }[];
  commitCount: number;
  /** Files changed since the base, committed or not, including untracked files. */
  files: string[];
  head: string;
}

/** What an AFK session changed in its worktree since `baseCommit`, through the recorded folders. */
export async function sessionWork(dirs: TeamGitDirs, baseCommit: string): Promise<SessionWork> {
  if (!SHA_PATTERN.test(baseCommit)) throw new TeamWorktreeError('invalid_name', 'baseCommit must be a full commit hash.', { baseCommit });
  await requireSafeTeamGit(dirs);
  const head = await headCommit(dirs.root, dirs);
  if (head === null) throw new TeamWorktreeError('no_commits', 'The worktree has no commits.', { path: dirs.root });
  const range = `${baseCommit}..HEAD`;
  const count = await runGit(dirs.root, ['rev-list', '--count', range, '--'], dirs);
  const commitCount = count.code === 0 ? Number.parseInt(firstLine(count.stdout).trim(), 10) || 0 : 0;
  const commits: SessionWork['commits'] = [];
  const log = await runGit(dirs.root, ['log', `--max-count=${MAX_LISTED_COMMITS}`, '--format=%H%x00%an%x00%s%x00', range, '--'], dirs);
  if (log.code === 0) {
    const f = log.stdout.split('\0');
    for (let i = 0; i + 2 < f.length; i += 3) {
      const hash = (f[i] ?? '').trim();
      if (SHA_PATTERN.test(hash)) commits.push({ hash, author: f[i + 1] ?? '', subject: f[i + 2] ?? '' });
    }
  }
  const files = new Set<string>();
  const diff = await runGit(dirs.root, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=all', baseCommit, '--'], dirs);
  if (diff.code === 0) for (const p of diff.stdout.split('\0')) if (p) files.add(p);
  const status = await readStatus(dirs.root, false, dirs);
  for (const p of status.untracked) files.add(p);
  return { commits, commitCount, files: [...files].sort(), head };
}

/** A fingerprint of the worktree's files and commit, for noticing turns that change nothing. */
export async function worktreeFingerprint(dirs: TeamGitDirs): Promise<string> {
  await requireSafeTeamGit(dirs);
  const head = await headCommit(dirs.root, dirs);
  const status = await readStatus(dirs.root, false, dirs);
  const parts: string[] = [head ?? ''];
  for (const p of [...status.uncommitted, ...status.untracked].sort()) {
    try {
      const st = await fs.stat(path.join(dirs.root, p));
      parts.push(`${p}\0${st.size}\0${st.mtimeMs}`);
    } catch {
      parts.push(`${p}\0gone`);
    }
  }
  return parts.join('\n');
}
