import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeSteps, CodexSteps, unwrapShell } from '../src/adapters/steps.js';
import type { ActivityUpdate, Driver, TurnInput } from '../src/adapters/types.js';
import { cleanDetail, cleanUrl, HIDDEN, relativePath, secretEnvValues } from '../src/features/activity/clean.js';
import type { Activity, ActivityEvent } from '../src/features/activity/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const steps = async (roomId: string, q = '') => (await t!.api<Activity[]>('GET', `/api/rooms/${roomId}/activity${q}`)).body;

/** An agent of provider gpt that does what the test says. */
function driver(run: (input: TurnInput) => Promise<void> | void): Driver {
  return {
    provider: 'gpt',
    detect: async () => ({ available: true, reason: null, model: null }),
    run: async (input) => {
      await run(input);
      input.onDelta('ok');
      return { inputTokens: null, outputTokens: null };
    },
  };
}

async function turn(send: (say: (u: ActivityUpdate) => void, input: TurnInput) => Promise<void> | void) {
  t = await startTestApp({ drivers: { gpt: driver((i) => send((u) => i.onActivity?.(u), i)) } });
  const room = await createRoom(t, { agentIds: ['gpt'] });
  await t.api('POST', `/api/rooms/${room.id}/messages`, { text: 'go' });
  await idle(t, room.id);
  return room;
}

describe('activity in a turn', () => {
  it('sends each step live, stores it, and settles it before the final message', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    const inRoom = await openSocket(t, room.id);
    const appWide = await openSocket(t);
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '[mock:steps]' });
    await inRoom.waitFor((e) => e.type === 'message.updated');
    await idle(t, room.id);
    const all = await steps(room.id);
    expect(all.map((a) => [a.kind, a.status, a.detail])).toEqual([
      ['read', 'done', 'index.html'],
      ['search', 'done', 'color:'],
      ['change', 'done', null],
      ['command', 'done', 'npm test'],
      ['command', 'failed', 'npm run lint'],
      ['command', 'refused', 'git push'],
    ]);
    expect(all[2]!.files).toEqual([{ path: 'style.css', change: 'changed' }]);
    expect(all.every((a) => a.endedAt && a.agentId === 'mock-a' && a.roomId === room.id)).toBe(true);
    const events = inRoom.events.filter((e): e is ActivityEvent => e.type === 'activity.updated');
    expect(events.slice(0, 2).map((e) => [e.activity.status, e.activity.label])).toEqual([['running', 'Reading a file'], ['done', 'Read a file']]);
    // The last event of each step is what REST returns, and all came before the final message.
    expect([...new Map(events.map((e) => [e.activity.id, e.activity])).values()]).toEqual(all);
    const last = inRoom.events.map((e) => e.type).lastIndexOf('activity.updated');
    expect(last).toBeLessThan(inRoom.events.findIndex((e) => e.type === 'message.updated'));
    expect(appWide.events.some((e) => e.type === 'activity.updated')).toBe(false);
    // One message's steps; another room's message is not found here.
    const reply = (await messages(t, room.id)).at(-1)!;
    expect(await steps(room.id, `?messageId=${reply.id}`)).toEqual(all);
    const other = await createRoom(t);
    expect((await t.api('GET', `/api/rooms/${other.id}/activity?messageId=${reply.id}`)).status).toBe(404);
    expect((await fetch(`${t.base}/api/rooms/${room.id}/activity`)).status).toBe(401);
    expect((await fetch(`${t.base}/api/rooms/${room.id}/activity`, { headers: { authorization: `Bearer ${t.ownerKey}` } })).status).toBe(401);
    // Deleting the room deletes them.
    await t.api('DELETE', `/api/rooms/${room.id}`);
    expect(t.app.store.db.prepare('SELECT COUNT(*) AS n FROM activity').get()).toEqual({ n: 0 });
  });

  it('keeps 300 steps and one entry that says there were more', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '[mock:steps 400]' });
    await idle(t, room.id);
    const all = await steps(room.id);
    expect(all).toHaveLength(301);
    expect(all.at(-1)).toMatchObject({ kind: 'more', status: 'done', detail: null });
  });

  it('marks open steps stopped when the turn is stopped, and done when it completes', async () => {
    const room = await turn((say) => say({ key: 'a', kind: 'read', status: 'running', path: 'x' }));
    expect((await steps(room.id))[0]!.status).toBe('done');
    await t!.close();
    t = await startTestApp({
      drivers: {
        gpt: driver((i) => {
          i.onActivity?.({ key: 'a', kind: 'command', status: 'running', detail: 'sleep' });
          return new Promise((_, no) => i.signal.addEventListener('abort', () => no(Object.assign(new Error('Stopped'), { name: 'AbortError' }))));
        }),
      },
    });
    const r2 = await createRoom(t, { agentIds: ['gpt'] });
    const s = await openSocket(t, r2.id);
    await t.api('POST', `/api/rooms/${r2.id}/messages`, { text: 'go' });
    await s.waitFor((e) => e.type === 'activity.updated');
    await t.api('POST', `/api/rooms/${r2.id}/stop`);
    await idle(t, r2.id);
    expect((await steps(r2.id))[0]).toMatchObject({ status: 'stopped', endedAt: expect.any(String) });
  });

  it('hides the turn token, paths outside the folder and control characters, whatever the agent does', async () => {
    let token = '';
    const room = await turn((say, input) => {
      token = input.mcp!.token;
      say({ key: '1', kind: 'command', status: 'done', detail: `curl -H "X: ${token}"\n\u001b[31mred\u202Egnp` });
      say({ key: '2', kind: 'read', status: 'done', path: path.resolve(input.cwd, '..', '..', 'private-notes.txt') });
      say({ key: '3', kind: 'change', status: 'done', files: [{ path: path.join(input.cwd, 'a', 'b.txt'), change: 'added' }, { path: '../secret-plan.txt', change: 'deleted' }] });
      say({ key: '4', kind: 'command', status: 'done', detail: 'x'.repeat(50_000) });
      say({ key: '5', status: 'done' }); // unknown and without a kind
    });
    const all = await steps(room.id);
    const text = JSON.stringify(all);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/private-notes|secret-plan|\\u001b/);
    expect(all).toHaveLength(4);
    expect(all[0]!.detail).toContain('[U+202E]');
    expect(all[1]!.detail).toBe('a file outside this project');
    expect(all[2]).toMatchObject({ files: [{ path: 'a/b.txt', change: 'added' }], detail: 'a file outside this project' });
    expect(all[3]!.detail!.length).toBeLessThanOrEqual(500);
  });
});

describe('cleaning', () => {
  it.each([
    ['export OPENAI_API_KEY=abc123def', 'abc123def'],
    ["$env:MY_TOKEN = 'short one'", 'short one'],
    ['mysql --password hunter22 -u me', 'hunter22'],
    ['tool --api-key=zzz999', 'zzz999'],
    ['curl -H "Authorization: Bearer abcdef.123456"', 'abcdef.123456'],
    ['git clone https://me:pa55@host/x', 'pa55'],
    ['git clone https://ghtoken@host/x', 'ghtoken'],
    [`echo ghp_${'a1B2'.repeat(9)}`, 'a1B2a1B2'],
    [`echo sk-ant-${'abcd'.repeat(6)}`, 'abcdabcd'],
    [`echo ghp_${'a1B2'.repeat(4)}\u0000${'a1B2'.repeat(5)}`, 'a1B2a1B2'], // split by a control character
    [`send ${'aB3'.repeat(15)}`, 'aB3aB3'],
    ['cat <<X\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc', 'MIIabc'],
    ['{"password": "pw12345"}', 'pw12345'],
    ['value-from-env-123', 'value-from-env-123'],
  ])('hides the secret in %j', (raw, secret) => {
    const out = cleanDetail(raw, secretEnvValues({ SOME_SECRET: 'value-from-env-123', PATH: '/usr/bin' }))!;
    expect(out).toContain(HIDDEN);
    expect(out).not.toContain(secret);
  });

  it('leaves ordinary commands alone', () => {
    for (const s of ['ffmpeg -i clip.mov -t 10 short.mp4', 'npm test', 'git show 4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'node src/tokenizer/keyboard.js', 'https://example.com/a'])
      expect(cleanDetail(s)).toBe(s);
    expect(cleanDetail('  \n ')).toBeNull();
    expect(cleanDetail({ a: 1 })).toBeNull();
  });

  it('stays fast on hostile text', () => {
    const start = performance.now();
    for (const s of ['a'.repeat(200_000), 'key '.repeat(50_000), '-'.repeat(100_000), 'token="'.repeat(20_000), '://'.repeat(50_000)]) cleanDetail(s);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('drops what follows an address and keeps paths inside the folder', () => {
    expect(cleanUrl('https://u:p@example.com/a?token=x#y')).toBe('https://example.com/a');
    expect(cleanUrl('data:text/html,secret')).toBe('data:…');
    expect(cleanUrl('not an address?x=1')).toBe('not an address');
    const cwd = path.resolve('/work/app');
    expect(relativePath('src/a.ts', cwd)).toBe('src/a.ts');
    expect(relativePath(path.join(cwd, '..foo'), cwd)).toBe('..foo');
    for (const p of ['../x', path.resolve('/work/app2/x'), '', 5]) expect(relativePath(p, cwd)).toBeNull();
  });
});

describe('reading the CLIs', () => {
  // Shapes recorded from Claude Code 2.1.358 and Codex CLI 0.180.0 on Windows, shortened.
  const claude = (lines: object[]) => {
    const out: ActivityUpdate[] = [];
    const s = new ClaudeSteps((u) => out.push(u));
    for (const l of lines) s.line(l as Record<string, unknown>);
    return out;
  };
  const use = (id: string, name: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input, caller: { type: 'direct' } }] } });
  const result = (id: string, is_error?: boolean, tool_use_result?: object) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'OUTPUT', is_error }] }, tool_use_result });

  it('reads Claude Code tool calls, results and refusals, and never contents or output', () => {
    const out = claude([
      use('1', 'Write', { file_path: 'C:\\p\\new.txt', content: 'CONTENT' }),
      result('1', undefined, { type: 'create', content: 'CONTENT' }),
      use('2', 'PowerShell', { command: 'npm config set a 1', description: 'd' }),
      result('2', true),
      use('3', 'mcp__mail__send', { body: 'ARGUMENT' }),
      { type: 'result', permission_denials: [{ tool_name: 'PowerShell', tool_use_id: '2', tool_input: {} }] },
    ]);
    expect(out).toEqual([
      { key: '1', status: 'running', kind: 'change', files: [{ path: 'C:\\p\\new.txt', change: 'changed' }] },
      { key: '1', status: 'done', created: true },
      { key: '2', status: 'running', kind: 'command', detail: 'npm config set a 1' },
      { key: '2', status: 'failed' },
      { key: '3', status: 'running', kind: 'tool', detail: 'send (mail)' },
      { key: '2', status: 'refused' },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/CONTENT|OUTPUT|ARGUMENT/);
  });

  it('survives lines it does not understand', () => {
    const odd = [{}, { type: 'assistant' }, { type: 'assistant', message: { content: 'x' } }, { type: 'user', message: null }, { type: 'result', permission_denials: 3 }, use('1', 'Read', { file_path: 7 })];
    expect(claude(odd)).toEqual([{ key: '1', status: 'running', kind: 'read', path: null }]);
    const out: ActivityUpdate[] = [];
    const s = new CodexSteps((u) => out.push(u));
    for (const l of [{ type: 'item.started' }, { type: 'item.started', item: { id: 'a', type: 'tool_call', tool: 'exec' } }, { type: 'item.completed', item: { id: 'b', type: 'reasoning', text: 'PRIVATE' } }]) s.line(l);
    expect(out).toEqual([]);
  });

  it('reads Codex items, without the shell around a command', () => {
    const out: ActivityUpdate[] = [];
    const s = new CodexSteps((u) => out.push(u));
    const command = '"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -NoProfile -Command \'node --version\'';
    s.line({ type: 'item.started', item: { id: '1', type: 'command_execution', command, status: 'in_progress' } });
    s.line({ type: 'item.completed', item: { id: '1', type: 'command_execution', command, aggregated_output: 'OUTPUT', exit_code: 1, status: 'failed' } });
    s.line({ type: 'item.completed', item: { id: '2', type: 'file_change', changes: [{ path: 'a', kind: 'add' }, { path: 'b', kind: 'delete' }], status: 'completed' } });
    s.line({ type: 'item.completed', item: { id: '3', type: 'command_execution', command: 'x', status: 'declined' } });
    expect(out).toEqual([
      { key: '1', status: 'running', kind: 'command', detail: 'node --version' },
      { key: '1', status: 'failed', kind: 'command', detail: 'node --version' },
      { key: '2', status: 'done', kind: 'change', files: [{ path: 'a', change: 'added' }, { path: 'b', change: 'deleted' }] },
      { key: '3', status: 'refused', kind: 'command', detail: 'x' },
    ]);
    expect(unwrapShell('bash -lc ls')).toBe('ls');
    expect(unwrapShell('/bin/bash -lc "ls -a"')).toBe('ls -a');
    expect(unwrapShell('npm test')).toBe('npm test');
  });
});
