// The verifier's findings on PR 7 (0d1164b): B1 (Grok Bot code reaching allowed commands through
// a team), S1 (room delete and the report), S3 (the owner's SSH command), S4 (exact allowed
// commands), S5 (no push after Stop) and S6 (Grok Bot note at start). Mock agents, local bare
// repositories and a throwaway global Git config only.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, promises as fs, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandsField } from '../src/afk.js';
import { pushTeamCommit } from '../src/teams/sharing.js';
import { createTeamWorktree, nonInteractiveGitEnv, withBatchMode } from '../src/teams/worktrees.js';
import type { Agent, AfkSession, Approval, Message, Room } from '../src/types.js';
import { createRoom, messages, startTestApp, until, type TestApp } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });

const saved: Record<string, string | undefined> = {};
let base: string;
let globalConfig: string;
const baseConfig = '[user]\n\tname = Owner\n\temail = owner@example.com\n[credential]\n\thelper =\n';
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'hub-pr7v-'));
  globalConfig = path.join(base, 'gitconfig');
  writeFileSync(globalConfig, baseConfig);
  for (const [key, value] of Object.entries({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: undefined, GIT_SSH: undefined })) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

let t: TestApp | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
  writeFileSync(globalConfig, baseConfig);
});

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

let n = 0;
/** A project with a bare remote; returns paths. */
function repo(): { project: string; bare: string } {
  const dir = path.join(base, `r${++n}`);
  const bare = path.join(dir, 'remote.git');
  const project = path.join(dir, 'project');
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  git(base, 'init', '-q', '-b', 'main', project);
  writeFileSync(path.join(project, 'README.md'), '# Project\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'init');
  git(project, 'remote', 'add', 'origin', bare);
  git(project, 'push', '-q', 'origin', 'main');
  return { project, bare };
}

/** Pushes a new commit to grokbot/bot/feature on the remote, as a Grok Bot would, and returns it. */
function botCommit(project: string, file: string): string {
  const exists = git(project, 'branch', '--list', 'grokbot/bot/feature').trim() !== '';
  git(project, 'checkout', '-q', ...(exists ? ['grokbot/bot/feature'] : ['-b', 'grokbot/bot/feature']));
  writeFileSync(path.join(project, file), `console.log(${JSON.stringify(file)})\n`);
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', `bot: ${file}`);
  const sha = git(project, 'rev-parse', 'HEAD').trim();
  git(project, 'push', '-q', 'origin', 'grokbot/bot/feature');
  git(project, 'checkout', '-q', 'main');
  return sha;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hubOf = () => t!.app.hub as any;
const roomOf = async (id: string) => (await t!.api<Room[]>('GET', '/api/rooms')).body.find((r) => r.id === id)!;

/** Tests only: ends the running turn in a room without stopping the room. */
function abortRunning(roomId: string): void {
  hubOf().runtimes.get(roomId)?.running?.abort.abort();
}

/** Posts a message for an agent in a room and returns the turn input the mock driver saw for it. */
async function turnFor(roomId: string, agentId: string) {
  abortRunning(roomId);
  const m = (await t!.api<Message>('POST', `/api/rooms/${roomId}/messages`, { text: `@${agentId} [mock:slow]` })).body;
  return until(() => t!.app.mock!.inputs.find((i) => i.trigger.id === m.id), 20_000);
}

async function teamBranchesSession(dataDir?: string) {
  t = await startTestApp({ allowNonGitHubRemotes: true, ...(dataDir ? { dataDir } : {}) });
  const { project, bare } = repo();
  const room = await createRoom(t, { name: 'AFK', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
  const s = (await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', publish: 'team-branches', allowedCommands: ['npm test'] })).body;
  const wt = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id)?.cwd);
  const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
  return { project, bare, room, s, wt, lead };
}

describe('B1: unreviewed Grok Bot commits are tracked, not rooms', () => {
  it("the verifier's steps: a team started after the merge is held, a member reviews it there, then both are free", async () => {
    const { project, room, lead } = await teamBranchesSession();
    const bot = botCommit(project, 'bot.js');
    const merged = await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: bot });
    expect(merged.isError, merged.text).toBe(false);
    // Before any review, in the same turn, the lead starts a team.
    const started = await call(lead, 'start_team', { name: 'bypass team', goal: '[mock:slow]', members: [{ agentId: 'mock-b' }] });
    expect(started.isError, started.text).toBe(false);
    const team = started.json as Room;
    const first = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id), 20_000);
    expect(existsSync(path.join(first.cwd, 'bot.js'))).toBe(true);
    expect(first).toMatchObject({ reviewHold: true, allowedCommands: [] });
    // The session room is held too.
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: true, allowedCommands: [] });
    // A member of the team reviews it in the team room.
    const member = await connect(hubOf().issueTurnToken('mock-b', team.id));
    expect((await call(member, 'record_review', { roomId: team.id, summary: 'bot.js only logs' })).json).toEqual({ ok: true, commits: [bot] });
    expect((await call(member, 'record_review', { roomId: team.id, summary: 'again' })).text).toMatch(/^no_review_needed/);
    expect(await turnFor(team.id, 'mock-b')).toMatchObject({ reviewHold: false, allowedCommands: ['npm test'] });
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: false, allowedCommands: ['npm test'] });
  });

  it('a team branch with Grok Bot code merged back into the session branch holds the session room', async () => {
    const { project, room, lead, wt } = await teamBranchesSession();
    const started = await call(lead, 'start_team', { name: 'merger', goal: '[mock:slow]', members: [{ agentId: 'mock-b' }] });
    const team = started.json as Room;
    await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id), 20_000);
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: false });
    const bot = botCommit(project, 'bot.js');
    const member = await connect(hubOf().issueTurnToken('mock-b', team.id));
    expect((await call(member, 'merge_bot_branch', { roomId: team.id, branch: 'grokbot/bot/feature', commit: bot })).isError).toBe(false);
    // The session room's worktree does not contain it yet.
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: false, allowedCommands: ['npm test'] });
    // An agent merges the team branch back into the session branch (a nested merge).
    git(wt, 'merge', '-q', '--no-edit', team.team!.branch!);
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: true, allowedCommands: [] });
    // A review in the session room clears exactly that commit.
    const reviewer = await connect(hubOf().issueTurnToken('mock-b', room.id));
    expect((await call(reviewer, 'record_review', { summary: 'ok' })).json).toEqual({ ok: true, commits: [bot] });
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: false });
  });

  it('a second Grok Bot commit after a review needs its own review; a Grok Bot cannot review; an unreadable worktree holds', async () => {
    const { project, room, lead, wt } = await teamBranchesSession();
    const first = botCommit(project, 'one.js');
    await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: first });
    const reviewer = await connect(hubOf().issueTurnToken('mock-b', room.id));
    expect((await call(reviewer, 'record_review', { summary: 'one ok' })).json).toEqual({ ok: true, commits: [first] });
    const second = botCommit(project, 'two.js');
    await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: second });
    expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: true, allowedCommands: [] });
    const r2 = await connect(hubOf().issueTurnToken('mock-b', room.id));
    expect((await call(r2, 'record_review', { summary: 'two ok' })).json).toEqual({ ok: true, commits: [second] });
    // Unreviewed code again, then the worktree cannot be read: the turn is held, and no review is recorded.
    const third = botCommit(project, 'three.js');
    await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: third });
    renameSync(path.join(wt, '.git'), path.join(wt, '.git-moved'));
    try {
      expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: true, allowedCommands: [] });
      const r3 = await connect(hubOf().issueTurnToken('mock-b', room.id));
      expect((await call(r3, 'record_review', { summary: 'x' })).text).toMatch(/^review_unknown/);
    } finally {
      renameSync(path.join(wt, '.git-moved'), path.join(wt, '.git'));
    }
    // A Grok Bot is never a reviewer.
    const bot = (await t!.api<Agent>('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'https://example.com/hook', webhookKey: 'key-123' })).body;
    await t!.api('PATCH', `/api/rooms/${room.id}`, { agentIds: ['mock-a', 'mock-b', bot.id] });
    const asBot = await connect(hubOf().issueTurnToken(bot.id, room.id));
    expect((await call(asBot, 'record_review', { summary: 'trust me' })).text).toMatch(/^not_a_local_agent/);
    const fin = (await call(lead, 'finish_afk', { report: 'done' })).json as AfkSession;
    const reviews = fin.hubReport!.sections.find((x) => x.kind === 'reviews')!.entries.map((e) => e.text);
    expect(reviews.filter((x) => x.startsWith('Reviewed:'))).toHaveLength(2);
    expect(reviews.some((x) => x.startsWith('Not reviewed:') && x.includes(third.slice(0, 12)))).toBe(true);
  });

  it('the record survives a restart: a later session whose worktree contains the commit is held', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hub-pr7v-data-'));
    try {
      const { project, room, lead, s } = await teamBranchesSession(dataDir);
      const bot = botCommit(project, 'bot.js');
      await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: bot });
      for (const c of clients.splice(0)) await c.close().catch(() => {});
      await t!.close();
      t = undefined;
      // The owner brings the session's branch into main while the hub is closed.
      git(project, 'merge', '-q', '--no-edit', s.branch);
      t = await startTestApp({ allowNonGitHubRemotes: true, dataDir });
      const again = (await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', publish: 'team-branches', allowedCommands: ['npm test'] })).body;
      expect(again.status).toBe('running');
      const input = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id), 20_000);
      expect(existsSync(path.join(input.cwd, 'bot.js'))).toBe(true);
      expect(input).toMatchObject({ reviewHold: true, allowedCommands: [] });
      const reviewer = await connect(hubOf().issueTurnToken('mock-b', room.id));
      expect((await call(reviewer, 'record_review', { summary: 'ok now' })).json).toEqual({ ok: true, commits: [bot] });
      expect(await turnFor(room.id, 'mock-b')).toMatchObject({ reviewHold: false, allowedCommands: ['npm test'] });
    } finally {
      await t?.close();
      t = undefined;
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('S1: deleting the room during a session', () => {
  it("lists the teams' cancelled turns in the report", async () => {
    const { room, lead } = await teamBranchesSession();
    const team = (await call(lead, 'start_team', { name: 'slow team', goal: '[mock:slow]', members: [{ agentId: 'mock-b' }] })).json as Room;
    await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id), 20_000);
    expect((await t!.api('DELETE', `/api/rooms/${room.id}`)).status).toBe(204);
    const s = (await t!.api<AfkSession[]>('GET', '/api/afk')).body.find((x) => x.roomId === room.id)!;
    expect(s.status).toBe('stopped');
    const ending = s.hubReport!.sections.find((x) => x.kind === 'ending')!.entries;
    const cancelled = ending.filter((e) => /was cancelled by the owner's stop|was dropped by the owner's stop/.test(e.text)).map((e) => e.text);
    expect(cancelled.some((x) => x.includes(`room ${team.id}`))).toBe(true);
    expect(cancelled.some((x) => x.includes(`room ${room.id}`))).toBe(true);
  });
});

describe("S3: the owner's SSH command is kept", () => {
  it('adds batch mode to OpenSSH and plink commands and leaves other programs as they are', () => {
    expect(withBatchMode('ssh')).toBe('ssh -o BatchMode=yes');
    expect(withBatchMode('ssh -i ~/.ssh/work_key')).toBe('ssh -i ~/.ssh/work_key -o BatchMode=yes');
    expect(withBatchMode('"C:/Program Files/OpenSSH/ssh.exe" -i C:/keys/k')).toBe('"C:/Program Files/OpenSSH/ssh.exe" -i C:/keys/k -o BatchMode=yes');
    expect(withBatchMode('plink -i C:/keys/k.ppk')).toBe('plink -i C:/keys/k.ppk -batch');
    expect(withBatchMode('ssh -o BatchMode=no')).toBe('ssh -o BatchMode=no');
    expect(withBatchMode('/opt/bin/my-wrapper --x')).toBe('/opt/bin/my-wrapper --x');
    writeFileSync(globalConfig, `${baseConfig}[core]\n\tsshCommand = ssh -i ~/.ssh/work_key\n`);
    expect(nonInteractiveGitEnv({ ...process.env, GIT_CONFIG_GLOBAL: globalConfig, NONCE: '1' }).GIT_SSH_COMMAND).toBe('ssh -i ~/.ssh/work_key -o BatchMode=yes');
    expect(nonInteractiveGitEnv({ ...process.env, GIT_SSH_COMMAND: 'ssh -p 2222' }).GIT_SSH_COMMAND).toBe('ssh -p 2222 -o BatchMode=yes');
    expect(nonInteractiveGitEnv({ ...process.env, GIT_SSH: '/usr/bin/ssh' }).GIT_SSH_COMMAND).toBeUndefined();
  });

  it("runs the owner's own program from core.sshCommand for a push", async () => {
    const log = path.join(base, 'ssh.log');
    const script = path.join(base, 'my-ssh.cjs');
    writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exit(255);`);
    chmodSync(script, 0o755);
    writeFileSync(globalConfig, `${baseConfig}[core]\n\tsshCommand = node ${script.replace(/\\/g, '/')}\n`);
    const { project } = repo();
    git(project, 'remote', 'set-url', 'origin', 'ssh://git@127.0.0.1:1/owner/repo.git');
    const wt = await createTeamWorktree({ projectPath: project, teamName: 'ssh', shortId: 's1', worktreesDir: path.join(base, 'sshwt') });
    const commit = git(wt.root, 'rev-parse', 'HEAD').trim();
    await pushTeamCommit({ git: wt.git, remote: 'origin', branch: wt.branch, commit, requireGitHub: false }).catch(() => null);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]!.join(' ')).toContain('127.0.0.1');
  });
});

describe('S4: allowed commands are exact', () => {
  it('refuses * and prefix forms in plain words', async () => {
    t = await startTestApp();
    const { project } = repo();
    const room = await createRoom(t, { name: 'AFK', projectPath: project, access: 'edit', agentIds: ['mock-a'] });
    for (const cmd of ['npm *', 'npm test:*', '*', 'git log*']) {
      const r = await t.api<{ error: { code: string; message: string } }>('POST', `/api/rooms/${room.id}/afk`, { goal: 'g', allowedCommands: [cmd] });
      expect(r.status, cmd).toBe(400);
      expect(r.body.error.code).toBe('invalid_request');
      expect(r.body.error.message).toBe(`"${cmd}" contains *, which Claude Code would read as a wildcard or prefix rule. Allowed commands must be exact, such as "npm test"; list each command you allow on its own`);
    }
  });
});

describe('F5: allowed commands are what they look like', () => {
  it('refuses invisible, control and look-alike space characters, wherever they stand', () => {
    for (const [ch, name] of [['\u200b', 'U+200B'], ['\u202e', 'U+202E'], ['\ufeff', 'U+FEFF'], ['\u00a0', 'U+00A0'], ['\u0007', 'U+0007'], ['\u0085', 'U+0085'], ['\u3164', 'U+3164'], ['\ufe0f', 'U+FE0F'], ['\u2028', 'U+2028']])
      for (const cmd of [`npm test${ch}`, `${ch}npm test`, `npm${ch}test`]) expect(() => commandsField([cmd]), `${name} ${JSON.stringify(cmd)}`).toThrow(name);
    expect(() => commandsField(['npm\ntest'])).toThrow('line breaks');
    expect(commandsField([' npm  test ', 'node prüfung.js'])).toEqual(['npm test', 'node prüfung.js']);
  });
});

describe('S5: after Stop no new push starts', () => {
  it('a push waiting to start when the session is stopped sends nothing', async () => {
    const { room, bare, wt, lead, s } = await teamBranchesSession();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = hubOf().pushTeamApproval.bind(hubOf());
    hubOf().pushTeamApproval = async (a: Approval, before?: () => void) => {
      await gate;
      return original(a, before);
    };
    writeFileSync(path.join(wt, 'notes.txt'), 'x\n');
    const pending = call(lead, 'share_branch', { message: 'notes' });
    await until(async () => (await t!.api<Approval[]>('GET', '/api/approvals')).body.some((x) => x.status === 'pushing'));
    expect((await t!.api('POST', `/api/afk/${s.id}/stop`)).status).toBe(200);
    release();
    const a = (await pending).json as Approval;
    expect(a.status).toBe('failed');
    expect(a.note).toContain('Not pushed: the AFK session ended before the push started, so its standing approval no longer covered it. Nothing was sent.');
    expect(git(base, 'ls-remote', bare, `refs/heads/${s.branch}`).trim()).toBe('');
    expect((await messages(t!, room.id)).some((m) => m.text.includes('the AFK session ended before the push started, so nothing was pushed'))).toBe(true);
  });

  it('a push already sending is allowed to finish, and the report says so', async () => {
    const { bare, wt, lead, s } = await teamBranchesSession();
    // The remote takes a few seconds to accept the push (a server-side hook; the hub never runs hooks itself).
    const hook = path.join(bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nsleep 4\nexit 0\n');
    chmodSync(hook, 0o755);
    writeFileSync(path.join(wt, 'notes.txt'), 'x\n');
    const pending = call(lead, 'share_branch', { message: 'notes' });
    await until(() => [...(hubOf().standingPushes.get(s.id) ?? [])].length > 0, 20_000, 10);
    expect((await t!.api('POST', `/api/afk/${s.id}/stop`)).status).toBe(200);
    const a = (await pending).json as Approval;
    expect(a.status).toBe('approved');
    expect(git(base, 'ls-remote', bare, `refs/heads/${s.branch}`).split(/\s+/)[0]).toBe(a.push!.commit);
    const ended = (await t!.api<AfkSession[]>('GET', '/api/afk')).body.find((x) => x.id === s.id)!;
    const ending = ended.hubReport!.sections.find((x) => x.kind === 'ending')!.entries.map((e) => e.text);
    expect(ending).toContain(`Request ${a.id} was already pushing when the session ended. It was allowed to finish; its result is in the Approvals list. No other push started after the end.`);
  });
});

describe('S6: hold and Grok Bots', () => {
  it("the start message says a Grok Bot's turns still go to Grok's cloud", async () => {
    t = await startTestApp();
    const { project } = repo();
    const bot = (await t.api<Agent>('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'https://example.com/hook', webhookKey: 'key-123' })).body;
    const room = await createRoom(t, { name: 'AFK', projectPath: project, access: 'edit', agentIds: ['mock-a', bot.id] });
    expect((await t.api('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]' })).status).toBe(201);
    const sys = (await messages(t, room.id)).filter((m) => m.author.kind === 'system').map((m) => m.text);
    expect(sys).toContain("This room has a Grok Bot. With hold, no code is pushed and nothing else is published, but each Grok Bot turn still sends the room's recent conversation to Grok's cloud.");
    // A room without a Grok Bot gets no such message.
    const { project: p2 } = repo();
    const plain = await createRoom(t, { name: 'Plain', projectPath: p2, access: 'edit', agentIds: ['mock-a'] });
    expect((await t.api('POST', `/api/rooms/${plain.id}/afk`, { goal: '[mock:slow]' })).status).toBe(201);
    expect((await messages(t, plain.id)).some((m) => m.text.includes('Grok Bot'))).toBe(false);
    void roomOf;
    void fs;
  });
});
