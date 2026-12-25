// B1 follow-up: the turn that calls merge_bot_branch was given its allowed commands before the
// merge. It ends right after the merge, and the same agent gets a new turn under the review hold,
// so no allowed command runs on unreviewed Grok Bot code in that turn either. Mock agents and
// local bare repositories only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
    expect(note.text).toContain("Mock A's turn was ended here, because it could run allowed commands and this code is not reviewed yet.");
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

  it('a turn that could run no command is not ended', async () => {
    const { project, room, first } = await session([]);
    expect(first).toMatchObject({ reviewHold: false, allowedCommands: [] });
    const lead = await connect(hubOf().issueTurnToken('mock-a', room.id));
    const sha = botCommit(project);
    expect((await call(lead, 'merge_bot_branch', { branch: 'grokbot/bot/feature', commit: sha })).json).toMatchObject({ merged: true });
    await new Promise((r) => setTimeout(r, 500));
    expect(await statusOf(room.id, first.messageId)).toBe('streaming');
    expect((await messages(t!, room.id)).some((m) => m.text.includes('turn was ended here'))).toBe(false);
  });
});
