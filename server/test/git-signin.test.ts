// A remote that needs a sign-in must never make the hub wait on a window or a prompt. These tests
// use a local server that always answers 401 and a fake credential helper set in a throwaway
// global config (system config off), so no real sign-in window can open.
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { gitNetworkLimit, fetchBotCommit, pushTeamCommit, TeamSharingError } from '../src/teams/sharing.js';
import { createTeamWorktree, looksLikeMissingSignIn, nonInteractiveGitEnv, notSignedInMessage } from '../src/teams/worktrees.js';
import type { AfkSession, Approval } from '../src/types.js';
import { createRoom, startTestApp, until, type TestApp } from './helpers.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const saved: Record<string, string | undefined> = {};
let base: string;
let helperLog: string;
let giveFile: string;
let server: Server;
let hanging: Server;
let url: string;
let hangUrl: string;
const requests: { auth: string | undefined; path: string }[] = [];

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-signin-'));
  helperLog = path.join(base, 'helper.log');
  giveFile = path.join(base, 'give-credentials');
  const helper = path.join(base, 'helper.cjs');
  // The fake helper records how it was called and the prompt settings it inherited. It gives
  // credentials only while give-credentials exists.
  writeFileSync(
    helper,
    `const fs = require('fs');
const op = process.argv[2];
const e = process.env;
fs.appendFileSync(${JSON.stringify(helperLog)}, JSON.stringify({ op, GCM_INTERACTIVE: e.GCM_INTERACTIVE, GIT_TERMINAL_PROMPT: e.GIT_TERMINAL_PROMPT, GIT_ASKPASS: e.GIT_ASKPASS, SSH_ASKPASS: e.SSH_ASKPASS, GIT_SSH_COMMAND: e.GIT_SSH_COMMAND }) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  if (op === 'get' && fs.existsSync(${JSON.stringify(giveFile)})) process.stdout.write('username=fake\\npassword=fake\\n');
});
`,
  );
  const config = path.join(base, 'gitconfig');
  // An empty helper value clears any helper set before it; then only the fake one runs.
  writeFileSync(config, `[credential]\n\thelper =\n\thelper = !node ${helper.replace(/\\/g, '/')}\n[user]\n\tname = Owner\n\temail = owner@example.com\n`);
  for (const [key, value] of Object.entries({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  server = createServer((req: IncomingMessage, res) => {
    requests.push({ auth: req.headers.authorization, path: req.url ?? '' });
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"', 'content-type': 'text/plain' }).end('sign in');
  });
  // Accepts connections and never answers, for the time limit.
  hanging = createServer(() => {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => hanging.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/owner/repo.git`;
  hangUrl = `http://127.0.0.1:${(hanging.address() as { port: number }).port}/owner/repo.git`;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  server.closeAllConnections();
  hanging.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => hanging.close(() => r()));
  await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
});

let t: TestApp | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
  gitNetworkLimit.ms = 120_000;
  requests.length = 0;
  if (existsSync(giveFile)) await fs.rm(giveFile);
  if (existsSync(helperLog)) await fs.rm(helperLog);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

let n = 0;
/** A project whose origin is the given address, and a team worktree with one new commit. */
async function project(remote: string) {
  const dir = path.join(base, `p${++n}`);
  await fs.mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), '# P\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', remote);
  const wt = await createTeamWorktree({ projectPath: dir, teamName: 'signin', shortId: `s${n}`, worktreesDir: path.join(base, `wt${n}`) });
  writeFileSync(path.join(wt.root, 'a.txt'), 'a\n');
  git(wt.root, 'add', '.');
  git(wt.root, 'commit', '-q', '-m', 'work');
  return { dir, wt, commit: git(wt.root, 'rev-parse', 'HEAD').trim() };
}

function helperCalls(): Record<string, string | undefined>[] {
  return existsSync(helperLog) ? readFileSync(helperLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
}

describe('Git never waits for a sign-in', () => {
  it('sets the no-prompt settings and keeps the credential helper', () => {
    const env = nonInteractiveGitEnv({ PATH: 'x' });
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' });
    // The owner's own SSH command is kept.
    expect(nonInteractiveGitEnv({ GIT_SSH_COMMAND: 'my-ssh' }).GIT_SSH_COMMAND).toBe('my-ssh');
    expect(looksLikeMissingSignIn("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe(true);
    expect(looksLikeMissingSignIn('git@github.com: Permission denied (publickey).')).toBe(true);
    expect(looksLikeMissingSignIn('fatal: repository not found')).toBe(false);
    expect(notSignedInMessage('git@github.com:o/r.git', 'nothing was pushed')).toContain('Git is not signed in to github.com, so nothing was pushed.');
  });

  it('a push with credentials the server refuses fails at once, in plain words', async () => {
    const { wt, commit } = await project(url);
    writeFileSync(giveFile, '');
    const started = Date.now();
    const err = await pushTeamCommit({ git: wt.git, remote: 'origin', branch: wt.branch, commit, requireGitHub: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TeamSharingError);
    expect((err as TeamSharingError).code).toBe('not_signed_in');
    expect((err as TeamSharingError).message).toContain(`Git is not signed in to ${new URL(url).host}, so the hub could not read the remote.`);
    expect((err as TeamSharingError).message).toContain('`gh auth login` and then `gh auth setup-git`');
    expect(Date.now() - started).toBeLessThan(30_000);
    // The helper was asked (so a stored sign-in would work), with every prompt turned off.
    const calls = helperCalls();
    expect(calls.some((c) => c.op === 'get')).toBe(true);
    for (const c of calls) expect(c).toMatchObject({ GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' });
    expect(requests.some((r) => r.auth === `Basic ${Buffer.from('fake:fake').toString('base64')}`)).toBe(true);
  });

  it('a fetch with no stored sign-in fails at once instead of prompting', async () => {
    const { wt } = await project(url);
    const err = await fetchBotCommit({ git: wt.git, remote: 'origin', branch: 'grokbot/bot/x', commit: 'a'.repeat(40), requireGitHub: false, store: path.join(base, 'store') }).catch((e: unknown) => e);
    expect((err as TeamSharingError).code).toBe('not_signed_in');
    expect((err as TeamSharingError).message).toContain(`Git is not signed in to ${new URL(url).host}`);
    expect(helperCalls().some((c) => c.op === 'get')).toBe(true);
    expect(requests.every((r) => r.auth === undefined)).toBe(true);
  });

  it('a remote that never answers is stopped at the time limit', async () => {
    const { wt, commit } = await project(hangUrl);
    gitNetworkLimit.ms = 3_000;
    const err = await pushTeamCommit({ git: wt.git, remote: 'origin', branch: wt.branch, commit, requireGitHub: false }).catch((e: unknown) => e);
    expect((err as TeamSharingError).code).toBe('timeout');
    expect((err as TeamSharingError).message).toContain('took longer than 3 seconds to reach the remote');
  });

  it('in an AFK session, a push that is not signed in is recorded and the session carries on', async () => {
    t = await startTestApp({ allowNonGitHubRemotes: true });
    const dir = path.join(base, `afk${++n}`);
    await fs.mkdir(dir);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), '# P\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'remote', 'add', 'origin', url);
    const room = await createRoom(t, { name: 'R', projectPath: dir, access: 'edit', shareToGitHub: true, agentIds: ['mock-a'] });
    const s = (await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', publish: 'team-branches' })).body;
    const wt = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id)?.cwd);
    writeFileSync(path.join(wt, 'notes.txt'), 'x\n');
    const c = new Client({ name: 'tester', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${t.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t.app.hub.issueTurnToken('mock-a', room.id)}` } } }));
    clients.push(c);
    const r = (await c.callTool({ name: 'share_branch', arguments: { message: 'notes' } })) as { content: { text: string }[] };
    const a = JSON.parse(r.content[0]!.text) as Approval;
    expect(a.status).toBe('failed');
    expect(a.note).toContain('Git is not signed in to');
    expect((await t.api<AfkSession[]>('GET', `/api/rooms/${room.id}/afk`)).body[0]!.status).toBe('running');
    const fin = (await c.callTool({ name: 'finish_afk', arguments: { report: 'done' } })) as { content: { text: string }[] };
    const done = JSON.parse(fin.content[0]!.text) as AfkSession;
    expect(done.id).toBe(s.id);
    const work = done.hubReport!.sections.find((x) => x.kind === 'work')!.entries;
    expect(work[0]!.text).toMatch(new RegExp(`^A push in room ${room.id} at .* failed because Git is not signed in to the remote's host\\..*gh auth login, then gh auth setup-git.*the session carried on\\.$`));
    expect(work[0]!.quote).toBeNull();
  });
});
