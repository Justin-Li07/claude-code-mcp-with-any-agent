import { execFile } from 'node:child_process';
import path from 'node:path';
import { findUnsafeGitConfig, hubGitCwd, NON_INTERACTIVE_GIT_ARGS, nonInteractiveGitEnv, teamGitDirsProblem, type TeamGitDirs } from '../teams/worktrees.js';

/** What a Grok Bot is told about the project's GitHub repository. See "Setup" in docs/PROTOCOL.md. */
export interface RepoInfo {
  /** The GitHub remote URL with any credentials removed. */
  remoteUrl: string;
  branch: string;
  commit: string;
  /** False if there are uncommitted changes or the commit is not on the remote. */
  upToDate: boolean;
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com']);
const NO_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Runs a read-only git command. Never through a shell, with prompts, hooks and fsmonitor
 * programs turned off, and without taking optional locks.
 */
function git(cwd: string, args: string[], team?: TeamGitDirs): Promise<string | null> {
  const pinned = team ? ['--git-dir', team.gitDir, '--work-tree', team.root] : [];
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', `core.hooksPath=${NO_HOOKS}`, ...NON_INTERACTIVE_GIT_ARGS, '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'submodule.recurse=false', ...pinned, ...args],
      {
        cwd,
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...nonInteractiveGitEnv(process.env),
          GIT_OPTIONAL_LOCKS: '0',
          ...(team ? { GIT_COMMON_DIR: team.commonDir } : {}),
        },
      },
      (err, stdout) => resolve(err ? null : String(stdout)),
    );
  });
}

/**
 * A GitHub remote URL with credentials removed, or null if the URL is not GitHub.
 * Accepts https://, ssh:// and git@github.com:owner/repo forms.
 */
export function cleanGitHubUrl(raw: string): string | null {
  const url = raw.trim();
  if (!url) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (!GITHUB_HOSTS.has(u.hostname.toLowerCase())) return null;
    const scheme = u.protocol.toLowerCase();
    if (scheme === 'https:' || scheme === 'http:' || scheme === 'git:') {
      u.username = '';
      u.password = '';
    } else if (scheme === 'ssh:' || scheme === 'git+ssh:' || scheme === 'ssh+git:') {
      u.password = '';
      if (u.username !== 'git') u.username = '';
    } else {
      return null;
    }
    return u.toString();
  }
  // scp-like form: [user@]github.com:owner/repo(.git)
  const m = /^(?:([^@/:]+)@)?([^@/:]+):(?!\/\/)(.+)$/.exec(url);
  if (!m) return null;
  const [, user, host, rest] = m;
  if (!GITHUB_HOSTS.has(host!.toLowerCase())) return null;
  return `${user === 'git' ? 'git@' : ''}${host}:${rest}`;
}

function pickRemote(remoteVerbose: string): { name: string; url: string } | null {
  const found: { name: string; url: string }[] = [];
  for (const line of remoteVerbose.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (!m) continue;
    const url = cleanGitHubUrl(m[2]!);
    if (url && !found.some((f) => f.name === m[1])) found.push({ name: m[1]!, url });
  }
  return found.find((f) => f.name === 'origin') ?? found[0] ?? null;
}

/**
 * Repository details for a project folder, or null when there is no folder, it is not a git
 * repository, or it has no GitHub remote. Never fetches, pulls, pushes, commits or merges.
 */
export async function getRepoInfo(projectPath: string | null, team?: TeamGitDirs): Promise<RepoInfo | null> {
  const r = await inspectRepo(projectPath, team);
  return r && { remoteUrl: r.remoteUrl, branch: r.branch, commit: r.commit, upToDate: r.upToDate };
}

/** getRepoInfo plus which part of "up to date" failed, for the hub's own notice. */
export async function inspectRepo(
  projectPath: string | null,
  team?: TeamGitDirs,
): Promise<(RepoInfo & { dirty: boolean; onRemote: boolean }) | null> {
  if (!projectPath) return null;
  if (team) {
    // A team worktree: only its recorded folders, and only when nothing there was redirected or
    // made unsafe. Otherwise no repository details are sent.
    if (!team.gitDir || !team.commonDir) return null;
    if ((await teamGitDirsProblem(team).catch(() => 'error')) !== null) return null;
    if ((await findUnsafeGitConfig(team.root, team).catch(() => [{}])).length > 0) return null;
  } else if ((await findUnsafeGitConfig(projectPath).catch(() => [{}])).length > 0) {
    // `status` can run filter programs; a project whose config could run one gets no details.
    return null;
  }
  // A team's repository is named explicitly, so Git starts in the hub's own empty folder.
  const cwd = team ? await hubGitCwd() : projectPath;
  const g = (args: string[]) => git(cwd, args, team);
  // Started outside the worktree, Git reports "not inside" for a team, whose recorded folders
  // were already checked above; it only has to open the repository.
  const inside = await g(team ? ['rev-parse', '--git-dir'] : ['rev-parse', '--is-inside-work-tree']);
  if (inside === null || (!team && inside.trim() !== 'true')) return null;
  // A team's remote comes from the project's own config file only.
  const remotes = team
    ? await remotesFromProjectConfig(team)
    : await g(['remote', '-v']);
  if (!remotes) return null;
  const remote = pickRemote(remotes);
  if (!remote) return null;
  const commit = (await g(['rev-parse', '--verify', '-q', 'HEAD']))?.trim();
  if (!commit) return null; // no commits yet, so there is nothing to share
  const branch = (await g(['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || 'HEAD';
  const status = await g(['status', '--porcelain', '--untracked-files=normal', ...(team ? ['--ignore-submodules=all'] : [])]);
  const clean = status !== null && status.trim() === '';
  const contains = await g(['branch', '-r', '--contains', 'HEAD', '--format=%(refname)']);
  const prefix = `refs/remotes/${remote.name}/`;
  const onRemote =
    contains !== null &&
    contains
      .split(/\r?\n/)
      .map((l) => l.trim())
      .some((ref) => ref.startsWith(prefix) && ref !== `${prefix}HEAD`);
  return { remoteUrl: remote.url, branch, commit, upToDate: clean && onRemote, dirty: !clean, onRemote };
}

/** `git remote -v` style lines built from the project's own config file, without includes. */
async function remotesFromProjectConfig(team: TeamGitDirs): Promise<string | null> {
  const out = await git(team.commonDir, ['config', '--file', path.join(team.commonDir, 'config'), '--get-regexp', '^remote\\..*\\.url$']);
  if (out === null) return null;
  return out
    .split(/\r?\n/)
    .map((l) => /^remote\.(.+)\.url (\S+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]}\t${m[2]} (fetch)`)
    .join('\n');
}
