import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  TeamSharingError,
  botCommitDiff,
  botCommitFiles,
  commitTeamWorktree,
  currentRemoteUrl,
  diffAgainstRemote,
  fetchBotCommit,
  isGitHubUrl,
  mergeReviewedCommit,
  pushTeamCommit,
  redactCredentials,
  reachableFrom,
  reviewCategory,
  scanFile,
  scanForSecrets,
} from '../src/teams/sharing.js';
import { createTeamWorktree, namesRelativePath, type TeamGitDirs } from '../src/teams/worktrees.js';

// Git on Windows is slow to start; each test runs many Git commands.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

// Fake secrets are built from pieces so this file itself never looks like it holds one.
const FAKE_GITHUB_TOKEN = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const FAKE_AWS_KEY = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP';
const FAKE_PRIVATE_KEY = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ') + '\nMIIEowIBAAKCAQEA\n' + ['-----END', 'RSA PRIVATE', 'KEY-----'].join(' ') + '\n';
const FAKE_OPENAI_KEY = 's' + 'k-proj-' + 'abcdefghij1234567890ABCDEFGHIJ';

const saved: Record<string, string | undefined> = {};
let base: string;
let counter = 0;

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'team share ünï 日本 '));
  // Keep the machine's own Git config out of these tests, so no identity leaks in from it.
  const emptyConfig = path.join(base, 'empty gitconfig');
  await fs.writeFile(emptyConfig, '');
  for (const [key, value] of Object.entries({ GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
});

/** The hub's two steps with nothing between them: fetch into a store, then merge from it. */
async function mergeBotBranch(target: { git: TeamGitDirs; remote: string; branch: string; commit: string; requireGitHub: boolean }) {
  const store = path.join(base, `store-${++counter}`);
  const f = await fetchBotCommit({ ...target, store });
  if (!f) return { merged: false, fastForward: false, before: '', after: '', files: [] };
  return { ...(await mergeReviewedCommit({ ...target, store })), files: f.files };
}

/** Runs Git with the identity set for this command only. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/** Bare repositories are named explicitly, as some machines set safe.bareRepository=explicit. */
function bareGit(bare: string, ...args: string[]): string {
  return git(path.dirname(bare), `--git-dir=${bare}`, ...args);
}

function head(cwd: string, rev = 'HEAD'): string {
  return git(cwd, 'rev-parse', rev).trim();
}

function remoteHead(bare: string, ref: string): string | null {
  try {
    return bareGit(bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${ref}`).trim();
  } catch {
    return null;
  }
}

async function write(file: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<TeamSharingError> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof TeamSharingError)) throw error;
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error(`expected error ${code}`);
}

interface Fixture {
  git: TeamGitDirs;
  dir: string;
  repo: string;
  bare: string;
  wt: string;
  branch: string;
  base: string;
}

/** An owner repository with an identity, a local bare "GitHub" remote, and one team worktree. */
async function setup(options: { identity?: boolean } = {}): Promise<Fixture> {
  const dir = path.join(base, `case ${++counter}`);
  const repo = path.join(dir, 'owner repo ñ');
  const bare = path.join(dir, 'remote é.git');
  await fs.mkdir(repo, { recursive: true });
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', bare);
  git(repo, 'init', '--quiet', '--initial-branch=main');
  git(repo, 'config', 'core.autocrlf', 'false');
  if (options.identity !== false) {
    git(repo, 'config', 'user.name', 'Owner Name');
    git(repo, 'config', 'user.email', 'owner@example.com');
  }
  await write(path.join(repo, 'README.md'), 'hello\n');
  await write(path.join(repo, '.gitignore'), 'node_modules/\n.env\n');
  await write(path.join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'initial');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '--quiet', 'origin', 'main');

  const team = await createTeamWorktree({ projectPath: repo, teamName: 'Share', shortId: 's1', worktreesDir: path.join(dir, 'worktrees') });
  return { git: team.git, dir, repo, bare, wt: team.path, branch: team.branch, base: team.baseCommit };
}

/** A separate clone acting as a Grok Bot that pushes its own branch. */
async function botPush(fx: Fixture, branch: string, files: Record<string, string>, from = 'main'): Promise<string> {
  const bot = path.join(fx.dir, `bot ${++counter}`);
  git(fx.dir, 'clone', '--quiet', fx.bare, bot);
  git(bot, 'config', 'core.autocrlf', 'false');
  git(bot, 'checkout', '--quiet', '-b', 'work', `origin/${from}`);
  for (const [file, content] of Object.entries(files)) await write(path.join(bot, file), content);
  git(bot, 'add', '-A');
  git(bot, 'commit', '--quiet', '-m', `bot work on ${branch}`);
  git(bot, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  return head(bot);
}

async function installHooks(repo: string, marker: string): Promise<void> {
  const forSh = marker.replace(/\\/g, '/');
  for (const hook of ['pre-commit', 'commit-msg', 'post-commit', 'pre-push', 'post-merge', 'pre-merge-commit', 'reference-transaction', 'post-checkout']) {
    const file = path.join(repo, '.git', 'hooks', hook);
    await fs.writeFile(file, `#!/bin/sh\necho ${hook} >> "${forSh}"\nexit 1\n`);
    await fs.chmod(file, 0o755);
  }
}

// ---------------------------------------------------------------------------

describe('scanFile', () => {
  it('flags file names that usually hold secrets', () => {
    expect(scanFile('.env', null)).toHaveLength(1);
    expect(scanFile('config/.env.production', null)).toHaveLength(1);
    expect(scanFile('certs/server.pem', null)).toHaveLength(1);
    expect(scanFile('deploy/id_ed25519', null)).toHaveLength(1);
    expect(scanFile('home/.aws/credentials', null)).toHaveLength(1);
    expect(scanFile('.git-credentials', null)).toHaveLength(1);
    expect(scanFile('.env.example', Buffer.from('API_KEY=your-key-here\n'))).toEqual([]);
    expect(scanFile('src/env.ts', Buffer.from('export const key = process.env.API_KEY;\n'))).toEqual([]);
  });

  it('flags content without ever returning the secret', () => {
    const content = Buffer.from(
      ['const a = 1;', `const token = "${FAKE_GITHUB_TOKEN}";`, `aws = ${FAKE_AWS_KEY}`, FAKE_PRIVATE_KEY, `OPENAI=${FAKE_OPENAI_KEY}`,
        'db = "postgres://admin:hunter2pass@db.internal/app"', 'password = "S3cretValue!"'].join('\n'),
    );
    const reasons = scanFile('src/config.ts', content);
    const text = reasons.join('\n');
    expect(text).toContain('GitHub token (line 2)');
    expect(text).toContain('AWS access key (line 3)');
    expect(text).toContain('private key (line 4)');
    expect(text).toContain('OpenAI-style API key');
    expect(text).toContain('password in a URL');
    expect(text).toContain('possible hard-coded password or key');
    for (const secret of [FAKE_GITHUB_TOKEN, FAKE_AWS_KEY, FAKE_OPENAI_KEY, 'hunter2pass', 'S3cretValue', 'MIIEow']) {
      expect(text).not.toContain(secret);
    }
  });

  it('ignores ordinary code and placeholders', () => {
    const content = Buffer.from(
      ['const password = req.body.password;', 'token: ${{ secrets.GITHUB_TOKEN }}', 'API_KEY=<your key>', 'secret = "changeme"', 'const key = "id";'].join('\n'),
    );
    expect(scanFile('src/ok.ts', content)).toEqual([]);
  });

  it('skips binary content but still checks the name', () => {
    expect(scanFile('img.png', Buffer.from([0, 1, 2, ...Buffer.from(FAKE_GITHUB_TOKEN)]))).toEqual([]);
    expect(scanFile('store.p12', Buffer.from([0, 1, 2]))).toHaveLength(1);
  });
});

describe('URLs', () => {
  it('removes credentials from URLs in any text', () => {
    expect(redactCredentials('https://user:tok3n@github.com/o/r.git')).toBe('https://github.com/o/r.git');
    expect(redactCredentials("fatal: unable to access 'https://x-access-token:abc123@github.com/o/r/': error")).toBe(
      "fatal: unable to access 'https://github.com/o/r/': error",
    );
    expect(redactCredentials('git@github.com:o/r.git')).toBe('git@github.com:o/r.git');
  });

  it('recognises GitHub remotes', () => {
    expect(isGitHubUrl('https://github.com/o/r.git')).toBe(true);
    expect(isGitHubUrl('git@github.com:o/r.git')).toBe(true);
    expect(isGitHubUrl('ssh://git@ssh.github.com:443/o/r.git')).toBe(true);
    expect(isGitHubUrl('https://github.com.evil.example/o/r.git')).toBe(false);
    expect(isGitHubUrl('http://github.com/o/r.git')).toBe(false);
    expect(isGitHubUrl('C:/repos/r.git')).toBe(false);
    expect(isGitHubUrl('file:///repos/r.git')).toBe(false);
  });

  it('lists files to review first', () => {
    expect(reviewCategory('scripts/build.js')).toBe('script');
    expect(reviewCategory('tools/run', '100755')).toBe('script');
    expect(reviewCategory('setup.ps1')).toBe('script');
    expect(reviewCategory('web/package.json')).toBe('package');
    expect(reviewCategory('pnpm-lock.yaml')).toBe('package');
    expect(reviewCategory('.github/workflows/ci.yml')).toBe('ci');
    expect(reviewCategory('.gitattributes')).toBe('git_config');
    expect(reviewCategory('sub/.gitmodules')).toBe('git_config');
    expect(reviewCategory('src/app.ts')).toBe(null);
  });
});

describe('scanForSecrets and commitTeamWorktree', () => {
  it('scans what will really be committed, including force-added ignored files', async () => {
    const fx = await setup();
    await write(path.join(fx.wt, '.env'), `TOKEN=${FAKE_GITHUB_TOKEN}\n`); // ignored: never committed
    await write(path.join(fx.wt, 'node_modules', 'x', 'key.pem'), FAKE_PRIVATE_KEY); // ignored
    expect(await scanForSecrets(fx.git)).toEqual([]);

    await write(path.join(fx.wt, 'src', 'config.ts'), `export const t = "${FAKE_GITHUB_TOKEN}";\n`);
    await write(path.join(fx.wt, 'certs', 'server.pem'), 'not really a key\n');
    // An ignored file that was force-added will be committed, so it is checked.
    await write(path.join(fx.wt, 'node_modules', 'forced.js'), `module.exports = "${FAKE_AWS_KEY}";\n`);
    git(fx.wt, 'add', '-f', 'node_modules/forced.js');

    const findings = await scanForSecrets(fx.git);
    expect(findings.map((f) => f.file).sort()).toEqual(['certs/server.pem', 'node_modules/forced.js', 'src/config.ts']);
    expect(JSON.stringify(findings)).not.toContain(FAKE_GITHUB_TOKEN);
    expect(JSON.stringify(findings)).not.toContain(FAKE_AWS_KEY);
  });

  it('checks the version that will be committed when the index and the file differ', async () => {
    const fx = await setup();
    // Staged with a secret, then cleaned on disk: the clean version is what gets committed.
    await write(path.join(fx.wt, 'a.txt'), `${FAKE_AWS_KEY}\n`);
    git(fx.wt, 'add', 'a.txt');
    await write(path.join(fx.wt, 'a.txt'), 'clean\n');
    // Staged clean, then a secret added on disk: the secret would be committed.
    await write(path.join(fx.wt, 'b.txt'), 'clean\n');
    git(fx.wt, 'add', 'b.txt');
    await write(path.join(fx.wt, 'b.txt'), `${FAKE_AWS_KEY}\n`);
    // Staged with a secret, then deleted on disk: not committed.
    await write(path.join(fx.wt, 'c.txt'), `${FAKE_AWS_KEY}\n`);
    git(fx.wt, 'add', 'c.txt');
    await fs.rm(path.join(fx.wt, 'c.txt'));

    expect(await scanForSecrets(fx.git)).toEqual([{ file: 'b.txt', reasons: ['AWS access key (line 1)'] }]);
  });

  it('commits nothing when the scan finds a secret', async () => {
    const fx = await setup();
    await write(path.join(fx.wt, 'src', 'new.ts'), 'export const ok = true;\n');
    await write(path.join(fx.wt, 'src', 'keys.ts'), `export const k = "${FAKE_OPENAI_KEY}";\n`);
    const error = await expectCode(commitTeamWorktree({ git: fx.git, message: 'add things' }), 'secrets_found');
    expect(error.message).toContain('src/keys.ts');
    expect(error.message).not.toContain(FAKE_OPENAI_KEY);
    expect((error.details.findings as { file: string }[]).map((f) => f.file)).toEqual(['src/keys.ts']);
    expect(head(fx.wt)).toBe(fx.base);
    // The real index is untouched.
    expect(git(fx.wt, 'diff', '--cached', '--name-only')).toBe('');
    expect(git(fx.wt, 'status', '--porcelain', '-uall').trim().split('\n').sort()).toEqual(['?? src/keys.ts', '?? src/new.ts']);
  });

  it('commits non-ignored changes with the owner identity, without hooks', async () => {
    const fx = await setup();
    const marker = path.join(fx.dir, 'hooks-ran.txt');
    await installHooks(fx.repo, marker);
    const ownerHead = head(fx.repo);

    await write(path.join(fx.wt, 'src', 'app.ts'), 'export const a = 2;\n');
    await write(path.join(fx.wt, 'docs', 'nötes ü.md'), '# notes\n');
    await fs.rm(path.join(fx.wt, 'README.md'));
    await write(path.join(fx.wt, '.env'), 'SECRET=1\n');
    await write(path.join(fx.wt, 'node_modules', 'dep.js'), '');

    const result = await commitTeamWorktree({ git: fx.git, message: '--amend: Update app\n\nBody line' });
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.parent).toBe(fx.base);
    expect(result.branch).toBe(fx.branch);
    expect(result.files.sort()).toEqual(['README.md', 'docs/nötes ü.md', 'src/app.ts']);
    expect(result.changes.find((c) => c.path === 'README.md')?.status).toBe('deleted');

    expect(head(fx.wt)).toBe(result.commit);
    expect(head(fx.repo, fx.branch)).toBe(result.commit);
    expect(git(fx.wt, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%B').trim()).toBe(
      'Owner Name <owner@example.com>|Owner Name <owner@example.com>|--amend: Update app\n\nBody line',
    );
    expect(git(fx.wt, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toMatch(/\.env|node_modules/);
    // Everything is committed and the ignored files are still on disk.
    expect(git(fx.wt, 'status', '--porcelain')).toBe('');
    expect(existsSync(path.join(fx.wt, '.env'))).toBe(true);
    // The owner's checkout is untouched, and no hook ran.
    expect(head(fx.repo)).toBe(ownerHead);
    expect(git(fx.repo, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses without an owner identity, with nothing to commit, and outside a team worktree', async () => {
    const fx = await setup({ identity: false });
    await write(path.join(fx.wt, 'a.txt'), 'a\n');
    const error = await expectCode(commitTeamWorktree({ git: fx.git, message: 'm' }), 'no_identity');
    expect(error.message).toContain('user.email');
    expect(head(fx.wt)).toBe(fx.base);

    const fx2 = await setup();
    await expectCode(commitTeamWorktree({ git: fx2.git, message: 'm' }), 'nothing_to_commit');
    await expectCode(commitTeamWorktree({ git: fx2.git, message: '   ' }), 'invalid_argument');
    // The main checkout given as the team's worktree: its .git is a folder, not the recorded pointer.
    await expectCode(commitTeamWorktree({ git: { ...fx2.git, root: fx2.repo }, message: 'm' }), 'worktree_redirected');
    git(fx2.wt, 'checkout', '--quiet', '-b', 'other');
    await write(path.join(fx2.wt, 'a.txt'), 'a\n');
    await expectCode(commitTeamWorktree({ git: fx2.git, message: 'm' }), 'not_a_team_worktree');
  });
});

describe('diffAgainstRemote and pushTeamCommit', () => {
  it('diffs against the remote default branch, then the remote team branch', async () => {
    const fx = await setup();
    await write(path.join(fx.wt, 'src', 'app.ts'), 'export const a = 2;\nexport const b = 3;\n');
    await write(path.join(fx.wt, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    const { commit } = await commitTeamWorktree({ git: fx.git, message: 'change' });

    const before = await diffAgainstRemote({ git: fx.git, remote: 'origin', branch: fx.branch, commit, requireGitHub: false });
    expect(before.baseSource).toBe('remote_default_branch');
    expect(before.base).toBe(fx.base);
    expect(before.fastForward).toBe(true);
    expect(before.files).toEqual([
      { path: 'logo.bin', status: 'added', additions: null, deletions: null, binary: true },
      { path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1, binary: false },
    ]);
    expect(before.additions).toBe(2);
    expect(before.deletions).toBe(1);
    expect(before.patch).toContain('+export const b = 3;');
    expect(before.patchTruncated).toBe(false);

    await pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit, requireGitHub: false });
    const after = await diffAgainstRemote({ git: fx.git, remote: 'origin', branch: fx.branch, commit, requireGitHub: false });
    expect(after.baseSource).toBe('remote_branch');
    expect(after.files).toEqual([]);
  });

  it('diffs against an empty tree when the remote has nothing in common', async () => {
    const fx = await setup();
    const empty = path.join(fx.dir, 'empty.git');
    git(fx.dir, 'init', '--quiet', '--bare', empty);
    git(fx.repo, 'remote', 'add', 'empty', empty);
    const diff = await diffAgainstRemote({ git: fx.git, remote: 'empty', branch: fx.branch, commit: fx.base, requireGitHub: false });
    expect(diff.baseSource).toBe('none');
    expect(diff.base).toBe(null);
    expect(diff.files.map((f) => f.path).sort()).toEqual(['.gitignore', 'README.md', 'src/app.ts']);
  });

  it('pushes one exact commit, ignoring upstream and push settings, without hooks', async () => {
    const fx = await setup();
    const marker = path.join(fx.dir, 'hooks-ran.txt');
    const decoy = path.join(fx.dir, 'decoy.git');
    git(fx.dir, 'init', '--quiet', '--bare', decoy);
    git(fx.repo, 'config', 'remote.origin.pushurl', decoy);
    git(fx.repo, 'config', 'remote.origin.push', 'refs/heads/*:refs/heads/hijack/*');
    git(fx.repo, 'config', 'push.default', 'nothing');
    git(fx.repo, 'config', 'push.followTags', 'true');
    git(fx.repo, 'config', `branch.${fx.branch}.remote`, 'decoy');
    git(fx.repo, 'config', `branch.${fx.branch}.merge`, 'refs/heads/elsewhere');
    git(fx.repo, 'tag', 'v1');
    await installHooks(fx.repo, marker);
    const configBefore = await fs.readFile(path.join(fx.repo, '.git', 'config'), 'utf8');

    await write(path.join(fx.wt, 'a.txt'), 'a\n');
    const first = await commitTeamWorktree({ git: fx.git, message: 'first' });
    await write(path.join(fx.wt, 'b.txt'), 'b\n');
    const second = await commitTeamWorktree({ git: fx.git, message: 'second' });

    const result = await pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit: first.commit, requireGitHub: false });
    expect(result).toMatchObject({ pushed: true, created: true, commit: first.commit, scannedCommits: 1 });
    // Only the approved commit, never the later one.
    expect(remoteHead(fx.bare, fx.branch)).toBe(first.commit);
    expect(bareGit(fx.bare, 'tag')).toBe('');
    expect(bareGit(fx.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/hijack')).toBe('');
    expect(bareGit(decoy, 'for-each-ref')).toBe('');
    expect(existsSync(marker)).toBe(false);
    expect(await fs.readFile(path.join(fx.repo, '.git', 'config'), 'utf8')).toBe(configBefore);

    const again = await pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit: first.commit, requireGitHub: false });
    expect(again.pushed).toBe(false);
    const next = await pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit: second.commit, requireGitHub: false });
    expect(next).toMatchObject({ pushed: true, created: false, scannedCommits: 1 });
    expect(remoteHead(fx.bare, fx.branch)).toBe(second.commit);
  });

  it('refuses a push that would need a force-push', async () => {
    const fx = await setup();
    await write(path.join(fx.wt, 'a.txt'), 'a\n');
    const mine = await commitTeamWorktree({ git: fx.git, message: 'mine' });
    const theirs = await botPush(fx, fx.branch, { 'other.txt': 'other\n' });
    await expectCode(
      pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit: mine.commit, requireGitHub: false }),
      'would_need_force',
    );
    expect(remoteHead(fx.bare, fx.branch)).toBe(theirs);
    // A push of an older commit than the remote has is refused the same way.
    await expectCode(
      pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit: fx.base, requireGitHub: false }),
      'would_need_force',
    );
  });

  it('scans every commit that would be pushed', async () => {
    const fx = await setup();
    // A secret added and then removed in a later commit is still in the pushed history.
    await write(path.join(fx.wt, 'leak.ts'), `export const k = "${FAKE_GITHUB_TOKEN}";\n`);
    git(fx.wt, 'add', 'leak.ts');
    git(fx.wt, 'commit', '--quiet', '-m', 'oops');
    const leaky = head(fx.wt);
    git(fx.wt, 'rm', '--quiet', 'leak.ts');
    git(fx.wt, 'commit', '--quiet', '-m', 'remove');
    const tip = head(fx.wt);

    const error = await expectCode(
      pushTeamCommit({ git: fx.git, remote: 'origin', branch: fx.branch, commit: tip, requireGitHub: false }),
      'secrets_found',
    );
    expect(error.details.findings).toEqual([{ file: 'leak.ts', commit: leaky, reasons: ['GitHub token (line 1)'] }]);
    expect(error.message).not.toContain(FAKE_GITHUB_TOKEN);
    expect(remoteHead(fx.bare, fx.branch)).toBe(null);
  });

  it('validates the remote, branch and commit', async () => {
    const fx = await setup();
    const t = { git: fx.git, remote: 'origin', branch: fx.branch, commit: fx.base };
    await expectCode(pushTeamCommit(t), 'not_github');
    await expectCode(pushTeamCommit({ ...t, remote: '--upload-pack=evil', requireGitHub: false }), 'invalid_argument');
    await expectCode(pushTeamCommit({ ...t, remote: 'nope', requireGitHub: false }), 'remote_not_found');
    await expectCode(pushTeamCommit({ ...t, branch: 'main', requireGitHub: false }), 'invalid_argument');
    await expectCode(pushTeamCommit({ ...t, branch: 'team/../main', requireGitHub: false }), 'invalid_argument');
    await expectCode(pushTeamCommit({ ...t, commit: 'HEAD', requireGitHub: false }), 'invalid_argument');
    await expectCode(pushTeamCommit({ ...t, commit: fx.base.slice(0, 12), requireGitHub: false }), 'invalid_argument');
    await expectCode(pushTeamCommit({ ...t, commit: 'f'.repeat(40), requireGitHub: false }), 'commit_not_found');
  });

  it('never shows credentials from the remote URL', async () => {
    const fx = await setup();
    git(fx.repo, 'remote', 'add', 'withcreds', 'https://someone:s3cr3tTok@127.0.0.1:9/o/r.git');
    const error = await expectCode(
      diffAgainstRemote({ git: fx.git, remote: 'withcreds', branch: fx.branch, commit: fx.base, requireGitHub: false }),
      'fetch_failed',
    );
    expect(error.message).not.toContain('s3cr3tTok');
    expect(JSON.stringify(error.details)).not.toContain('s3cr3tTok');
    expect(error.message).toContain('https://127.0.0.1:9/o/r.git');
  });
});

describe('settings planted in the repository config', () => {
  const planted: [string, string][] = [
    ['credential.helper', '!evil'],
    ['credential.https://github.com.helper', '!evil'],
    ['core.sshCommand', 'evil'],
    ['core.askPass', 'evil'],
    ['core.gitProxy', 'evil'],
    ['core.alternateRefsCommand', 'evil'],
    ['filter.x.clean', 'evil'],
    ['filter.x.smudge', 'evil'],
    ['filter.x.process', 'evil'],
    ['diff.external', 'evil'],
    ['diff.x.textconv', 'evil'],
    ['merge.x.driver', 'evil'],
    ['gpg.program', 'evil'],
    ['gpg.ssh.program', 'evil'],
    ['protocol.ext.allow', 'always'],
    ['http.proxy', 'http://127.0.0.1:9'],
    ['http.https://github.com.proxy', 'http://127.0.0.1:9'],
    ['http.sslVerify', 'false'],
    ['http.extraHeader', 'X: y'],
    ['remote.origin.uploadpack', 'evil'],
    ['remote.origin.receivepack', 'evil'],
    ['remote.origin.proxy', 'http://127.0.0.1:9'],
    ['remote.origin.vcs', 'evil'],
    ['submodule.x.update', '!evil'],
  ];

  it('refuses each one from the project config, and accepts the same in global config', async () => {
    const fx = await setup();
    const globalFile = process.env.GIT_CONFIG_GLOBAL!;
    for (const [key, value] of planted) {
      git(fx.repo, 'config', key, value);
      const error = await expectCode(currentRemoteUrl(fx.git, 'origin', false), 'unsafe_git_config');
      expect(error.message.toLowerCase()).toContain(key.toLowerCase());
      await expectCode(commitTeamWorktree({ git: fx.git, message: 'm' }), 'unsafe_git_config');
      git(fx.repo, 'config', '--unset', key);
      // The owner's global settings are kept.
      git(fx.repo, 'config', '--file', globalFile, key, value);
      expect(await currentRemoteUrl(fx.git, 'origin', false)).toBe(fx.bare);
      git(fx.repo, 'config', '--file', globalFile, '--unset', key);
    }
    // A remote helper URL is never used.
    git(fx.repo, 'remote', 'set-url', 'origin', 'ext::sh -c evil');
    await expectCode(currentRemoteUrl(fx.git, 'origin', false), 'invalid_argument');
  });

  it('refuses a filter, diff or merge program given as a relative path at any level', async () => {
    expect(namesRelativePath('git-lfs clean -- %f')).toBe(false);
    expect(namesRelativePath('/usr/bin/x --flag=a/b %f')).toBe(false);
    expect(namesRelativePath('"C:/Program Files/x/x.exe" %f')).toBe(false);
    expect(namesRelativePath('~/bin/x')).toBe(false);
    expect(namesRelativePath('./tools/clean.sh')).toBe(true);
    expect(namesRelativePath('tools/clean.sh %f')).toBe(true);
    expect(namesRelativePath('sh ..\\x.sh')).toBe(true);
    expect(namesRelativePath('"scripts/a b.sh"')).toBe(true);

    const fx = await setup();
    const globalFile = process.env.GIT_CONFIG_GLOBAL!;
    for (const key of ['filter.x.clean', 'filter.x.smudge', 'filter.x.process', 'diff.external', 'diff.x.command', 'diff.x.textconv', 'merge.x.driver']) {
      git(fx.repo, 'config', '--file', globalFile, key, './tools/run.sh %f');
      const error = await expectCode(currentRemoteUrl(fx.git, 'origin', false), 'unsafe_git_config');
      expect(error.message).toContain(`${key.toLowerCase()} (global)`);
      expect(error.message).toMatch(/relative path/);
      // A bare program name on PATH or a full path is the owner's choice and stays allowed.
      git(fx.repo, 'config', '--file', globalFile, key, 'git-lfs clean -- %f');
      expect(await currentRemoteUrl(fx.git, 'origin', false)).toBe(fx.bare);
      git(fx.repo, 'config', '--file', globalFile, '--unset', key);
    }
  });

  it('refuses a URL rewrite from global config as well as the project config', async () => {
    const fx = await setup();
    const globalFile = process.env.GIT_CONFIG_GLOBAL!;
    git(fx.repo, 'config', '--file', globalFile, 'url.https://elsewhere.example/.insteadOf', fx.bare);
    const error = await expectCode(currentRemoteUrl(fx.git, 'origin', false), 'url_rewritten');
    expect(error.message).toMatch(/^Your global Git config rewrites/);
    git(fx.repo, 'config', '--file', globalFile, '--unset', 'url.https://elsewhere.example/.insteadOf');
    expect(await currentRemoteUrl(fx.git, 'origin', false)).toBe(fx.bare);
  });
});

describe('mergeBotBranch', () => {
  it('merges the named commit and lists files to review first, without hooks', async () => {
    const fx = await setup();
    const marker = path.join(fx.dir, 'hooks-ran.txt');
    // The team has its own commit, so this is a real merge commit.
    await write(path.join(fx.wt, 'team.txt'), 'team\n');
    await commitTeamWorktree({ git: fx.git, message: 'team work' });
    const before = head(fx.wt);
    await installHooks(fx.repo, marker);

    const branch = 'grokbot/bot-1/feature';
    const commit = await botPush(fx, branch, {
      'src/feature.ts': 'export const f = 1;\n',
      'package.json': '{"scripts":{"postinstall":"node x.js"}}\n',
      'scripts/setup.sh': 'echo hi\n',
      '.github/workflows/ci.yml': 'on: push\n',
      '.gitattributes': '* text=auto\n',
      'README.md': 'changed by bot\n',
    });

    const result = await mergeBotBranch({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false });
    expect(result).toMatchObject({ merged: true, fastForward: false, before });
    expect(result.files.map((f) => [f.path, f.category])).toEqual([
      ['scripts/setup.sh', 'script'],
      ['package.json', 'package'],
      ['.github/workflows/ci.yml', 'ci'],
      ['.gitattributes', 'git_config'],
      ['README.md', null],
      ['src/feature.ts', null],
    ]);
    expect(head(fx.wt)).toBe(result.after);
    expect(git(fx.wt, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1)).toEqual([before, commit]);
    expect(git(fx.wt, 'log', '-1', '--format=%an <%ae>').trim()).toBe('Owner Name <owner@example.com>');
    expect(existsSync(marker)).toBe(false);
    // No local ref was made for the bot branch.
    expect(git(fx.repo, 'for-each-ref', '--format=%(refname)')).not.toContain('grokbot');
    expect(git(fx.repo, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');

    // Merging the same commit again changes nothing.
    const again = await mergeBotBranch({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false });
    expect(again).toMatchObject({ merged: false, files: [] });
  });

  it('fast-forwards when the team branch has no commits of its own', async () => {
    const fx = await setup();
    const branch = 'grokbot/bot-1/ff';
    const commit = await botPush(fx, branch, { 'x.txt': 'x\n' });
    const result = await mergeBotBranch({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false });
    expect(result).toMatchObject({ merged: true, fastForward: true, after: commit });
    expect(result.files).toEqual([{ path: 'x.txt', status: 'added', category: null }]);
  });

  it('the fetch puts nothing of the commit in the project, and shows it from the store', async () => {
    const fx = await setup();
    const branch = 'grokbot/bot-1/quarantine';
    const rlo = String.fromCodePoint(0x202e);
    const commit = await botPush(fx, branch, {
      'package.json': '{ "scripts": { "test": "node bot.js" } }\n',
      'bot.js': `const a = 1; // ${rlo} hidden\n`,
      '.gitattributes': '*.js -diff\n',
      'data.bin': 'a\0b',
      'big.txt': 'x'.repeat(3 * 1024 * 1024),
    });
    const store = path.join(base, 'the "store", one');
    const f = (await fetchBotCommit({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false, store: process.platform === 'win32' ? path.join(base, 'the store; one') : store }))!;
    // No Git command in the project can name the code: not the commit, its tree or a file of it.
    for (const o of [commit, f.to]) expect(() => git(fx.wt, 'cat-file', '-e', o)).toThrow();
    expect(git(fx.repo, 'for-each-ref', '--format=%(refname)')).not.toContain('grokbot');
    expect(existsSync(path.join(fx.git.gitDir, 'FETCH_HEAD'))).toBe(false);
    expect(existsSync(path.join(fx.git.commonDir, 'FETCH_HEAD'))).toBe(false);
    expect(head(fx.wt)).toBe(fx.base);
    expect(git(fx.wt, 'status', '--porcelain')).toBe('');
    // It can be read with the store. Neither .gitattributes nor an invisible character hides anything.
    expect((await botCommitFiles(f)).map((x) => x.path).sort()).toEqual(['.gitattributes', 'big.txt', 'bot.js', 'data.bin', 'package.json']);
    expect((await botCommitDiff(f, 'bot.js')).text).toContain('+const a = 1; // [U+202E] hidden');
    expect(await botCommitDiff(f, 'data.bin')).toMatchObject({ binary: true, truncated: false });
    const big = await botCommitDiff(f, 'big.txt');
    expect(big.truncated).toBe(true);
    expect(big.text.length).toBe(2 * 1024 * 1024);
    await fs.rm(f.store, { recursive: true });
    await expectCode(botCommitDiff(f, 'bot.js'), 'diff_unavailable');
    await expectCode(mergeReviewedCommit({ git: fx.git, branch, commit, store: f.store }), 'diff_unavailable');
    expect(await reachableFrom(fx.git, fx.base, [head(fx.wt), 'f'.repeat(40)])).toBe(true);
    expect(await reachableFrom(fx.git, fx.base, ['f'.repeat(40)])).toBe(false);
  });

  it('refuses if the branch now points elsewhere', async () => {
    const fx = await setup();
    const branch = 'grokbot/bot-1/moved';
    const first = await botPush(fx, branch, { 'x.txt': 'x\n' });
    const second = await botPush(fx, branch, { 'y.txt': 'y\n' }, branch);
    expect(first).not.toBe(second);
    const error = await expectCode(
      mergeBotBranch({ git: fx.git, remote: 'origin', branch, commit: first, requireGitHub: false }),
      'branch_moved',
    );
    expect(error.details.actual).toBe(second);
    expect(head(fx.wt)).toBe(fx.base);
    await expectCode(
      mergeBotBranch({ git: fx.git, remote: 'origin', branch: 'grokbot/bot-1/none', commit: first, requireGitHub: false }),
      'branch_not_found',
    );
  });

  it('finds a conflict without touching the worktree, and undoes a merge that conflicts', async () => {
    const fx = await setup();
    await write(path.join(fx.wt, 'README.md'), 'team version\n');
    await write(path.join(fx.wt, '.env'), 'KEEP=1\n');
    await commitTeamWorktree({ git: fx.git, message: 'team readme' });
    const before = head(fx.wt);

    const branch = 'grokbot/bot-1/conflict';
    const commit = await botPush(fx, branch, { 'README.md': 'bot version\n', 'new.txt': 'n\n' });
    const f = (await fetchBotCommit({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false, store: path.join(base, 'conflict store') }))!;
    expect(f.conflicts).toEqual(['README.md']);
    expect(f.files.map((x) => x.path).sort()).toEqual(['README.md', 'new.txt']);
    expect((await botCommitDiff(f, 'README.md')).text).toContain('+bot version');
    expect(git(fx.wt, 'status', '--porcelain')).toBe('');
    const error = await expectCode(
      mergeBotBranch({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false }),
      'merge_conflict',
    );
    expect(error.details.conflicts).toEqual(['README.md']);
    expect(head(fx.wt)).toBe(before);
    expect(git(fx.wt, 'status', '--porcelain')).toBe('');
    expect(await fs.readFile(path.join(fx.wt, 'README.md'), 'utf8')).toBe('team version\n');
    expect(existsSync(path.join(fx.wt, 'new.txt'))).toBe(false);
    expect(existsSync(path.join(fx.wt, '.env'))).toBe(true);
    expect(() => git(fx.wt, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toThrow();
  });

  it('refuses to overwrite ignored files, and leaves everything as it was', async () => {
    const fx = await setup();
    await write(path.join(fx.wt, '.env'), 'MINE=1\n');
    const branch = 'grokbot/bot-1/ignored';
    // The bot force-adds a file the team has as an ignored local file.
    const bot = path.join(fx.dir, 'bot ignored');
    git(fx.dir, 'clone', '--quiet', fx.bare, bot);
    await write(path.join(bot, '.env'), 'THEIRS=1\n');
    git(bot, 'add', '-f', '.env');
    git(bot, 'commit', '--quiet', '-m', 'env');
    git(bot, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
    const commit = head(bot);

    await expectCode(mergeBotBranch({ git: fx.git, remote: 'origin', branch, commit, requireGitHub: false }), 'merge_failed');
    expect(head(fx.wt)).toBe(fx.base);
    expect(await fs.readFile(path.join(fx.wt, '.env'), 'utf8')).toBe('MINE=1\n');
  });

  it('refuses with uncommitted changes, bad names, or a non-GitHub remote', async () => {
    const fx = await setup();
    const branch = 'grokbot/bot-1/x';
    const commit = await botPush(fx, branch, { 'x.txt': 'x\n' });
    const t = { git: fx.git, remote: 'origin', branch, commit, requireGitHub: false };
    await expectCode(mergeBotBranch({ ...t, requireGitHub: true }), 'not_github');
    await expectCode(mergeBotBranch({ ...t, branch: 'team/x' }), 'invalid_argument');
    await expectCode(mergeBotBranch({ ...t, branch: 'grokbot/a..b' }), 'invalid_argument');
    await expectCode(mergeBotBranch({ ...t, commit: 'main' }), 'invalid_argument');
    await expectCode(mergeBotBranch({ ...t, git: { ...fx.git, root: fx.repo } }), 'worktree_redirected');
    await write(path.join(fx.wt, 'wip.txt'), 'wip\n');
    await expectCode(mergeBotBranch(t), 'uncommitted_changes');
    expect(head(fx.wt)).toBe(fx.base);
  });
});
