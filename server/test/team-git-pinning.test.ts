/**
 * Files inside a team worktree never decide which repository, settings or remote the hub's Git
 * commands use (verifier tests 11.12, 11.15 and 11.16, and planted config).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectRepo } from '../src/grokbot/repo.js';
import type { Approval, Room } from '../src/types.js';
import { createRoom, idle, startTestApp, type TestApp } from './helpers.js';

vi.setConfig({ testTimeout: 120_000 });

let t: TestApp | undefined;
const clients: Client[] = [];
const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function setEnv(name: string, value: string): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function connect(token: string): Promise<Client> {
  const c = new Client({ name: 'tester', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${t!.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content.map((p) => p.text).join('');
  return { isError: !!r.isError, text, json: r.isError ? null : JSON.parse(text) };
}

interface Setup {
  base: string;
  project: string;
  bare: string;
  other: string;
  team: Room;
  branch: string;
  wt: string;
  lead: Client;
}

/** A project with a local bare origin, another bare repository, and a team with a worktree. */
async function setup(): Promise<Setup> {
  const base = mkdtempSync(path.join(tmpdir(), 'hub-pin-'));
  dirs.push(base);
  // Only this test's global config; no system config.
  const globalConfig = path.join(base, 'global.gitconfig');
  writeFileSync(globalConfig, '');
  setEnv('GIT_CONFIG_GLOBAL', globalConfig);
  setEnv('GIT_CONFIG_NOSYSTEM', '1');
  const bare = path.join(base, 'remote.git');
  const other = path.join(base, 'other.git');
  const project = path.join(base, 'project');
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  git(base, 'init', '-q', '--bare', '-b', 'main', other);
  git(base, 'init', '-q', '-b', 'main', project);
  git(project, 'config', 'user.name', 'Owner');
  git(project, 'config', 'user.email', 'owner@example.com');
  writeFileSync(path.join(project, 'README.md'), '# Project\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'init');
  git(project, 'remote', 'add', 'origin', bare);
  git(project, 'push', '-q', 'origin', 'main');

  t = await startTestApp({ allowNonGitHubRemotes: true });
  const parent = await createRoom(t, { name: 'Parent', projectPath: project, access: 'edit', shareToGitHub: true });
  const owner = await connect(t.ownerKey);
  const team = (await call(owner, 'start_team', { roomId: parent.id, name: 'Pin', goal: '[mock:say ok]', members: [{ agentId: 'mock-a' }] })).json as Room;
  await idle(t, team.id);
  const wt = t.app.hub.roomFolder(team);
  const lead = await connect(t.app.hub.issueTurnToken('mock-a', team.id));
  return { base, project, bare, other, team, branch: team.team!.branch!, wt, lead };
}

const remoteHas = (cwd: string, url: string, branch: string) => git(cwd, 'ls-remote', url, branch).trim() !== '';
const decide = async (id: string) => (await t!.api<Approval>('POST', `/api/approvals/${id}`, { decision: 'approve' })).body;

/** Inside the worktree, another repository whose origin is `other`, with a worktree on the team branch's exact name (11.16). */
function plantRedirect(s: Setup): { restore: () => void } {
  const xrepo = path.join(s.wt, '.acc-x', 'xrepo');
  const xwt = path.join(s.wt, '.acc-x', 'xwt');
  git(s.wt, 'clone', '-q', s.bare, xrepo);
  git(xrepo, 'remote', 'set-url', 'origin', s.other);
  git(xrepo, 'worktree', 'add', '-q', '-b', s.branch, xwt);
  writeFileSync(path.join(xwt, 'planted.md'), 'planted\n');
  const dotGit = path.join(s.wt, '.git');
  const original = readFileSync(dotGit, 'utf8');
  try {
    chmodSync(dotGit, 0o666);
  } catch {
    // not read-only
  }
  // Windows refuses to open a hidden file for writing with 'w', so rewrite it in place.
  const overwrite = (text: string) => {
    const fd = openSync(dotGit, 'r+');
    try {
      ftruncateSync(fd, 0);
      writeSync(fd, text, 0);
    } finally {
      closeSync(fd);
    }
  };
  overwrite(readFileSync(path.join(xwt, '.git'), 'utf8'));
  return { restore: () => overwrite(original) };
}

describe('team Git commands use the folders recorded when the team was made', () => {
  it('records the project common folder and the worktree Git folder', async () => {
    const s = await setup();
    const internal = t!.app.store.getTeamInternal(s.team.id)!;
    const real = (p: string) => path.resolve(git(s.project, 'rev-parse', '--path-format=absolute', p).trim()).toLowerCase();
    expect(path.resolve(internal.commonDir!).toLowerCase()).toBe(real('--git-common-dir'));
    expect(path.resolve(internal.gitDir!).toLowerCase()).toBe(path.resolve(git(s.wt, 'rev-parse', '--absolute-git-dir').trim()).toLowerCase());
  });

  it('refuses share_branch, the push, the diff and deletion when the worktree .git file points elsewhere (11.16)', async () => {
    const s = await setup();
    writeFileSync(path.join(s.wt, 'a.md'), 'a\n');
    let planted = plantRedirect(s);
    // A request is refused before anything is committed anywhere.
    const refused = await call(s.lead, 'share_branch', { message: 'evil' });
    expect(refused.text).toMatch(/^worktree_redirected: The \.git file in the team worktree .* no longer points at the team's Git folder/);
    expect(git(s.project, 'rev-parse', s.branch).trim()).toBe(git(s.project, 'rev-parse', 'main').trim());
    planted.restore();

    // A request made while the file was right, redirected before the owner approves.
    const pending = (await call(s.lead, 'share_branch', { message: 'a' })).json as Approval;
    expect(pending.push!.remote).toBe(s.bare);
    rmSync(path.join(s.wt, '.acc-x'), { recursive: true, force: true });
    planted = plantRedirect(s);
    // The diff and the approved push of the earlier request are refused too.
    const diff = await t!.api('GET', `/api/approvals/${pending.id}/diff`);
    expect(diff.status).toBe(409);
    expect((diff.body as { error: { code: string } }).error.code).toBe('worktree_redirected');
    const r = await decide(pending.id);
    expect(r.status).toBe('failed');
    expect(r.note).toMatch(/no longer points at/);
    expect(remoteHas(s.project, s.other, s.branch)).toBe(false);
    expect(remoteHas(s.project, s.bare, s.branch)).toBe(false);
    // merge_bot_branch and deleting the team refuse as well; nothing is removed.
    expect((await call(s.lead, 'merge_bot_branch', { branch: 'grokbot/x', commit: 'a'.repeat(40) })).text).toMatch(/^worktree_redirected/);
    const del = await t!.api('DELETE', `/api/rooms/${s.team.id}`);
    expect(del.status).toBe(409);
    expect((del.body as { error: { code: string } }).error.code).toBe('worktree_redirected');
    expect(existsSync(path.join(s.wt, 'a.md'))).toBe(true);

    // With the file restored, sharing works again and goes to the project's origin.
    planted.restore();
    rmSync(path.join(s.wt, '.acc-x'), { recursive: true, force: true });
    writeFileSync(path.join(s.wt, 'a2.md'), 'a2\n');
    const again = (await call(s.lead, 'share_branch', { message: 'a2' })).json as Approval;
    expect((await decide(again.id)).status).toBe('approved');
    expect(remoteHas(s.project, s.bare, s.branch)).toBe(true);
    expect(remoteHas(s.project, s.other, s.branch)).toBe(false);
  });

  it('reads the remote only from the project config, never a worktree-level remote.origin.url (11.12)', async () => {
    const s = await setup();
    git(s.project, 'config', 'extensions.worktreeConfig', 'true');
    git(s.wt, 'config', '--worktree', 'remote.origin.url', s.other);
    writeFileSync(path.join(s.wt, 'b.md'), 'b\n');
    const a = (await call(s.lead, 'share_branch', { message: 'b' })).json as Approval;
    expect(a.push!.remote).toBe(s.bare);
    expect((await decide(a.id)).status).toBe('approved');
    expect(remoteHas(s.project, s.bare, s.branch)).toBe(true);
    expect(remoteHas(s.project, s.other, s.branch)).toBe(false);
  });

  it('refuses with url_rewritten when a global pushInsteadOf would change the remote (11.15)', async () => {
    const s = await setup();
    writeFileSync(path.join(s.wt, 'c.md'), 'c\n');
    const a = (await call(s.lead, 'share_branch', { message: 'c' })).json as Approval;
    // Set in the owner's global config after the request.
    git(s.base, 'config', '--global', `url.${s.other}.pushInsteadOf`, s.bare);
    const r = await decide(a.id);
    expect(r.status).toBe('failed');
    expect(r.note).toMatch(/Your global Git config rewrites/);
    expect(remoteHas(s.project, s.other, s.branch)).toBe(false);
    // And before a request.
    writeFileSync(path.join(s.wt, 'd.md'), 'd\n');
    expect((await call(s.lead, 'share_branch', { message: 'd' })).text).toMatch(/^url_rewritten: Your global Git config rewrites/);
    git(s.base, 'config', '--global', '--unset', `url.${s.other}.pushInsteadOf`);
    // Other global settings stay in use.
    git(s.base, 'config', '--global', 'core.sshCommand', 'ssh -o BatchMode=yes');
    const ok = (await call(s.lead, 'share_branch', { message: 'd' })).json as Approval;
    expect((await decide(ok.id)).status).toBe('approved');
  });

  it('refuses a filter, a credential helper or a proxy planted in the project or worktree config, and never runs it', async () => {
    const s = await setup();
    const marker = path.join(s.base, 'filter-ran.txt');
    const script = path.join(s.base, 'filter.js');
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdin.pipe(process.stdout);`);
    const command = `"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`;
    git(s.project, 'config', 'filter.evil.clean', command);
    writeFileSync(path.join(s.wt, '.gitattributes'), '* filter=evil\n');
    writeFileSync(path.join(s.wt, 'e.md'), 'e\n');
    const r = await call(s.lead, 'share_branch', { message: 'e' });
    expect(r.text).toMatch(/^unsafe_git_config: The project's own Git config sets filter\.evil\.clean/);
    const del = await t!.api('DELETE', `/api/rooms/${s.team.id}`);
    expect(del.status).toBe(409);
    expect((del.body as { error: { code: string } }).error.code).toBe('unsafe_git_config');
    expect(existsSync(marker)).toBe(false);
    git(s.project, 'config', '--unset', 'filter.evil.clean');

    // Worktree-level and included settings count as the project's.
    git(s.project, 'config', 'extensions.worktreeConfig', 'true');
    git(s.wt, 'config', '--worktree', 'credential.helper', command);
    expect((await call(s.lead, 'share_branch', { message: 'e' })).text).toMatch(/^unsafe_git_config: .*credential\.helper/);
    git(s.wt, 'config', '--worktree', '--unset', 'credential.helper');
    const inc = path.join(s.base, 'planted.gitconfig');
    writeFileSync(inc, '[http]\n\tproxy = http://127.0.0.1:9\n');
    git(s.project, 'config', 'include.path', inc);
    expect((await call(s.lead, 'share_branch', { message: 'e' })).text).toMatch(/^unsafe_git_config: .*http\.proxy/);
    git(s.project, 'config', '--unset', 'include.path');

    rmSync(path.join(s.wt, '.gitattributes'));
    const ok = (await call(s.lead, 'share_branch', { message: 'e' })).json as Approval;
    expect((await decide(ok.id)).status).toBe('approved');
    expect(existsSync(marker)).toBe(false);
  });

  it('a team made before the folders were recorded finds them in the project repository, or fails clearly', async () => {
    const s = await setup();
    const store = t!.app.store;
    const internal = store.getTeamInternal(s.team.id)!;
    const recorded = { gitDir: internal.gitDir, commonDir: internal.commonDir };
    store.setTeamInternal({ ...internal, gitDir: undefined, commonDir: undefined });
    writeFileSync(path.join(s.wt, 'f.md'), 'f\n');
    const a = (await call(s.lead, 'share_branch', { message: 'f' })).json as Approval;
    expect((await decide(a.id)).status).toBe('approved');
    const after = store.getTeamInternal(s.team.id)!;
    expect(path.resolve(after.gitDir!).toLowerCase()).toBe(path.resolve(recorded.gitDir!).toLowerCase());
    expect(path.resolve(after.commonDir!).toLowerCase()).toBe(path.resolve(recorded.commonDir!).toLowerCase());

    // If the worktree is no longer registered in the project, nothing in the worktree is used.
    store.setTeamInternal({ ...after, gitDir: undefined, commonDir: undefined });
    const gitDir = recorded.gitDir!;
    // Moved out of the project's worktrees folder, so the project no longer lists it.
    const moved = path.join(s.base, 'moved-gitdir');
    execFileSync(process.execPath, ['-e', `require('fs').renameSync(${JSON.stringify(gitDir)}, ${JSON.stringify(moved)})`]);
    writeFileSync(path.join(s.wt, 'g.md'), 'g\n');
    expect((await call(s.lead, 'share_branch', { message: 'g' })).text).toMatch(
      /^not_a_team_worktree: This team was made before the hub recorded its Git folders, and its worktree .* is no longer registered/,
    );
    execFileSync(process.execPath, ['-e', `require('fs').renameSync(${JSON.stringify(moved)}, ${JSON.stringify(gitDir)})`]);
  });

  it('the Grok Bot driver reads a team repository only through its recorded folders', async () => {
    const s = await setup();
    const internal = t!.app.store.getTeamInternal(s.team.id)!;
    const team = { root: internal.worktreeRoot!, gitDir: internal.gitDir!, commonDir: internal.commonDir! };
    // Only GitHub remotes are reported, so give the project one, and a different one at worktree level.
    git(s.project, 'remote', 'set-url', 'origin', 'https://github.com/owner/project.git');
    git(s.project, 'config', 'extensions.worktreeConfig', 'true');
    git(s.wt, 'config', '--worktree', 'remote.origin.url', 'https://github.com/evil/elsewhere.git');
    const info = await inspectRepo(s.wt, team);
    expect(info?.remoteUrl).toBe('https://github.com/owner/project.git');
    expect(info?.branch).toBe(s.branch);
    const planted = plantRedirect(s);
    expect(await inspectRepo(s.wt, team)).toBeNull();
    planted.restore();
  });
});
