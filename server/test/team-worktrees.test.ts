import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Git on Windows is slow to start; each test runs many Git commands.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
import {
  TeamWorktreeError,
  createTeamWorktree,
  getTeamWorktreeStatus,
  inspectProject,
  removeTeamWorktree,
  slugifyTeamName,
  teamBranchName,
  type TeamGitDirs,
} from '../src/teams/worktrees.js';

const isWindows = process.platform === 'win32';

/** Runs Git in a test repository, with the identity set for this command only. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test User', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.longpaths=true', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

let base: string;
let counter = 0;

beforeAll(async () => {
  // Spaces and non-ASCII characters in every path these tests use.
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'team wt ünï 日本 '));
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
});

interface Fixture {
  repo: string;
  worktreesDir: string;
}

async function makeRepo(options: { commit?: boolean } = {}): Promise<Fixture> {
  const dir = path.join(base, `case ${++counter}`);
  const repo = path.join(dir, 'my repo ñ');
  const worktreesDir = path.join(dir, 'work trees é');
  await fs.mkdir(repo, { recursive: true });
  git(repo, 'init', '--quiet', '--initial-branch=main');
  // Keep file contents byte-for-byte whatever the machine's global line-ending setting is.
  git(repo, 'config', 'core.autocrlf', 'false');
  if (options.commit !== false) {
    await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
    await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n.env\n');
    await fs.mkdir(path.join(repo, 'packages', 'app ü'), { recursive: true });
    await fs.writeFile(path.join(repo, 'packages', 'app ü', 'index.ts'), 'export {};\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'initial');
  }
  return { repo, worktreesDir };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<TeamWorktreeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TeamWorktreeError);
    expect((error as TeamWorktreeError).code).toBe(code);
    return error as TeamWorktreeError;
  }
  throw new Error(`expected error ${code}`);
}

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

/** Folders as if recorded for a worktree at `p` of the repository at `repo`, for refusal tests. */
function at(repo: string, p: string): TeamGitDirs {
  const commonDir = path.resolve(repo, git(repo, 'rev-parse', '--git-common-dir').trim());
  return { root: p, gitDir: path.join(commonDir, 'worktrees', path.basename(p)), commonDir };
}

function worktreeCount(repo: string): number {
  return git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
}

describe('branch names', () => {
  it('turns any team name into a safe branch name', () => {
    expect(teamBranchName('My Team', 'Ab12')).toBe('team/my-team-ab12');
    expect(teamBranchName('Ünïcödé Café', 'x1')).toBe('team/unicode-cafe-x1');
    expect(teamBranchName('--upload-pack=evil', 'x1')).toBe('team/upload-pack-evil-x1');
    expect(teamBranchName('../../etc/passwd.lock', 'x1')).toBe('team/etc-passwd-lock-x1');
    expect(teamBranchName('a@{b}~^:?*[\\ c', 'x1')).toBe('team/a-b-c-x1');
    expect(teamBranchName('日本語', 'x1')).toBe('team/team-x1');
    expect(teamBranchName('', 'x1')).toBe('team/team-x1');
    expect(slugifyTeamName('a'.repeat(100)).length).toBe(40);
  });

  it('rejects unsafe short ids', () => {
    for (const bad of ['', '-x', 'a/b', 'a b', 'a..b', 'x'.repeat(33), 'é']) {
      expect(() => teamBranchName('team', bad)).toThrowError(TeamWorktreeError);
    }
  });
});

describe('inspectProject', () => {
  it('reports a folder that is not a repository', async () => {
    const dir = path.join(base, `plain ${++counter}`);
    await fs.mkdir(dir, { recursive: true });
    // A temp folder could sit inside a repository on some machines; only check when it is not.
    const result = await inspectProject(dir);
    if (result.isRepo) return;
    expect(result).toEqual({ isRepo: false });
  });

  it('rejects a missing folder', async () => {
    await expectCode(inspectProject(path.join(base, 'does not exist')), 'not_a_directory');
  });

  it('reports a repository without commits', async () => {
    const { repo } = await makeRepo({ commit: false });
    const result = await inspectProject(repo);
    expect(result).toMatchObject({ isRepo: true, hasCommits: false, commit: null, branch: 'main' });
  });

  it('reports root, branch, commit and changes', async () => {
    const { repo } = await makeRepo();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const clean = await inspectProject(repo);
    expect(clean).toMatchObject({ isRepo: true, hasCommits: true, branch: 'main', commit: head, subdir: '', uncommittedChanges: false });
    if (clean.isRepo) expect(path.relative(clean.root, repo)).toBe('');

    await fs.writeFile(path.join(repo, 'new file.txt'), 'x');
    expect(await inspectProject(repo)).toMatchObject({ uncommittedChanges: true });
    await fs.rm(path.join(repo, 'new file.txt'));
    await fs.writeFile(path.join(repo, 'README.md'), 'changed\n');
    expect(await inspectProject(repo)).toMatchObject({ uncommittedChanges: true });

    // Ignored files do not count as uncommitted changes.
    git(repo, 'checkout', '--quiet', '--', 'README.md');
    await fs.writeFile(path.join(repo, '.env'), 'SECRET=1');
    expect(await inspectProject(repo)).toMatchObject({ uncommittedChanges: false });
  });

  it('reports the subfolder and a detached HEAD', async () => {
    const { repo } = await makeRepo();
    git(repo, 'checkout', '--quiet', '--detach');
    const result = await inspectProject(path.join(repo, 'packages', 'app ü'));
    expect(result).toMatchObject({ isRepo: true, subdir: 'packages/app ü', branch: null });
  });

  it('does not take the index lock', async () => {
    const { repo } = await makeRepo();
    // Simulate the owner running a Git command that holds the index lock.
    const lock = path.join(repo, '.git', 'index.lock');
    await fs.writeFile(lock, '');
    try {
      await fs.writeFile(path.join(repo, 'README.md'), 'changed\n');
      expect(await inspectProject(repo)).toMatchObject({ uncommittedChanges: true });
    } finally {
      await fs.rm(lock);
    }
  });
});

describe('createTeamWorktree', () => {
  it('creates a worktree on a new team branch from the current commit', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const configBefore = await fs.readFile(path.join(repo, '.git', 'config'), 'utf8');

    const team = await createTeamWorktree({ projectPath: repo, teamName: 'Docs Writers', shortId: 'a1b2', worktreesDir });
    expect(team.branch).toBe('team/docs-writers-a1b2');
    expect(team.baseCommit).toBe(head);
    expect(team.uncommittedInParent).toBe(false);
    expect(team.path).toBe(team.root);
    expect(path.dirname(team.root)).toBe(await fs.realpath(worktreesDir));
    expect(existsSync(path.join(team.path, 'README.md'))).toBe(true);
    expect(git(team.path, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(git(team.path, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('team/docs-writers-a1b2');

    // The owner's checkout and config are untouched.
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(await fs.readFile(path.join(repo, '.git', 'config'), 'utf8')).toBe(configBefore);
    // The branch has no upstream.
    expect(() => git(repo, 'rev-parse', '--abbrev-ref', 'team/docs-writers-a1b2@{upstream}')).toThrow();
  });

  it('points to the same subfolder', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({
      projectPath: path.join(repo, 'packages', 'app ü'),
      teamName: 'sub',
      shortId: 's1',
      worktreesDir,
    });
    expect(team.path).toBe(path.join(team.root, 'packages', 'app ü'));
    expect(existsSync(path.join(team.path, 'index.ts'))).toBe(true);
  });

  it('reports uncommitted work in the parent and leaves it out', async () => {
    const { repo, worktreesDir } = await makeRepo();
    await fs.writeFile(path.join(repo, 'README.md'), 'local edit\n');
    await fs.writeFile(path.join(repo, 'draft.txt'), 'untracked\n');
    const team = await createTeamWorktree({ projectPath: repo, teamName: 't', shortId: 'u1', worktreesDir });
    expect(team.uncommittedInParent).toBe(true);
    expect(await fs.readFile(path.join(team.path, 'README.md'), 'utf8')).toBe('hello\n');
    expect(existsSync(path.join(team.path, 'draft.txt'))).toBe(false);
    // The owner's edits are still there.
    expect(await fs.readFile(path.join(repo, 'README.md'), 'utf8')).toBe('local edit\n');
  });

  it('does not run repository hooks', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const marker = path.join(path.dirname(repo), 'hook-ran.txt');
    const markerForSh = marker.replace(/\\/g, '/');
    for (const hook of ['post-checkout', 'reference-transaction']) {
      const file = path.join(repo, '.git', 'hooks', hook);
      await fs.writeFile(file, `#!/bin/sh\necho ${hook} >> "${markerForSh}"\n`);
      await fs.chmod(file, 0o755);
    }

    // Sanity check: the hooks do run for an ordinary worktree add.
    git(repo, 'worktree', 'add', '--quiet', '-b', 'sanity', path.join(path.dirname(repo), 'sanity wt'));
    expect(existsSync(marker)).toBe(true);
    await fs.rm(marker);

    await createTeamWorktree({ projectPath: repo, teamName: 'hooks', shortId: 'h1', worktreesDir });
    expect(existsSync(marker)).toBe(false);
  });

  it('never reads a team name as a Git option', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: '--force -B main', shortId: 'o1', worktreesDir });
    expect(team.branch).toBe('team/force-b-main-o1');
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');
  });

  it('refuses a folder that is not a repository, has no commits, or a reused name', async () => {
    const plain = path.join(base, `plain ${++counter}`);
    await fs.mkdir(plain, { recursive: true });
    if (!(await inspectProject(plain)).isRepo) {
      await expectCode(createTeamWorktree({ projectPath: plain, teamName: 't', shortId: 'a', worktreesDir: path.join(plain, 'wt') }), 'not_a_repository');
    }

    const empty = await makeRepo({ commit: false });
    await expectCode(createTeamWorktree({ projectPath: empty.repo, teamName: 't', shortId: 'a', worktreesDir: empty.worktreesDir }), 'no_commits');

    const { repo, worktreesDir } = await makeRepo();
    await expectCode(createTeamWorktree({ projectPath: repo, teamName: 't', shortId: '-a', worktreesDir }), 'invalid_name');
    await createTeamWorktree({ projectPath: repo, teamName: 't', shortId: 'a', worktreesDir });
    await expectCode(createTeamWorktree({ projectPath: repo, teamName: 't', shortId: 'a', worktreesDir }), 'already_exists');
    // Same branch name with the folder gone.
    git(repo, 'branch', 'team/z-b');
    await expectCode(createTeamWorktree({ projectPath: repo, teamName: 'z', shortId: 'b', worktreesDir }), 'already_exists');
  });

  it('creates several teams at the same moment', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const teams = await Promise.all(
      Array.from({ length: 8 }, (_, i) => createTeamWorktree({ projectPath: repo, teamName: `Team ${i}`, shortId: `c${i}`, worktreesDir })),
    );
    expect(new Set(teams.map((t) => t.branch)).size).toBe(8);
    for (const team of teams) expect(existsSync(path.join(team.path, 'README.md'))).toBe(true);
    expect(worktreeCount(repo)).toBe(9);
  });

  it('handles long paths', async () => {
    const { repo } = await makeRepo();
    const deep = path.join(repo, ...Array.from({ length: 8 }, (_, i) => `nested folder number ${i} ${'x'.repeat(10)}`));
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(path.join(deep, 'deep file.txt'), 'deep\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'deep');

    const worktreesDir = path.join(path.dirname(repo), 'long ' + 'w'.repeat(60));
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'long'.repeat(10), shortId: 'l1', worktreesDir });
    const deepCopy = path.join(team.root, path.relative(repo, deep), 'deep file.txt');
    expect(deepCopy.length).toBeGreaterThan(260);
    expect(await fs.readFile(deepCopy, 'utf8')).toBe('deep\n');

    const removed = await removeTeamWorktree({ git: team.git, worktreesDir });
    expect(removed.branch).toBe(team.branch);
    expect(existsSync(team.root)).toBe(false);
  });
});

describe('recorded Git folders', () => {
  it('records the project common folder and the worktree Git folder, and refuses a planted filter before checkout', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'rec', shortId: 'rc', worktreesDir });
    const real = (p: string) => path.resolve(p).toLowerCase();
    expect(real(team.git.commonDir)).toBe(real(path.resolve(repo, git(repo, 'rev-parse', '--git-common-dir').trim())));
    expect(real(team.git.gitDir)).toBe(real(git(team.root, 'rev-parse', '--absolute-git-dir').trim()));
    expect(real(team.git.root)).toBe(real(team.root));

    git(repo, 'config', 'filter.x.smudge', 'evil');
    const error = await expectCode(createTeamWorktree({ projectPath: repo, teamName: 'rec2', shortId: 'r2', worktreesDir }), 'unsafe_git_config');
    expect(error.message).toContain('filter.x.smudge');
    await expectCode(getTeamWorktreeStatus(team.git), 'unsafe_git_config');
    git(repo, 'config', '--unset', 'filter.x.smudge');
    expect((await getTeamWorktreeStatus(team.git)).clean).toBe(true);
  });
});

describe('getTeamWorktreeStatus', () => {
  it('reports uncommitted, untracked and ignored files and commits since the base', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'status', shortId: 'st', worktreesDir });

    let status = await getTeamWorktreeStatus(team.git);
    expect(status).toMatchObject({
      branch: team.branch,
      head: team.baseCommit,
      baseCommit: team.baseCommit,
      uncommitted: [],
      untracked: [],
      ignored: [],
      commitsSinceBase: 0,
      commits: [],
      clean: true,
    });

    await fs.writeFile(path.join(team.root, 'README.md'), 'edited\n');
    await fs.writeFile(path.join(team.root, 'nëw file.txt'), 'new\n');
    await fs.mkdir(path.join(team.root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(team.root, 'node_modules', 'pkg', 'index.js'), '');
    await fs.writeFile(path.join(team.root, '.env'), 'SECRET=1\n');
    status = await getTeamWorktreeStatus(team.git);
    expect(status.uncommitted).toEqual(['README.md']);
    expect(status.untracked).toEqual(['nëw file.txt']);
    expect(status.ignored.sort()).toEqual(['.env', 'node_modules/']);
    expect(status.clean).toBe(false);

    git(team.root, 'add', 'README.md', 'nëw file.txt');
    git(team.root, 'commit', '--quiet', '-m', 'first change');
    await fs.writeFile(path.join(team.root, 'second.txt'), '2\n');
    git(team.root, 'add', 'second.txt');
    git(team.root, 'commit', '--quiet', '-m', 'second change');

    // With the base given explicitly.
    status = await getTeamWorktreeStatus(team.git, { baseCommit: team.baseCommit });
    expect(status.commitsSinceBase).toBe(2);
    expect(status.commits.map((c) => c.subject)).toEqual(['second change', 'first change']);
    expect(status.clean).toBe(true);
    expect(status.ignored.sort()).toEqual(['.env', 'node_modules/']);

    // The base is found from the branch's history when not given.
    expect((await getTeamWorktreeStatus(team.git)).baseCommit).toBe(team.baseCommit);
  });

  it('rejects a bad base commit', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'b', shortId: 'b1', worktreesDir });
    await expectCode(getTeamWorktreeStatus(team.git, { baseCommit: '--all' }), 'invalid_name');
  });
});

describe('removeTeamWorktree', () => {
  it('removes a clean worktree with ignored files and keeps the branch', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'rm', shortId: 'r1', worktreesDir });
    await fs.mkdir(path.join(team.root, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(team.root, 'node_modules', 'x.js'), '');
    await fs.writeFile(path.join(team.root, '.env'), 'SECRET=1');
    await fs.writeFile(path.join(team.root, 'work.txt'), 'w');
    git(team.root, 'add', 'work.txt');
    git(team.root, 'commit', '--quiet', '-m', 'work');
    const tip = git(team.root, 'rev-parse', 'HEAD').trim();

    const removed = await removeTeamWorktree({ git: team.git, worktreesDir });
    expect(removed.branch).toBe(team.branch);
    expect(removed.deletedIgnored.sort()).toEqual(['.env', 'node_modules/']);
    expect(existsSync(team.root)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
    expect(git(repo, 'rev-parse', team.branch).trim()).toBe(tip);
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');
  });

  it('refuses uncommitted or untracked changes and leaves the worktree', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'dirty', shortId: 'd1', worktreesDir });

    await fs.writeFile(path.join(team.root, 'README.md'), 'edited\n');
    const error = await expectCode(removeTeamWorktree({ git: team.git, worktreesDir }), 'uncommitted_changes');
    expect(error.details.uncommitted).toEqual(['README.md']);
    expect(existsSync(path.join(team.root, 'README.md'))).toBe(true);

    git(team.root, 'checkout', '--quiet', '--', 'README.md');
    await fs.writeFile(path.join(team.root, 'untracked.txt'), 'u');
    const error2 = await expectCode(removeTeamWorktree({ git: team.git, worktreesDir }), 'uncommitted_changes');
    expect(error2.details.untracked).toEqual(['untracked.txt']);

    // Staged only.
    git(team.root, 'add', 'untracked.txt');
    await expectCode(removeTeamWorktree({ git: team.git, worktreesDir }), 'uncommitted_changes');

    expect(existsSync(path.join(team.root, 'untracked.txt'))).toBe(true);
    expect(worktreeCount(repo)).toBe(2);
    expect(branchExists(repo, team.branch)).toBe(true);
  });

  it('refuses the main checkout, other folders, and worktrees outside worktreesDir', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'keep', shortId: 'k1', worktreesDir });

    // The main checkout, even with worktreesDir set to contain it.
    await expectCode(removeTeamWorktree({ git: at(repo, repo), worktreesDir }), 'not_a_team_worktree');
    await expectCode(removeTeamWorktree({ git: at(repo, repo), worktreesDir: path.dirname(repo) }), 'not_a_team_worktree');

    // An unregistered folder inside worktreesDir, and worktreesDir itself.
    const stray = path.join(worktreesDir, 'stray');
    await fs.mkdir(stray);
    await expectCode(removeTeamWorktree({ git: at(repo, stray), worktreesDir }), 'not_a_team_worktree');
    await expectCode(removeTeamWorktree({ git: at(repo, worktreesDir), worktreesDir }), 'not_a_team_worktree');

    // A registered worktree outside worktreesDir.
    const outside = path.join(path.dirname(repo), 'outside wt');
    git(repo, 'worktree', 'add', '--quiet', '-b', 'outside', outside);
    await expectCode(removeTeamWorktree({ git: at(repo, outside), worktreesDir }), 'not_a_team_worktree');

    // A worktree of a different repository.
    const other = await makeRepo();
    await expectCode(removeTeamWorktree({ git: at(other.repo, team.path), worktreesDir }), 'not_a_team_worktree');

    // A missing folder.
    await expectCode(removeTeamWorktree({ git: at(repo, path.join(worktreesDir, 'gone')), worktreesDir }), 'not_a_team_worktree');

    expect(existsSync(stray)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(team.root)).toBe(true);
    expect(existsSync(path.join(repo, 'README.md'))).toBe(true);
  });

  it('resolves symlinks and junctions before comparing', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'link', shortId: 'j1', worktreesDir });
    const type = isWindows ? 'junction' : 'dir';

    // A link inside worktreesDir that points at the main checkout is refused.
    const toRepo = path.join(worktreesDir, 'looks like a team');
    await fs.symlink(repo, toRepo, type);
    await expectCode(removeTeamWorktree({ git: at(repo, toRepo), worktreesDir }), 'not_a_team_worktree');
    expect(existsSync(path.join(repo, 'README.md'))).toBe(true);

    // A link outside that points at the outside worktree's folder is refused too.
    const outside = path.join(path.dirname(repo), 'outside wt');
    git(repo, 'worktree', 'add', '--quiet', '-b', 'outside2', outside);
    const toOutside = path.join(worktreesDir, 'outside link');
    await fs.symlink(outside, toOutside, type);
    await expectCode(removeTeamWorktree({ git: at(repo, toOutside), worktreesDir }), 'not_a_team_worktree');
    expect(existsSync(outside)).toBe(true);

    // worktreesDir given through a link still matches the real worktree.
    const linkedDir = path.join(path.dirname(repo), 'linked worktrees');
    await fs.symlink(worktreesDir, linkedDir, type);
    await fs.rm(toRepo);
    await fs.rm(toOutside);
    const viaLink = path.join(linkedDir, path.basename(team.root));
    await removeTeamWorktree({ git: { ...team.git, root: viaLink }, worktreesDir: linkedDir });
    expect(existsSync(team.root)).toBe(false);
  });

  it.runIf(isWindows)('accepts a different drive letter case', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'case', shortId: 'dc', worktreesDir });
    const flip = (p: string) => (p[0] === p[0]!.toUpperCase() ? p[0]!.toLowerCase() : p[0]!.toUpperCase()) + p.slice(1);
    await removeTeamWorktree({ git: { root: flip(team.git.root), gitDir: flip(team.git.gitDir), commonDir: flip(team.git.commonDir) }, worktreesDir: flip(worktreesDir) });
    expect(existsSync(team.root)).toBe(false);
  });

  it.runIf(isWindows)('refuses while another program has a file open, leaving everything in place', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const team = await createTeamWorktree({ projectPath: repo, teamName: 'locked', shortId: 'lk', worktreesDir });
    await fs.mkdir(path.join(team.root, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(team.root, 'node_modules', 'held.bin'), 'x');
    const held = path.join(team.root, 'packages', 'app ü', 'index.ts');

    // Another process holds a file open without sharing delete access, as editors and virus scanners do.
    const child: ChildProcess = spawn(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        `$f = [System.IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $f.Close()`,
      ],
      { env: { ...process.env, HELD_FILE: held }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (d: Buffer) => d.toString().includes('ready') && resolve());
        child.on('exit', () => reject(new Error('holder exited')));
      });
      await expectCode(removeTeamWorktree({ git: team.git, worktreesDir }), 'files_locked');
      // Nothing was deleted, not even ignored files.
      expect(existsSync(path.join(team.root, 'README.md'))).toBe(true);
      expect(existsSync(path.join(team.root, 'node_modules', 'held.bin'))).toBe(true);
      expect(worktreeCount(repo)).toBe(2);
      expect((await getTeamWorktreeStatus(team.git)).clean).toBe(true);
    } finally {
      child.stdin!.end('\n');
      await new Promise((r) => child.once('exit', r));
    }

    await removeTeamWorktree({ git: team.git, worktreesDir });
    expect(existsSync(team.root)).toBe(false);
  });

  it('removes several teams at the same moment', async () => {
    const { repo, worktreesDir } = await makeRepo();
    const teams = await Promise.all(
      Array.from({ length: 5 }, (_, i) => createTeamWorktree({ projectPath: repo, teamName: 'p', shortId: `p${i}`, worktreesDir })),
    );
    await Promise.all(teams.map((t) => removeTeamWorktree({ git: t.git, worktreesDir })));
    expect(worktreeCount(repo)).toBe(1);
    for (const t of teams) expect(branchExists(repo, t.branch)).toBe(true);
  });
});
