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
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs, rmdirSync } from 'node:fs';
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

export interface CreateTeamWorktreeOptions {
  projectPath: string;
  teamName: string;
  shortId: string;
  /** Folder that holds team worktrees. Created if missing. Should be outside the repository. */
  worktreesDir: string;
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
  projectPath: string;
  /** Worktree root or any folder inside it, such as the `path` from `createTeamWorktree`. */
  path: string;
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
): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const hooks = await getNoHooksDir();
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (STRIPPED_GIT_ENV.includes(name.toUpperCase())) delete env[name];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  // Read-only commands must not take the index lock or rewrite the index.
  env.GIT_OPTIONAL_LOCKS = '0';
  // English messages, so failures can be recognised.
  env.LC_ALL = 'C';
  env.LANGUAGE = 'C';
  Object.assign(env, extraEnv);

  return {
    args: [
      '-c', `core.hooksPath=${hooks}`,
      '-c', 'core.fsmonitor=false',
      '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=false',
      ...args,
    ],
    env,
  };
}

async function runGit(cwd: string, args: string[]): Promise<GitResult> {
  const { args: fullArgs, env } = await gitInvocation(args);

  return new Promise((resolve, reject) => {
    execFile(
      'git',
      fullArgs,
      { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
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
async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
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
async function runGitRetryingLocks(cwd: string, args: string[]): Promise<GitResult> {
  let delay = 50;
  for (let attempt = 0; ; attempt++) {
    const result = await runGit(cwd, args);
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

async function headCommit(dir: string): Promise<string | null> {
  const result = await runGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (result.code !== 0) return null;
  const sha = firstLine(result.stdout).trim();
  return SHA_PATTERN.test(sha) ? sha : null;
}

async function currentBranch(dir: string): Promise<string | null> {
  const result = await runGit(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return result.code === 0 ? firstLine(result.stdout).trim() || null : null;
}

interface StatusEntries {
  uncommitted: string[];
  untracked: string[];
  ignored: string[];
}

async function readStatus(dir: string, includeIgnored: boolean): Promise<StatusEntries> {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--no-renames'];
  args.push(includeIgnored ? '--ignored=traditional' : '--ignored=no');
  const out = await git(dir, args);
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

async function listWorktrees(dir: string): Promise<WorktreeEntry[]> {
  const out = await git(dir, ['worktree', 'list', '--porcelain', '-z']);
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
  const baseCommit = project.commit;

  const check = await runGit(project.root, ['check-ref-format', '--branch', branch]);
  if (check.code !== 0) {
    throw new TeamWorktreeError('invalid_name', `"${branch}" is not a valid branch name.`, { branch });
  }

  await fs.mkdir(path.resolve(options.worktreesDir), { recursive: true });
  const worktreesDir = await fs.realpath(path.resolve(options.worktreesDir));
  const dirName = branch.slice(BRANCH_PREFIX.length);
  const root = path.join(worktreesDir, dirName);

  const info = await getRepoInfo(project.root);
  const lockKey = pathKey((info && (await realpathOrNull(info.commonDir))) ?? project.root);

  return withRepoLock(lockKey, async () => {
    if (await realpathOrNull(root)) {
      throw new TeamWorktreeError('already_exists', `A folder already exists at ${root}.`, { path: root });
    }
    const existing = await runGit(project.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (existing.code === 0) {
      throw new TeamWorktreeError('already_exists', `The branch ${branch} already exists.`, { branch });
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

    const subdirParts = project.subdir === '' ? [] : project.subdir.split('/');
    return {
      path: path.join(root, ...subdirParts),
      root,
      branch,
      baseCommit,
      uncommittedInParent: project.uncommittedChanges,
    };
  });
}

// ---------------------------------------------------------------------------
// getTeamWorktreeStatus

async function findBaseFromReflog(dir: string, branch: string): Promise<string | null> {
  const result = await runGit(dir, ['log', '--walk-reflogs', '--format=%H', `refs/heads/${branch}`, '--']);
  if (result.code !== 0) return null;
  const hashes = result.stdout.split(/\r?\n/).filter((line) => SHA_PATTERN.test(line.trim()));
  const oldest = hashes[hashes.length - 1];
  return oldest ? oldest.trim() : null;
}

/** Uncommitted, untracked and ignored files in a team worktree, and its commits since the base. */
export async function getTeamWorktreeStatus(
  worktreePath: string,
  options: TeamWorktreeStatusOptions = {},
): Promise<TeamWorktreeStatus> {
  const dir = await requireDirectory(worktreePath, 'Worktree folder');
  const info = await getRepoInfo(dir);
  if (!info) {
    throw new TeamWorktreeError('not_a_repository', 'The folder is not inside a Git worktree.', { path: dir });
  }
  const head = await headCommit(info.root);
  if (head === null) {
    throw new TeamWorktreeError('no_commits', 'The worktree has no commits.', { path: info.root });
  }
  const branch = await currentBranch(info.root);
  const status = await readStatus(info.root, true);

  let baseCommit: string | null = null;
  if (options.baseCommit !== undefined) {
    if (!SHA_PATTERN.test(options.baseCommit)) {
      throw new TeamWorktreeError('invalid_name', 'baseCommit must be a full commit hash.', { baseCommit: options.baseCommit });
    }
    baseCommit = options.baseCommit;
  } else if (branch !== null) {
    baseCommit = await findBaseFromReflog(info.root, branch);
  }

  let commitsSinceBase: number | null = null;
  let commits: TeamWorktreeCommit[] = [];
  if (baseCommit !== null) {
    const range = `${baseCommit}..HEAD`;
    const count = await runGit(info.root, ['rev-list', '--count', range, '--']);
    if (count.code === 0) {
      commitsSinceBase = Number.parseInt(firstLine(count.stdout).trim(), 10);
      const log = await git(info.root, ['log', `--max-count=${MAX_LISTED_COMMITS}`, '--format=%H%x00%s%x00', range, '--']);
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
  const projectDir = await requireDirectory(options.projectPath, 'Project folder');
  const project = await getRepoInfo(projectDir);
  if (!project) {
    throw new TeamWorktreeError('not_a_repository', 'The project folder is not inside a Git repository.', { projectPath: projectDir });
  }
  const worktreesDir = await realpathOrNull(path.resolve(options.worktreesDir));
  const target = await realpathOrNull(path.resolve(options.path));
  if (worktreesDir === null || target === null) {
    throw new TeamWorktreeError('not_a_team_worktree', 'The worktree or worktrees folder does not exist.', {
      path: path.resolve(options.path),
    });
  }

  const lockKey = pathKey((await realpathOrNull(project.commonDir)) ?? project.root);
  return withRepoLock(lockKey, async () => {
    const worktrees = await listWorktrees(project.root);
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
    if (entry.locked) {
      throw new TeamWorktreeError('worktree_locked', `The worktree at ${real} is locked with "git worktree lock".`, { path: real });
    }

    const status = await getTeamWorktreeStatus(real);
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
    const result = await runGitRetryingLocks(project.root, ['worktree', 'remove', '--', entry.path]);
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
