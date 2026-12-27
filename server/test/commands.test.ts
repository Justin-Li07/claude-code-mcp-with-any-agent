import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Driver, TurnInput } from '../src/adapters/types.js';
import { makeCommands } from '../src/features/commands/index.js';
import type { AllowedCommand, CommandRequest } from '../src/features/commands/types.js';
import { commandWarnings } from '../src/features/commands/warnings.js';
import { runProcess } from '../src/spawn.js';
import type { Room } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, until, type TestApp } from './helpers.js';

let t: TestApp;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'hub-commands-'));
});
afterEach(async () => {
  await t?.close();
  rmSync(dir, { recursive: true, force: true });
});

type Reply = { behavior: string; message?: string; updatedInput?: unknown };
type Ask = (tool: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<Reply>;

/** Provider claude, run by the test; `ask` calls the permission tool as Claude Code does. */
const claude = (run: (ask: Ask, i: TurnInput) => Promise<string>): { claude: Driver } => ({
  claude: {
    provider: 'claude',
    detect: async () => ({ available: true, reason: null, model: null }),
    run: async (i) => {
      const c = new Client({ name: 'claude-code', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(i.mcp!.url), { requestInit: { headers: { Authorization: `Bearer ${i.mcp!.token}` } } }));
      const ask: Ask = async (tool_name, input, signal) => {
        const r = await c.callTool({ name: 'ask_owner', arguments: { tool_name, input, tool_use_id: 'x' } }, undefined, { signal: signal ?? i.signal });
        expect(r.structuredContent).toBeUndefined();
        expect(r.content).toHaveLength(1);
        return JSON.parse((r.content as { text: string }[])[0]!.text) as Reply;
      };
      try {
        i.onDelta(await run(ask, i));
      } finally {
        await c.close().catch(() => {});
      }
      return { inputTokens: null, outputTokens: null };
    },
  },
});

const askRoom = (body: Record<string, unknown> = {}) => createRoom(t, { agentIds: ['mock-a'], access: 'edit', projectPath: dir, commands: 'ask', ...body });
const say = (room: Room, text = 'go') => t.api('POST', `/api/rooms/${room.id}/messages`, { text });
const list = async (q = '?status=pending') => (await t.api<CommandRequest[]>('GET', `/api/command-requests${q}`)).body;
const next = () => until(async () => (await list())[0]);
const answer = (id: string, decision: string, note?: unknown) => t.api<CommandRequest & { error?: { code: string } }>('POST', `/api/command-requests/${id}`, { decision, note });
const last = async (room: Room) => (await messages(t, room.id)).at(-1)!.text;
const rules = async (room: Room) => (await t.api<AllowedCommand[]>('GET', `/api/rooms/${room.id}/allowed-commands`)).body;

describe('commands that ask the owner', () => {
  it('asks, shows the exact command everywhere, and goes on after the answer', async () => {
    t = await startTestApp();
    const room = await askRoom();
    const app = await openSocket(t);
    const inRoom = await openSocket(t, room.id);
    await say(room, '[mock:ask npm test  -- --grep "a b"]');
    const r = await next();
    expect(r).toMatchObject({ roomId: room.id, agentId: 'mock-a', kind: 'command', command: 'npm test  -- --grep "a b"', why: 'A mock command', cwd: dir, status: 'pending', scope: null, note: null, decidedAt: null });
    expect(r.warnings).toEqual(['runs_project_file']);
    expect(Date.parse(r.expiresAt) - Date.parse(r.createdAt)).toBe(24 * 60 * 60_000);
    expect((await messages(t, room.id)).at(-1)).toMatchObject({ id: r.messageId, status: 'streaming' });
    // Only the signed-in browser may answer or look.
    for (const headers of [{ authorization: `Bearer ${t.ownerKey}` }, { authorization: 'Bearer x' }])
      for (const [m, p] of [['POST', `/api/command-requests/${r.id}`], ['GET', '/api/command-requests']] as const) expect((await t.api(m, p, m === 'POST' ? { decision: 'allow_once' } : undefined, headers)).status).toBe(401);
    for (const bad of ['allow', 'constructor', undefined]) expect((await answer(r.id, bad as string)).status).toBe(400);
    expect((await answer(r.id, 'deny', 'x'.repeat(1001))).status).toBe(400);
    expect((await answer('cmd_x', 'deny')).status).toBe(404);
    // Two clicks at once: exactly one counts.
    const two = await Promise.all([answer(r.id, 'allow_once', ' fine '), answer(r.id, 'deny')]);
    expect(two.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(two.find((x) => x.status === 409)!.body.error!.code).toBe('already_decided');
    await idle(t, room.id);
    const [done] = await list('?roomId=' + room.id);
    expect(done!.decidedAt).toBeTruthy();
    expect(await last(room)).toMatch(done!.status === 'allowed' ? /^allowed: npm test  -- --grep "a b"$/ : /^denied: The owner said no/);
    for (const s of [app, inRoom]) {
      await s.waitFor((e) => e.type === 'command-request.updated' && e.request.status !== 'pending');
      expect(s.events.filter((e) => e.type === 'command-request.updated')).toEqual([{ type: 'command-request.updated', request: r }, { type: 'command-request.updated', request: done }]);
    }
    expect(await rules(room)).toEqual([]);
  });

  it('allow in this room covers only the same tool, text, agent and room; taking it back works', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const out: Reply[] = [];
    t = await startTestApp({ drivers: claude(async (ask) => {
      for (const [tool, input] of calls) out.push(await ask(tool, input));
      return 'ok';
    }) });
    const room = await askRoom({ agentIds: ['claude', 'mock-a'] });
    const run = async (r: Room, tool: string, input: Record<string, unknown>) => {
      calls.splice(0, 9, [tool, input]);
      out.length = 0;
      await say(r, '@claude go');
    };
    const input = { command: 'node x.js', description: 'one', timeout: 5000 };
    await run(room, 'Bash', input);
    const first = await next();
    expect((await answer(first.id, 'allow_room')).body).toMatchObject({ status: 'allowed', scope: 'room' });
    await idle(t, room.id);
    expect(out).toEqual([{ behavior: 'allow', updatedInput: input }]);
    const [rule] = await rules(room);
    expect(rule).toEqual({ id: expect.any(String), roomId: room.id, agentId: 'claude', kind: 'command', command: 'node x.js', cwd: dir, createdAt: expect.any(String) });

    // The same text again: no card, whatever the description.
    await run(room, 'Bash', { command: 'node x.js', description: 'two' });
    await idle(t, room.id);
    expect(out[0]).toMatchObject({ behavior: 'allow' });
    expect(await list('')).toHaveLength(1);

    // Anything else makes a new card.
    const other = await askRoom({ agentIds: ['claude'], projectPath: null });
    for (const [r, tool, i] of [
      [room, 'Bash', { command: 'node  x.js' }],
      [room, 'Bash', { command: 'node x.js ' }],
      [room, 'Bash', { command: 'node x.js && whoami' }],
      [room, 'Bash', { command: 'node x.js', run_in_background: true }],
      [room, 'PowerShell', { command: 'node x.js' }],
      [other, 'Bash', { command: 'node x.js' }],
    ] as const) {
      await run(r, tool, i);
      const c = await next();
      expect(c.command).toBe(i.command);
      await answer(c.id, 'deny', 'not that');
      await idle(t, r.id);
      expect(out[0]).toEqual({ behavior: 'deny', message: expect.stringContaining('not that') });
    }
    // Another agent in the same room.
    await say(room, '@mock-a [mock:ask node x.js]');
    await answer((await next()).id, 'deny');
    await idle(t, room.id);

    expect((await t.api('DELETE', `/api/rooms/${other.id}/allowed-commands/${rule!.id}`)).status).toBe(404);
    expect((await t.api('DELETE', `/api/rooms/${room.id}/allowed-commands/${rule!.id}`)).status).toBe(204);
    await run(room, 'Bash', input);
    await answer((await next()).id, 'allow_room');
    await idle(t, room.id);
    expect(await rules(room)).toHaveLength(1);
    await t.api('PATCH', `/api/rooms/${room.id}`, { commands: 'off' });
    expect(await rules(room)).toEqual([]);
  });

  it('refuses without a card what the owner cannot judge, and shows apps with their whole input', async () => {
    let out: Reply[] = [];
    let app: Reply | undefined;
    let tools: string[] = [];
    t = await startTestApp({ drivers: claude(async (ask, i) => {
      const c = new Client({ name: 'x', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(i.mcp!.url), { requestInit: { headers: { Authorization: `Bearer ${i.mcp!.token}` } } }));
      tools = (await c.listTools()).tools.map((x) => x.name);
      await c.close();
      out = await Promise.all([
        ask('Write', { file_path: 'C:/other/x', content: 'x' }),
        ask('Skill', { skill: 'x' }),
        ask('mcp__hub-turn__post_message', {}),
        ask('Bash', {}),
        ask('Bash', { command: ' ' }),
        ask('Bash', { command: 'x'.repeat(10_001) }),
        ask('Bash', { command: 'ls', dangerouslyDisableSandbox: true }),
        ask('mcp__mail__send', { text: 'x'.repeat(20_000) }),
      ]);
      app = await ask('mcp__mail__send', { to: 'a@example.com', text: 'line\u202e' });
      const cmd = { command: 'rm -rf ../x\n\u202eecho' };
      const no = await ask('Bash', cmd);
      const again = await ask('Bash', cmd); // no second card
      return `${no.behavior} ${again.message}`;
    }) });
    const room = await askRoom({ agentIds: ['claude'] });
    await say(room);
    const a = await next();
    expect(a).toMatchObject({ kind: 'app', command: 'mcp__mail__send {"to":"a@example.com","text":"line\u202e"}', warnings: [] });
    await answer(a.id, 'allow_once');
    const c = await until(async () => (await list()).find((x) => x.id !== a.id));
    expect(c).toMatchObject({ kind: 'command', command: 'rm -rf ../x\n\u202eecho', warnings: ['deletes', 'outside_folder'] });
    await answer(c.id, 'deny');
    await idle(t, room.id);
    expect(tools).toContain('ask_owner');
    expect(out).toHaveLength(8);
    for (const r of out) expect(r).toEqual({ behavior: 'deny', message: expect.any(String) });
    expect(app).toEqual({ behavior: 'allow', updatedInput: { to: 'a@example.com', text: 'line\u202e' } });
    expect(await last(room)).toMatch(/^deny The owner already said no/);
    expect(await list('')).toHaveLength(2);
  });

  it('expires open requests when the turn, the room or its settings end them, and never runs them later', async () => {
    t = await startTestApp();
    const room = await askRoom();
    const app = await openSocket(t);
    const expired = async (id: string) => {
      await app.waitFor((e) => e.type === 'command-request.updated' && e.request.id === id && e.request.status === 'expired');
      expect((await answer(id, 'allow_once')).status).toBeGreaterThanOrEqual(404);
      expect(await list()).toEqual([]);
    };
    const open = async () => {
      await say(room, '[mock:ask node x.js]');
      return (await next()).id;
    };

    let id = await open();
    await t.api('POST', `/api/rooms/${room.id}/stop`);
    await expired(id);
    await idle(t, room.id);
    expect((await messages(t, room.id)).at(-1)!.status).toBe('stopped');

    id = await open();
    await t.api('PATCH', `/api/rooms/${room.id}`, { commands: 'off' });
    await expired(id);
    await idle(t, room.id);
    expect(await last(room)).toBe('denied: The owner turned off asking for commands in this room.');
    await say(room, '[mock:ask node x.js]');
    await idle(t, room.id);
    expect(await last(room)).toBe('denied: not available');
    await t.api('PATCH', `/api/rooms/${room.id}`, { commands: 'ask' });

    id = await open();
    await t.api('PATCH', `/api/rooms/${room.id}`, { access: 'read' });
    await expired(id);
    await idle(t, room.id);
    await say(room, '[mock:ask node x.js]');
    await idle(t, room.id);
    expect(await last(room)).toBe('denied: not available');
    await t.api('PATCH', `/api/rooms/${room.id}`, { access: 'edit' });

    id = await open();
    expect((await t.api('DELETE', `/api/rooms/${room.id}`)).status).toBe(204);
    await expired(id);
  });

  it('expires when the agent is deleted, when the CLI cancels, and when nobody answers in time', async () => {
    let wait = true;
    t = await startTestApp({
      features: [(host) => makeCommands(host, 400, 20)],
      drivers: claude(async (ask) => {
        const c = new AbortController();
        if (!wait) setTimeout(() => c.abort(), 100);
        return (await ask('Bash', { command: wait ? 'a' : 'b' }, c.signal).catch(() => ({ behavior: 'cancelled', message: '' }))).message ?? '';
      }),
    });
    const room = await askRoom({ agentIds: ['claude', 'mock-a'] });
    await say(room, '@claude');
    await idle(t, room.id);
    expect(await last(room)).toMatch(/did not answer in time/);
    wait = false;
    await say(room, '@claude');
    await idle(t, room.id);
    await until(async () => (await list('')).every((r) => r.status === 'expired') && (await list('')).length === 2);
    await t.close();

    t = await startTestApp({ drivers: claude(async (ask) => (await ask('Bash', { command: 'a' })).behavior) });
    const r2 = await askRoom({ agentIds: ['claude', 'mock-a'] });
    await say(r2, '@claude');
    const { id } = await next();
    await t.api('DELETE', '/api/agents/claude');
    expect((await answer(id, 'allow_once')).status).toBe(409);
    expect((await list('?status=expired')).map((r) => r.id)).toEqual([id]);
  });

  it('a restart expires open requests and forgets what was allowed in the room', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hub-commands-data-'));
    try {
      t = await startTestApp({ dataDir });
      const room = await askRoom();
      await say(room, '[mock:ask node a.js]');
      await answer((await next()).id, 'allow_room');
      await idle(t, room.id);
      await say(room, '[mock:ask node b.js]');
      const { id } = await next();
      await t.close();
      t = await startTestApp({ dataDir });
      expect(await list()).toEqual([]);
      expect((await list('?status=expired')).map((r) => r.id)).toEqual([id]);
      expect((await answer(id, 'allow_once')).status).toBe(409);
      expect(await rules(room)).toEqual([]);
      // A crash leaves the row pending: the next start expires it too.
      t.app.hub.store.db.prepare("UPDATE command_requests SET status = 'pending', decided_at = NULL WHERE id = ?").run(id);
      await t.close();
      t = await startTestApp({ dataDir });
      expect((await list('?status=expired')).map((r) => r.id)).toEqual([id]);
      await t.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('AFK: cannot start over an open card; its turns and its teams never get one', async () => {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir });
    git('init', '-q');
    writeFileSync(path.join(dir, 'a.txt'), 'a');
    git('add', '.');
    git('commit', '-qm', 'a');
    t = await startTestApp();
    const room = await askRoom();
    await say(room, '[mock:ask npm test]');
    const c = await next();
    expect(await t.api('POST', `/api/rooms/${room.id}/afk`, { goal: 'x' })).toMatchObject({ status: 409, body: { error: { code: 'room_busy' } } });
    expect(await list()).toHaveLength(1);
    await answer(c.id, 'allow_room');
    await idle(t, room.id);

    // A team whose card is open when the owner leaves.
    const team = await askRoom({ name: 'Team', projectPath: null });
    t.app.hub.store.db.prepare('UPDATE rooms SET team = ? WHERE id = ?').run(JSON.stringify({ parentRoomId: room.id, leadId: 'mock-a', goal: 'g', status: 'working', turnLimit: 9 }), team.id);
    await say(team, '[mock:ask npm test]');
    const open = await next();
    const afk = await t.api<{ id: string }>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:ask npm test]', allowedCommands: ['npm test'] });
    expect(afk.status).toBe(201);
    await until(async () => (await list('?roomId=' + team.id))[0]!.status === 'expired');
    expect((await answer(open.id, 'allow_once')).status).toBe(409);
    await until(async () => (await messages(t, room.id)).some((m) => m.text === 'denied: not available'));
    expect(await list('?roomId=' + room.id)).toHaveLength(1);
    await t.api('POST', `/api/afk/${afk.body.id}/stop`);
  });

  it('the turn limit does not count the time a question is open', async () => {
    const run = (paused: () => boolean, script: string) =>
      runProcess({ launch: { command: process.execPath, prefixArgs: [] }, args: ['-e', script], cwd: dir, env: process.env, signal: new AbortController().signal, onStdout: () => {}, timeoutMs: 600, paused });
    expect(await run(() => true, 'setTimeout(() => {}, 1500)')).toMatchObject({ code: 0, timedOut: false });
    expect(await run(() => false, 'setTimeout(() => {}, 20000)')).toMatchObject({ timedOut: true });
  });
});

describe('warnings', () => {
  const w = (c: string) => commandWarnings(c, dir);
  it('says when a command runs files the agent can change', () => {
    writeFileSync(path.join(dir, 'tool.cmd'), '');
    for (const c of ['npm test', 'node x.js', 'node ./x.js', 'NODE_ENV=a node x', 'cd a && npm run b', 'echo hi; ./go', 'bash -c "npm test"', 'python3.12 -m x', 'py x.py', '"C:\\Program Files\\nodejs\\node.exe" x.js', 'powershell -File a.ps1', '.\\a.ps1', '& .\\a.ps1', 'tool', 'tool.cmd', 'a.bat', '. ./env', 'source env', 'make', 'echo "$(node x)"', 'timeout 5 node x', 'find . | xargs node', 'cargo test', 'go run .', 'npx vitest', 'env X=1 deno run a.ts', 'scripts/build'])
      expect(w(c), c).toContain('runs_project_file');
    for (const c of ['git log', 'node --version', 'ffmpeg -i a.mov b.mp4', 'git commit -m "make node tests pass"', 'whoami', 'curl https://example.com/x.js']) expect(w(c), c).not.toContain('runs_project_file');
  });
  it('says the rest', () => {
    const cases: [string, string[]][] = [
      ['git push origin main', ['may_publish', 'uses_network']],
      ['git -C . push', ['may_publish', 'uses_network']],
      ['npm publish', ['runs_project_file', 'may_publish', 'uses_network']],
      ['gh pr create -t x', ['may_publish', 'uses_network']],
      ['rm -rf dist', ['deletes']],
      ['git reset --hard', ['deletes']],
      ['git branch -D x', ['deletes']],
      ['Remove-Item x', ['deletes']],
      ['npm i left-pad', ['runs_project_file', 'installs', 'uses_network']],
      ['pip install x', ['installs', 'uses_network']],
      ['winget install x', ['installs', 'uses_network']],
      ['curl example.com', ['uses_network']],
      ['cat ../x', ['outside_folder']],
      ['cat ~/.ssh/id', ['outside_folder']],
      ['type %USERPROFILE%\\x', ['outside_folder']],
      ['ls > /dev/null', []],
      [`cat "${path.join(dir, 'x')}"`, []],
      ['git status', []],
    ];
    for (const [c, want] of cases) expect(w(c), c).toEqual(want);
  });
  it('stays fast on hostile text', () => {
    const start = Date.now();
    for (const c of ['"'.repeat(10_000), 'a '.repeat(5_000), '$('.repeat(5_000), 'git '.repeat(2_500), '"$(" '.repeat(2_500), 'npm x '.repeat(1_600), '../'.repeat(3_300)]) w(c);
    expect(Date.now() - start).toBeLessThan(3_000);
  });
});
