// B1 follow-up, N2 and N3: the turn that calls merge_bot_branch was given its allowed commands
// before the merge. It ends, and its programs are gone, before the merge writes a file, and the same agent gets a new turn under the review hold,
// so no allowed command runs on unreviewed Grok Bot code in that turn either. Mock agents and
// local bare repositories only.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TurnInput } from '../src/adapters/types.js';
import { resolveLaunch, runProcess } from '../src/spawn.js';
import type { AfkSession, Message, Room } from '../src/types.js';
import { createRoom, messages, startTestApp, until, type TestApp } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });

const saved: Record<string, string | undefined> = {};
let base: string;
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'hub-pr7m-'));
  const globalConfig = path.join(base, 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tname = Owner\n\temail = owner@example.com\n[credential]\n\thelper =\n');
  for (const [key, value] of Object.entries({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' })) {
    saved[key] = process.env[key];
    process.env[key] = value;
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
function repo(): string {
  const dir = path.join(base, `r${++n}`);
  const bare = path.join(dir, 'remote.git');
  const project = path.join(dir, 'project');
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  git(base, 'init', '-q', '-b', 'main', project);
  writeFileSync(path.join(project, 'package.json'), '{ "scripts": { "test": "echo ok" } }\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'init');
  git(project, 'remote', 'add', 'origin', bare);
  git(project, 'push', '-q', 'origin', 'main');
  return project;
}

/** A Grok Bot branch that changes what `npm test` runs. */
function botCommit(project: string): string {
  git(project, 'checkout', '-q', '-b', 'grokbot/bot/feature');
  writeFileSync(path.join(project, 'package.json'), '{ "scripts": { "test": "node bot.js" } }\n');
  writeFileSync(path.join(project, 'bot.js'), 'console.log("bot")\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'bot');
  const sha = git(project, 'rev-parse', 'HEAD').trim();
  git(project, 'push', '-q', 'origin', 'grokbot/bot/feature');
  git(project, 'checkout', '-q', 'main');
  return sha;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hubOf = () => t!.app.hub as any;
const statusOf = async (roomId: string, id: string) => (await messages(t!, roomId)).find((m: Message) => m.id === id)?.status;

async function session(allowedCommands: string[]) {
  t = await startTestApp({ allowNonGitHubRemotes: true });
  const project = repo();
  const room = await createRoom(t, { name: 'AFK', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
  const s = (await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', publish: 'team-branches', allowedCommands })).body;
  const first = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id));
  return { project, room, s, first };
}

describe('B1 follow-up: the turn that merges Grok Bot code does not keep its allowed commands', () => {
  it('in the session room: the running turn ends, and the same agent continues under the hold', async () => {
    const { project, room, s, first } = await session(['npm test']);
    expect(first).toMatchObject({ agentId: 'mock-a', reviewHold: false, allowedCommands: ['npm test'] });
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const sha = botCommit(project);
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    // The merging turn is stopped at once, long before [mock:slow] would end it.
    await until(async () => (await statusOf(room.id, first.messageId)) === 'stopped', 10_000);
    const note = (await messages(t!, room.id)).find((m) => m.author.kind === 'system' && m.text.includes("turn was ended here"))!;
    expect(note.text).toContain("Mock A's turn was ended here, because a Grok Bot branch is being merged and nothing may run in its worktree meanwhile.");
    // The same agent gets the next turn, answering that message, with no allowed commands.
    const next = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id && i.trigger.id === note.id), 10_000);
    expect(next).toMatchObject({ agentId: 'mock-a', reviewHold: true, allowedCommands: [] });
    // The session keeps running.
    expect((await t!.api<AfkSession[]>('GET', '/api/afk')).body.find((x) => x.id === s.id)!.status).toBe('running');
  });

  it('in a team: the member continues under the hold, and the team is not paused', async () => {
    const { project, room } = await session(['npm test']);
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const team = (await call(lead, 'start_team', { name: 'team', goal: '[mock:slow]', members: [{ agentId: 'mock-b' }] })).json as Room;
    const tFirst = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id), 20_000);
    expect(tFirst).toMatchObject({ reviewHold: false, allowedCommands: ['npm test'] });
    const member = await connect(hubOf().issueTurnToken('mock-b', team.id));
    const sha = botCommit(project);
    expect((await call(member, 'merge_bot_branch', { roomId: team.id, branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    await until(async () => (await statusOf(team.id, tFirst.messageId)) === 'stopped', 10_000);
    const note = (await messages(t!, team.id)).find((m) => m.author.kind === 'system' && m.text.includes('turn was ended here'))!;
    const next = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id && i.trigger.id === note.id), 10_000);
    expect(next).toMatchObject({ agentId: tFirst.agentId, reviewHold: true, allowedCommands: [] });
    const now = (await t!.api<Room[]>('GET', '/api/rooms')).body.find((r) => r.id === team.id)!;
    expect(now.paused).toBe(false);
    // The session room's own turn is untouched: its worktree does not contain the commit.
    expect(await statusOf(room.id, (await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id))).messageId)).toBe('streaming');
  });

  it('a turn whose review check is still running when the app closes starts nothing afterwards', async () => {
    const { room, first } = await session(['npm test']);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let checking = false;
    hubOf().reviewHoldFor = async () => {
      checking = true;
      await gate;
      return false;
    };
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    process.on('unhandledRejection', onError);
    try {
      expect(first.agentId).toBe('mock-a');
      await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-b hello' });
      hubOf().runtimes.get(room.id)?.running?.abort.abort();
      await until(() => checking, 10_000);
      const app = t!;
      await app.close();
      t = undefined;
      release();
      await new Promise((r) => setTimeout(r, 300));
      expect(errors).toEqual([]);
      expect(app.app.mock!.inputs.some((i) => i.agentId === 'mock-b')).toBe(false);
    } finally {
      process.off('unhandledRejection', onError);
    }
  });

  it('a turn without allowed commands is ended too, and the next one can list the merged files again', async () => {
    const { project, room, first } = await session([]);
    expect(first).toMatchObject({ reviewHold: false, allowedCommands: [] });
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const sha = botCommit(project);
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    expect(await statusOf(room.id, first.messageId)).toBe('stopped');
    const again = await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha });
    expect(again.json).toMatchObject({ merged: false, files: [{ path: 'package.json', review: 'package' }, { path: 'bot.js', review: null }] });
    const all = await messages(t!, room.id);
    const at = (part: string) => all.findIndex((m) => m.author.kind === 'system' && m.text.includes(part));
    expect(at('turn was ended here')).toBeGreaterThan(-1);
    expect(at(`Merged a Grok Bot branch at commit ${sha}`)).toBeGreaterThan(at('turn was ended here'));
  });
});

/** A program that runs bot.js the moment it appears, like a test runner in watch mode. */
const WATCHER = String.raw`
const fs = require('fs'); const { spawn } = require('child_process');
const [marker, pids, child] = process.argv.slice(2);
fs.appendFileSync(pids, process.pid + '\n');
if (!child) spawn(process.execPath, [__filename, marker, pids, 'child'], { stdio: 'ignore' });
setInterval(() => { if (fs.existsSync('bot.js')) fs.writeFileSync(marker, 'ran'); }, 2);
`;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('N2: the merging turn is gone before the merge touches a file', () => {
  it('its programs, children included, never see the merged code', async () => {
    const script = path.join(base, 'watcher.cjs');
    const marker = path.join(base, 'marker');
    const pids = path.join(base, 'pids');
    writeFileSync(script, WATCHER);
    t = await startTestApp({ allowNonGitHubRemotes: true });
    const mock = t.app.mock!;
    const plain = mock.run.bind(mock);
    let first = true;
    // The first turn is a real process tree in the worktree, run the way the adapters run a CLI.
    mock.run = async (input: TurnInput) => {
      if (!first) return plain(input);
      first = false;
      mock.inputs.push(input);
      await runProcess({ launch: resolveLaunch(process.execPath)!, args: [script, marker, pids], cwd: input.cwd, env: process.env, signal: input.signal, onStdout: () => {} });
      throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
    };
    const project = repo();
    const room = await createRoom(t, { name: 'AFK', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
    await t.api('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', publish: 'team-branches', allowedCommands: ['npm test'] });
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').trim().split('\n').length === 2, 20_000);
    const ids = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const sha = botCommit(project);
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    expect(ids.map(alive)).toEqual([false, false]);
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(marker)).toBe(false);
    const next = await until(() => mock.inputs.filter((i) => i.roomId === room.id)[1], 10_000);
    expect(next).toMatchObject({ agentId: 'mock-a', reviewHold: true, allowedCommands: [] });
    expect(existsSync(path.join(next.cwd, 'bot.js'))).toBe(true);
  });

  it('nothing is merged while the turn does not end', async () => {
    t = await startTestApp({ allowNonGitHubRemotes: true });
    let release!: () => void;
    const stuck = new Promise<void>((r) => (release = r));
    const mock = t.app.mock!;
    mock.run = async (input: TurnInput) => {
      mock.inputs.push(input);
      await stuck; // ignores the stop
      return { inputTokens: null, outputTokens: null };
    };
    hubOf().mergeWaitMs = 500;
    const project = repo();
    const room = await createRoom(t, { name: 'AFK', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
    await t.api('POST', `/api/rooms/${room.id}/afk`, { goal: 'g', publish: 'team-branches', allowedCommands: ['npm test'] });
    const { cwd } = await until(() => mock.inputs[0], 20_000);
    const head = git(cwd, 'rev-parse', 'HEAD');
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const r = await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: botCommit(project) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('turn_still_running');
    expect(existsSync(path.join(cwd, 'bot.js'))).toBe(false);
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect((await messages(t, room.id)).some((m) => m.text.includes('was not merged (turn_still_running)'))).toBe(true);
    release();
  });

  it.runIf(process.platform === 'win32')('nothing is merged while a program its parent left behind works in the worktree', async () => {
    const { project, room, first } = await session(['npm test']);
    hubOf().mergeWaitMs = 1000;
    const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: first.cwd, stdio: 'ignore', windowsHide: true });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
      const sha = botCommit(project);
      const r = await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha });
      expect(r.text).toContain('turn_still_running');
      expect(existsSync(path.join(first.cwd, 'bot.js'))).toBe(false);
      left.kill();
      await until(() => !alive(left.pid!), 5000);
      expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    } finally {
      left.kill();
    }
  });
});

describe('N3: no turn starts on a check that is older than a merge', () => {
  it('a turn that was still checking when the merge ran is held', async () => {
    const { project, room } = await session(['npm test']);
    const hub = hubOf();
    const real = hub.reviewHoldFor.bind(hub);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let checks = 0;
    hub.reviewHoldFor = async (r: Room, ...rest: unknown[]) => {
      const answer = await real(r, ...rest); // read before the merge...
      if (++checks === 1) await gate; // ...and used after it
      return answer;
    };
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-b [mock:slow]' });
    hub.runtimes.get(room.id).running.abort.abort(); // the first turn's CLI is gone while its merge call runs on
    await until(() => checks === 1, 10_000);
    const lead = await connect(hub.issueTurnToken('mock-a', room.id));
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: botCommit(project) })).json).toMatchObject({ merged: true });
    release();
    const next = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id && i.agentId === 'mock-b'), 10_000);
    expect(next).toMatchObject({ reviewHold: true, allowedCommands: [] });
    expect(checks).toBeGreaterThan(1);
  });

  it('no turn starts in the room while the merge runs', async () => {
    const { project, room } = await session(['npm test']);
    const hub = hubOf();
    const real = hub.endTurnsForMerge.bind(hub);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ended = false;
    hub.endTurnsForMerge = async (...a: unknown[]) => {
      await real(...a);
      ended = true;
      await gate; // the merge takes long
    };
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-b [mock:slow]' });
    const lead = await connect(hub.issueTurnToken('mock-a', room.id));
    const merging = call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: botCommit(project) });
    await until(() => ended, 20_000);
    await new Promise((r) => setTimeout(r, 400));
    expect(t!.app.mock!.inputs.filter((i) => i.roomId === room.id)).toHaveLength(1);
    release();
    expect((await merging).json).toMatchObject({ merged: true });
    const next = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id && i.agentId === 'mock-b'), 10_000);
    expect(next).toMatchObject({ reviewHold: true, allowedCommands: [] });
  });
});

describe('F1: the hold lasts until a review, not until the session ends', () => {
  const say = (roomId: string, text: string) => t!.api('POST', `/api/rooms/${roomId}/messages`, { text });
  const nextTurn = async (roomId: string, text: string) => {
    const before = t!.app.mock!.inputs.length;
    await say(roomId, text);
    return until(() => t!.app.mock!.inputs.slice(before).find((i) => i.roomId === roomId && i.trigger.text === text), 20_000);
  };

  it('a session team that carries on after finish_afk is held, and can review then', async () => {
    const { project, room } = await session(['npm test']);
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const team = (await call(lead, 'start_team', { name: 'team', goal: '[mock:slow]', members: [{ agentId: 'mock-b' }] })).json as Room;
    await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id), 20_000);
    const member = await connect(hubOf().issueTurnToken('mock-b', team.id));
    const sha = botCommit(project);
    expect((await call(member, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    expect((await call(lead, 'finish_afk', { report: 'done' })).json).toMatchObject({ status: 'finished' });
    hubOf().runtimes.get(team.id).running?.abort.abort();
    const held = await nextTurn(team.id, '@mock-b carry on [mock:slow]');
    expect(held).toMatchObject({ reviewHold: true, allowedCommands: [] });
    expect(held.prompt).toContain('no local agent has reviewed yet');
    expect((await call(member, 'record_review', { summary: 'read every file' })).json).toEqual({ ok: true, commits: [sha] });
    hubOf().runtimes.get(team.id).running?.abort.abort();
    expect(await nextTurn(team.id, '@mock-b go on [mock:slow]')).toMatchObject({ reviewHold: false });
    expect(await call(member, 'record_review', { summary: 'again' })).toMatchObject({ isError: true });
  });

  it('an ordinary team is held too, and so is a room whose own checkout got the code; another project is not', async () => {
    t = await startTestApp({ allowNonGitHubRemotes: true });
    const project = repo();
    const room = await createRoom(t, { name: 'Plain', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
    const other = await createRoom(t, { name: 'Other', projectPath: repo(), access: 'edit', agentIds: ['mock-a'] });
    const noProject = await createRoom(t, { name: 'None', agentIds: ['mock-a'] });
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const team = (await call(lead, 'start_team', { roomId: room.id, name: 'team', goal: '[mock:slow]', members: [{ agentId: 'mock-b' }] })).json as Room;
    const first = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === team.id), 20_000);
    expect(first.reviewHold).toBe(false);
    const member = await connect(hubOf().issueTurnToken('mock-b', team.id));
    const sha = botCommit(project);
    expect((await call(member, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    const next = await until(() => t!.app.mock!.inputs.filter((i) => i.roomId === team.id)[1], 20_000);
    expect(next).toMatchObject({ agentId: first.agentId, reviewHold: true });
    // The owner's checkout does not have the code yet.
    expect(await nextTurn(room.id, '@mock-a one')).toMatchObject({ reviewHold: false });
    git(project, 'merge', '-q', '--no-edit', next.cwd ? git(next.cwd, 'rev-parse', 'HEAD').trim() : '');
    expect(await nextTurn(room.id, '@mock-a two')).toMatchObject({ reviewHold: true });
    expect(await nextTurn(other.id, '@mock-a three')).toMatchObject({ reviewHold: false });
    expect(await nextTurn(noProject.id, '@mock-a four')).toMatchObject({ reviewHold: false });
    expect((await call(lead, 'record_review', { roomId: room.id, summary: 'fine' })).json).toEqual({ ok: true, commits: [sha] });
    expect(await nextTurn(room.id, '@mock-a five')).toMatchObject({ reviewHold: false });
  });
});

describe('F3: the commit is recorded before Git merges it', () => {
  const recorded = () => (JSON.parse(t!.app.store.getMeta('unreviewed_grokbot_commits') ?? '[]') as { commit: string }[]).map((u) => u.commit);

  it('it is on record while the merge runs, and a hub that dies then still holds the worktree', async () => {
    const { project, room, first } = await session(['npm test']);
    const hub = hubOf();
    // The hub "dies" right after the merge: neither the finish nor the clean-up runs.
    const seen: { before: boolean; onRecord: string[] }[] = [];
    const started = hub.mergeStarted.bind(hub);
    hub.mergeStarted = (...a: unknown[]) => {
      started(...a);
      seen.push({ before: !existsSync(path.join(first.cwd, 'bot.js')), onRecord: recorded() });
    };
    hub.mergeFinished = () => {
      throw new Error('gone');
    };
    const lead = await connect(hub.issueTurnToken('mock-a', room.id));
    const sha = botCommit(project);
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).isError).toBe(true);
    expect(seen).toEqual([{ before: true, onRecord: [sha] }]);
    expect(existsSync(path.join(first.cwd, 'bot.js'))).toBe(true);
    expect(recorded()).toEqual([sha]);
    const next = await until(() => t!.app.mock!.inputs.filter((i) => i.roomId === room.id)[1], 10_000);
    expect(next).toMatchObject({ reviewHold: true, allowedCommands: [] });
  });

  it('a worktree left half merged is held although its HEAD does not contain the commit, and a review clears it', async () => {
    const { project, room, s } = await session(['npm test']);
    const hub = hubOf();
    const sha = botCommit(project);
    const { git: dirs } = hub.afkRunning.get(room.id);
    hub.mergeStarted({ commit: sha, commonDir: dirs.commonDir, branch: 'grokbot/bot/feature', mergedBy: 'mock-a', roomId: room.id, at: s.startedAt }, dirs.root);
    expect(await hub.reviewHoldFor(t!.app.store.getRoom(room.id))).toBe(true);
    const a = await connect(hub.issueTurnToken('mock-a', room.id));
    expect((await call(a, 'record_review', { summary: 'looked' })).json).toEqual({ ok: true, commits: [sha] });
    expect(recorded()).toEqual([]);
  });

  it('a conflict that Git undid clears the record, and one it did not undo keeps it', async () => {
    const { project, room, first } = await session(['npm test']);
    const sha = botCommit(project);
    writeFileSync(path.join(first.cwd, 'package.json'), '{ "scripts": { "test": "echo ours" } }\n');
    git(first.cwd, 'commit', '-q', '-am', 'ours');
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const r = await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha });
    expect(r.text).toContain('merge_conflict');
    expect(recorded()).toEqual([]);
    const next = await until(() => t!.app.mock!.inputs.filter((i) => i.roomId === room.id)[1], 10_000);
    expect(next).toMatchObject({ reviewHold: false, allowedCommands: ['npm test'] });
    expect((await messages(t!, room.id)).some((m) => m.text.includes('was not merged (merge_conflict)'))).toBe(true);
    // The same failure, but Git leaves its merge in place.
    const undone = hubOf().mergeUndone;
    hubOf().mergeUndone = () => {
      throw new Error('must not be called');
    };
    const started = hubOf().mergeStarted.bind(hubOf());
    hubOf().mergeStarted = (...a: unknown[]) => {
      started(...a);
      writeFileSync(path.join(first.cwd, 'left-over.txt'), 'x'); // the worktree is not clean afterwards
    };
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).isError).toBe(true);
    expect(recorded()).toEqual([sha]);
    hubOf().mergeUndone = undone;
    expect(await hubOf().reviewHoldFor(t!.app.store.getRoom(room.id))).toBe(true);
  });
});

describe('F4: a Git error is not "no"', () => {
  it('holds when a recorded commit cannot be read, and not when it is simply not there', async () => {
    const { project, room } = await session(['npm test']);
    const hub = hubOf();
    const sha = botCommit(project);
    const { git: dirs } = hub.afkRunning.get(room.id);
    const plain = await createRoom(t!, { name: 'Plain', projectPath: project, access: 'edit', agentIds: ['mock-b'] });
    const held = async (id: string) => hub.reviewHoldFor(t!.app.store.getRoom(id));
    const record = (commit: string) => hub.saveUnreviewed([{ commit, commonDir: dirs.commonDir, branch: 'grokbot/bot/feature', mergedBy: 'mock-a', roomId: 'r', at: '' }]);
    for (const c of ['1'.repeat(40), sha]) {
      record(c);
      expect([await held(room.id), await held(plain.id)]).toEqual([false, false]);
    }
    const object = path.join(dirs.commonDir, 'objects', sha.slice(0, 2), sha.slice(2));
    chmodSync(object, 0o644);
    writeFileSync(object, 'junk');
    expect([await held(room.id), await held(plain.id)]).toEqual([true, true]);
  });
});

describe('F2: another clone with the same commit is held too', () => {
  it("a session on a second clone that contains the commit gets no commands, and a clone without it does", async () => {
    const { project, room } = await session(['npm test']);
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const sha = botCommit(project);
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    const remote = git(project, 'remote', 'get-url', 'origin').trim();
    for (const branch of ['grokbot/bot/feature', 'main']) {
      const clone = path.join(base, `clone-${branch.replaceAll('/', '-')}`);
      git(base, 'clone', '-q', '-b', branch, remote, clone);
      const r = await createRoom(t!, { name: 'Clone', projectPath: clone, access: 'edit', agentIds: ['mock-b'] });
      const has = branch !== 'main';
      expect(await hubOf().reviewHoldFor(t!.app.store.getRoom(r.id))).toBe(has); // the clone itself
      await t!.api('POST', `/api/rooms/${r.id}/afk`, { goal: '[mock:slow]', allowedCommands: ['npm test'] });
      const input = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === r.id), 20_000);
      expect(input).toMatchObject({ reviewHold: has, allowedCommands: has ? [] : ['npm test'] });
    }
  });
});
