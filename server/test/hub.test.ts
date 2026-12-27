import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { Store } from '../src/db.js';
import { slugify } from '../src/hub.js';
import { PUBLISH_RULE } from '../src/prompt.js';
import type { Agent, HubEvent, Message, Room, Task, Usage } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, until, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const extra: TestApp[] = [];
afterEach(async () => {
  await t?.close();
  t = undefined;
  for (const x of extra.splice(0)) await x.close();
});

const post = (roomId: string, text: string) => t!.api<Message>('POST', `/api/rooms/${roomId}/messages`, { text });
const agentMessages = (msgs: Message[]) => msgs.filter((m) => m.author.kind === 'agent');

function rawRequest(port: number, opts: { method?: string; path: string; headers?: Record<string, string> }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: opts.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('REST basics', () => {
  it('health, seeded agents and mock agents', async () => {
    t = await startTestApp();
    const h = await t.api<{ ok: boolean; version: string }>('GET', '/api/health');
    expect(h.status).toBe(200);
    expect(h.body.ok).toBe(true);
    expect(typeof h.body.version).toBe('string');
    const agents = (await t.api<Agent[]>('GET', '/api/agents')).body;
    expect(agents.map((a) => a.id)).toEqual(['claude', 'gemini', 'grok', 'gpt', 'mock-a', 'mock-b']);
    const claude = agents.find((a) => a.id === 'claude')!;
    expect(claude.status).toBe('unavailable');
    expect(claude.statusReason).toBeTruthy();
    const mock = agents.find((a) => a.id === 'mock-a')!;
    expect(mock).toMatchObject({ provider: 'mock', status: 'ready', statusReason: null, busyRoomIds: [], instructions: '', webhookHost: null, hasWebhookKey: false, teamRoomId: null });
  });

  it('mock agents are hidden without MOCK_AGENTS', async () => {
    t = await startTestApp({ mockAgents: false });
    const agents = (await t.api<Agent[]>('GET', '/api/agents')).body;
    expect(agents.map((a) => a.id)).toEqual(['claude', 'gemini', 'grok', 'gpt']);
  });

  it('rooms: create, list, patch, delete and validation', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { name: 'Alpha' });
    expect(room).toMatchObject({ name: 'Alpha', projectPath: null, agentIds: ['mock-a', 'mock-b'], paused: false, access: 'read', recall: true, shareToGitHub: false, team: null });
    expect((await t.api<Room[]>('GET', '/api/rooms')).body.map((r) => r.id)).toEqual([room.id]);
    const patched = await t.api<Room>('PATCH', `/api/rooms/${room.id}`, { name: 'Beta', agentIds: ['mock-b'], access: 'edit' });
    expect(patched.body).toMatchObject({ name: 'Beta', agentIds: ['mock-b'], access: 'edit' });
    expect((await t.api('POST', '/api/rooms', { name: 'x', agentIds: [] })).body).toMatchObject({ error: { code: 'invalid_agent' } });
    expect((await t.api('POST', '/api/rooms', { name: 'x', agentIds: ['nope'] })).body).toMatchObject({ error: { code: 'invalid_agent' } });
    expect((await t.api('PATCH', `/api/rooms/${room.id}`, { agentIds: [] })).status).toBe(400);
    for (const bad of ['relative/path', path.join(t.dataDir, 'missing'), path.parse(process.cwd()).root]) {
      const r = await t.api('POST', '/api/rooms', { name: 'x', agentIds: ['mock-a'], projectPath: bad });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ error: { code: 'invalid_project_path' } });
    }
    if (process.platform === 'win32') {
      const r = await t.api('POST', '/api/rooms', { name: 'x', agentIds: ['mock-a'], projectPath: 'C:\\Windows' });
      expect(r.body).toMatchObject({ error: { code: 'invalid_project_path' } });
    }
    const ok = await t.api<Room>('POST', '/api/rooms', { name: 'p', agentIds: ['mock-a'], projectPath: t.dataDir });
    expect(ok.status).toBe(201);
    expect(ok.body.projectPath).toBe(path.resolve(t.dataDir));
    expect((await t.api('DELETE', `/api/rooms/${room.id}`)).status).toBe(204);
    expect((await t.api('GET', `/api/rooms/${room.id}/messages`)).status).toBe(404);
    expect((await t.api('GET', '/api/nothing')).status).toBe(404);
  });

  it('messages: paging, cursor and limit validation', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    for (let i = 0; i < 3; i++) {
      await post(room.id, `n${i} [mock:say ok${i}]`);
      await idle(t, room.id);
    }
    const all = await messages(t, room.id);
    expect(all.map((m) => m.text)).toEqual(['n0 [mock:say ok0]', 'ok0', 'n1 [mock:say ok1]', 'ok1', 'n2 [mock:say ok2]', 'ok2']);
    const last2 = (await t.api<Message[]>('GET', `/api/rooms/${room.id}/messages?limit=2`)).body;
    expect(last2.map((m) => m.text)).toEqual(['n2 [mock:say ok2]', 'ok2']);
    const before = (await t.api<Message[]>('GET', `/api/rooms/${room.id}/messages?limit=2&before=${last2[0]!.id}`)).body;
    expect(before.map((m) => m.text)).toEqual(['n1 [mock:say ok1]', 'ok1']);
    expect((await t.api('GET', `/api/rooms/${room.id}/messages?before=msg_nope`)).body).toMatchObject({ error: { code: 'invalid_cursor' } });
    expect((await t.api('GET', `/api/rooms/${room.id}/messages?limit=0`)).status).toBe(400);
    expect((await t.api('GET', `/api/rooms/${room.id}/messages?limit=201`)).status).toBe(400);
    expect(all[1]!.replyTo).toBe(all[0]!.id);
    expect((await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '' })).status).toBe(400);
  });

  it('tasks and usage', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const task = await t.api<Task>('POST', `/api/rooms/${room.id}/tasks`, { title: 'Write tests', assigneeId: 'mock-a' });
    expect(task.status).toBe(201);
    expect(task.body).toMatchObject({ title: 'Write tests', assigneeId: 'mock-a', status: 'todo', roomId: room.id });
    const upd = await t.api<Task>('PATCH', `/api/tasks/${task.body.id}`, { status: 'doing', assigneeId: null });
    expect(upd.body).toMatchObject({ status: 'doing', assigneeId: null });
    expect((await t.api('PATCH', `/api/tasks/${task.body.id}`, { status: 'nope' })).status).toBe(400);
    expect((await t.api('POST', `/api/rooms/${room.id}/tasks`, { title: 'x', assigneeId: 'ghost' })).status).toBe(400);
    expect((await t.api<Task[]>('GET', `/api/rooms/${room.id}/tasks`)).body).toHaveLength(1);
    await post(room.id, 'hi');
    await idle(t, room.id);
    const usage = (await t.api<Usage[]>('GET', `/api/rooms/${room.id}/usage`)).body;
    expect(usage).toContainEqual({ agentId: 'mock-a', turns: 1, inputTokens: null, outputTokens: null });
    expect(usage).toContainEqual({ agentId: 'mock-b', turns: 0, inputTokens: null, outputTokens: null });
  });
});

describe('agents', () => {
  it('ids come from names, are never reused, and all is reserved', async () => {
    t = await startTestApp();
    expect(slugify('  Ünïcödé Rëviewer!! ')).toBe('unicode-reviewer');
    expect(slugify('x'.repeat(50))).toHaveLength(40);
    const mk = (name: string, provider = 'claude') => t!.api<Agent>('POST', '/api/agents', { name, provider, instructions: 'Review code' });
    const a = await mk('Claude');
    expect(a.status).toBe(201);
    expect(a.body.id).toBe('claude-2');
    expect(a.body.instructions).toBe('Review code');
    expect((await mk('All')).body.id).toBe('all-2');
    expect((await mk('!!!', 'gemini')).body.id).toBe('gemini-2');
    const del = await t.api('DELETE', '/api/agents/claude-2');
    expect(del.status).toBe(204);
    expect((await mk('Claude')).body.id).toBe('claude-3');
    const renamed = await t.api<Agent>('PATCH', '/api/agents/claude-3', { name: 'Reviewer', model: 'some-model', instructions: '' });
    expect(renamed.body).toMatchObject({ id: 'claude-3', name: 'Reviewer', model: 'some-model', instructions: '' });
    // A blank, empty or null model means the provider default and is returned as null.
    for (const model of [null, '', '   ']) {
      const set = await t.api<Agent>('PATCH', '/api/agents/claude-3', { model: 'm1' });
      expect(set.body.model).toBe('m1');
      expect((await t.api<Agent>('PATCH', '/api/agents/claude-3', { name: 'Keep' })).body.model).toBe('m1');
      expect((await t.api<Agent>('PATCH', '/api/agents/claude-3', { model })).body.model).toBeNull();
      expect((await t.api<Agent>('POST', '/api/agents', { name: 'M', provider: 'gpt', model })).body.model).toBeNull();
    }
    expect((await mk('')).body).toMatchObject({ error: { code: 'invalid_name' } });
    expect((await mk('y'.repeat(81))).body).toMatchObject({ error: { code: 'invalid_name' } });
    expect((await mk('x', 'cohere')).body).toMatchObject({ error: { code: 'invalid_provider' } });
    expect((await t.api('POST', '/api/agents', { name: 'x', provider: 'claude', webhookUrl: 'https://example.com' })).body).toMatchObject({
      error: { code: 'invalid_webhook' },
    });
    expect((await t.api('PATCH', '/api/agents/mock-a', { name: 'x' })).body).toMatchObject({ error: { code: 'builtin_agent' } });
    expect((await t.api('DELETE', '/api/agents/mock-a')).status).toBe(409);
    expect((await t.api('DELETE', '/api/agents/nope')).status).toBe(404);
  });

  it('grokbot webhook rules and write-only fields', async () => {
    t = await startTestApp();
    const bad = async (body: Record<string, unknown>) =>
      (await t!.api('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', ...body })).body;
    expect(await bad({ webhookKey: 'k' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    expect(await bad({ webhookUrl: 'https://example.com/hook' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    expect(await bad({ webhookUrl: 'http://example.com/hook', webhookKey: 'k' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    expect(await bad({ webhookUrl: 'https://127.0.0.1/hook', webhookKey: 'k' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    expect(await bad({ webhookUrl: 'https://192.168.1.10/hook', webhookKey: 'k' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    expect(await bad({ webhookUrl: 'https://[::1]/hook', webhookKey: 'k' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    expect(await bad({ webhookUrl: 'https://localhost/hook', webhookKey: 'k' })).toMatchObject({ error: { code: 'invalid_webhook' } });
    // A public address literal needs no DNS lookup.
    const ok = await t.api<Agent>('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'https://8.8.8.8/hook/secret-path', webhookKey: 'key-123' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ id: 'bot', provider: 'grokbot', webhookHost: '8.8.8.8', hasWebhookKey: true, status: 'unavailable' });
    expect(ok.body.statusReason).toMatch(/connection is off/i);
    expect(JSON.stringify(ok.body)).not.toContain('secret-path');
    expect(JSON.stringify(ok.body)).not.toContain('key-123');
    expect(t.secrets.values.get('bot')).toBe('key-123');
    t.secrets.failing = true;
    const fail = await t.api('PATCH', '/api/agents/bot', { webhookKey: 'new' });
    expect(fail.status).toBe(503);
    expect(fail.body).toMatchObject({ error: { code: 'credential_store_unavailable' } });
    t.secrets.failing = false;
    expect((await t.api('DELETE', '/api/agents/bot')).status).toBe(204);
    expect(t.secrets.values.has('bot')).toBe(false);
  });

  it('deleting an agent stops its turn, leaves rooms and unassigns tasks', async () => {
    t = await startTestApp();
    const extraAgent = await t.api<Agent>('POST', '/api/agents', { name: 'Helper', provider: 'claude' });
    const room = await createRoom(t, { agentIds: ['mock-a', extraAgent.body.id] });
    const task = (await t.api<Task>('POST', `/api/rooms/${room.id}/tasks`, { title: 't', assigneeId: extraAgent.body.id })).body;
    const sock = await openSocket(t);
    await t.api('DELETE', `/api/agents/${extraAgent.body.id}`);
    await sock.waitFor((e) => e.type === 'agent.deleted' && e.agentId === extraAgent.body.id);
    const r = (await t.api<Room[]>('GET', '/api/rooms')).body.find((x) => x.id === room.id)!;
    expect(r.agentIds).toEqual(['mock-a']);
    expect((await t.api<Task[]>('GET', `/api/rooms/${room.id}/tasks`)).body.find((x) => x.id === task.id)!.assigneeId).toBeNull();
    sock.close();
  });

  it('a room left empty asks for an agent', async () => {
    t = await startTestApp();
    const a = (await t.api<Agent>('POST', '/api/agents', { name: 'Solo', provider: 'gpt' })).body;
    const room = await createRoom(t, { agentIds: [a.id] });
    await t.api('DELETE', `/api/agents/${a.id}`);
    await post(room.id, 'anyone?');
    const msgs = await messages(t, room.id);
    expect(msgs.at(-1)).toMatchObject({ author: { kind: 'system' } });
    expect(msgs.at(-1)!.text).toMatch(/no agents/i);
  });

  it('an unavailable agent fails its turn with the reason and the queue continues', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a', 'claude'] });
    await post(room.id, '@claude @mock-a [mock:say done]');
    await idle(t, room.id);
    const msgs = agentMessages(await messages(t, room.id));
    expect(msgs.map((m) => [m.author.id, m.status])).toEqual([
      ['claude', 'failed'],
      ['mock-a', 'complete'],
    ]);
    expect(msgs[0]!.error).toMatch(/turned off/);
  });
});

describe('WebSocket streaming', () => {
  it('streams created, delta with offsets and updated', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    const sock = await openSocket(t, room.id);
    const sent = await post(room.id, 'stream please');
    const done = (await sock.waitFor((e) => e.type === 'message.updated')) as Extract<HubEvent, { type: 'message.updated' }>;
    expect(done.message).toMatchObject({ status: 'complete', text: 'echo: stream please', author: { kind: 'agent', id: 'mock-a', name: 'Mock A' }, replyTo: sent.body.id });
    const created = sock.events.filter((e) => e.type === 'message.created') as Extract<HubEvent, { type: 'message.created' }>[];
    expect(created[0]!.message.id).toBe(sent.body.id);
    expect(created[1]!.message).toMatchObject({ status: 'streaming', text: '' });
    const deltas = sock.events.filter((e) => e.type === 'message.delta') as Extract<HubEvent, { type: 'message.delta' }>[];
    expect(deltas.length).toBeGreaterThan(1);
    let text = '';
    for (const d of deltas) {
      expect(d.offset).toBe(text.length);
      text += d.text;
    }
    expect(text).toBe('echo: stream please');
    expect(sock.events.some((e) => e.type === 'usage.updated')).toBe(true);
    expect(sock.events.some((e) => e.type === 'agent.updated' && e.agent.id === 'mock-a' && e.agent.status === 'busy' && e.agent.busyRoomIds[0] === room.id)).toBe(true);
    sock.close();
  });

  it('GET messages returns the text so far of a streaming message', async () => {
    t = await startTestApp({ mockSlowMs: 2000 });
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    const sock = await openSocket(t, room.id);
    await post(room.id, '[mock:slow]');
    await sock.waitFor((e) => e.type === 'message.delta' && e.offset > 0);
    const streaming = (await messages(t, room.id)).find((m) => m.status === 'streaming')!;
    expect(streaming.text.startsWith('slow')).toBe(true);
    await idle(t, room.id);
    sock.close();
  });

  it('app-wide socket gets agent and room events and turn.ended, never the conversation', async () => {
    t = await startTestApp();
    const sock = await openSocket(t);
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    await post(room.id, 'hi');
    await idle(t, room.id);
    await sock.waitFor((e) => e.type === 'agent.updated' && e.agent.status === 'ready');
    expect(sock.events.some((e) => e.type === 'room.updated' && e.room.id === room.id)).toBe(true);
    expect(sock.events.every((e) => e.type.startsWith('agent.') || e.type.startsWith('room.') || e.type === 'turn.ended')).toBe(true);
    sock.close();
  });

  it('closes with 4404 for an unknown room and after room.deleted', async () => {
    t = await startTestApp();
    const missing = await openSocket(t, 'room_missing');
    expect(await missing.closeCode).toBe(4404);
    const room = await createRoom(t);
    const sock = await openSocket(t, room.id);
    await t.api('DELETE', `/api/rooms/${room.id}`);
    expect(await sock.closeCode).toBe(4404);
    expect(sock.events.at(-1)).toEqual({ type: 'room.deleted', roomId: room.id });
  });
});

describe('turn-taking', () => {
  it('no mention goes to the first agent; mentions queue in order written', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-b', 'mock-a'] });
    await post(room.id, 'plain');
    await idle(t, room.id);
    expect(agentMessages(await messages(t, room.id)).map((m) => m.author.id)).toEqual(['mock-b']);
    await post(room.id, '@Mock-A then (@mock-b) and @mock-a again');
    await idle(t, room.id);
    expect(agentMessages(await messages(t, room.id)).map((m) => m.author.id)).toEqual(['mock-b', 'mock-a', 'mock-b']);
  });

  it('@all addresses every agent in agentIds order', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-b', 'mock-a'] });
    await post(room.id, '@all hello');
    await idle(t, room.id);
    expect(agentMessages(await messages(t, room.id)).map((m) => m.author.id)).toEqual(['mock-b', 'mock-a']);
  });

  it('mentions in code, emails and unknown agents do not start turns', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a', 'mock-b'] });
    await post(room.id, 'see `@mock-b` and\n```\n@mock-b\n```\nmail me@mock-b.dev @ghost');
    await idle(t, room.id);
    const msgs = await messages(t, room.id);
    expect(msgs.map((m) => m.author.kind)).toEqual(['user', 'system']);
    expect(msgs[1]!.text).toContain('@ghost');
  });

  it('hand-off: an agent mentioning another starts its turn; self-mention does nothing', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    await post(room.id, '@mock-a `[mock:say @mock-a me, over to @mock-b]`');
    await idle(t, room.id);
    const msgs = agentMessages(await messages(t, room.id));
    expect(msgs.map((m) => [m.author.id, m.text])).toEqual([
      ['mock-a', '@mock-a me, over to @mock-b'],
      ['mock-b', 'echo: mock-a me, over to mock-b'],
    ]);
    expect(msgs[1]!.replyTo).toBe(msgs[0]!.id);
  });

  it('a user message while turns are queued joins the end of the queue', async () => {
    t = await startTestApp({ mockSlowMs: 400 });
    const room = await createRoom(t);
    await post(room.id, '@mock-a [mock:slow]');
    await until(() => t!.app.hub.isActive(room.id));
    await post(room.id, '@mock-b second');
    await idle(t, room.id);
    expect(agentMessages(await messages(t, room.id)).map((m) => m.author.id)).toEqual(['mock-a', 'mock-b']);
  });

  it('pauses after 8 agent turns in a row, and a user message resumes', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const sock = await openSocket(t, room.id);
    await post(room.id, '@mock-a [mock:loop]');
    await sock.waitFor((e) => e.type === 'room.updated' && e.room.paused);
    await idle(t, room.id);
    const msgs = await messages(t, room.id);
    expect(agentMessages(msgs)).toHaveLength(8);
    expect(msgs.at(-1)!.author.kind).toBe('system');
    expect(msgs.at(-1)!.text).toMatch(/Paused after 8/);
    // MCP-style and agent messages start nothing while paused; the user resumes.
    const r = await t.api<Room[]>('GET', '/api/rooms');
    expect(r.body[0]!.paused).toBe(true);
    await post(room.id, '@mock-b [mock:say back]');
    await sock.waitFor((e) => e.type === 'room.updated' && !e.room.paused);
    await idle(t, room.id);
    expect((await messages(t, room.id)).at(-1)!.text).toBe('back');
    sock.close();
  });

  it('failed turns count and report the error', async () => {
    t = await startTestApp();
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    await post(room.id, '[mock:fail]');
    await idle(t, room.id);
    const m = agentMessages(await messages(t, room.id))[0]!;
    expect(m).toMatchObject({ status: 'failed', error: 'mock failure' });
    expect((await t.api<Usage[]>('GET', `/api/rooms/${room.id}/usage`)).body).toContainEqual({ agentId: 'mock-a', turns: 1, inputTokens: null, outputTokens: null });
  });

  it('stop cancels the running turn and drops the queue', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const sock = await openSocket(t, room.id);
    await post(room.id, '@mock-a @mock-b [mock:slow]');
    await sock.waitFor((e) => e.type === 'message.delta');
    const stop = await t.api('POST', `/api/rooms/${room.id}/stop`);
    expect(stop.status).toBe(204);
    const upd = (await sock.waitFor((e) => e.type === 'message.updated')) as Extract<HubEvent, { type: 'message.updated' }>;
    expect(upd.message.status).toBe('stopped');
    await idle(t, room.id);
    const msgs = agentMessages(await messages(t, room.id));
    expect(msgs.map((m) => [m.author.id, m.status])).toEqual([['mock-a', 'stopped']]);
    expect((await t.api('POST', `/api/rooms/${room.id}/stop`)).status).toBe(204);
    sock.close();
  });

  it('removing a busy agent from the room stops its turn', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const sock = await openSocket(t, room.id);
    await post(room.id, '@mock-a [mock:slow]');
    await sock.waitFor((e) => e.type === 'message.delta');
    await t.api('PATCH', `/api/rooms/${room.id}`, { agentIds: ['mock-b'] });
    const upd = (await sock.waitFor((e) => e.type === 'message.updated')) as Extract<HubEvent, { type: 'message.updated' }>;
    expect(upd.message.status).toBe('stopped');
    sock.close();
  });

  it('different rooms run at the same time', async () => {
    t = await startTestApp({ mockSlowMs: 600 });
    const r1 = await createRoom(t, { agentIds: ['mock-a'] });
    const r2 = await createRoom(t, { agentIds: ['mock-a'] });
    await post(r1.id, '[mock:slow]');
    await post(r2.id, '[mock:slow]');
    await until(async () => {
      const a = (await t!.api<Agent[]>('GET', '/api/agents')).body.find((x) => x.id === 'mock-a')!;
      return a.busyRoomIds.length === 2;
    });
    await idle(t, r1.id);
    await idle(t, r2.id);
  });

  it('edit turns in nested folders run one at a time, read turns do not wait', async () => {
    t = await startTestApp({ mockSlowMs: 500 });
    const outer = mkdtempSync(path.join(tmpdir(), 'hub-lock-'));
    const inner = path.join(outer, 'Sub');
    mkdirSync(inner);
    try {
      const a = await createRoom(t, { agentIds: ['mock-a'], projectPath: outer, access: 'edit' });
      const b = await createRoom(t, { agentIds: ['mock-a'], projectPath: process.platform === 'win32' ? inner.toUpperCase() : inner, access: 'edit' });
      const c = await createRoom(t, { agentIds: ['mock-b'], projectPath: inner, access: 'read' });
      await post(a.id, '[mock:slow]');
      await until(() => t!.app.hub.getAgent('mock-a')!.busyRoomIds.includes(a.id));
      await post(b.id, '[mock:slow]');
      await post(c.id, '[mock:slow]');
      await until(() => t!.app.hub.getAgent('mock-b')!.busyRoomIds.includes(c.id));
      // b waits for a: it has no message yet.
      expect(agentMessages(await messages(t, b.id))).toHaveLength(0);
      await idle(t, a.id);
      await until(async () => agentMessages(await messages(t!, b.id)).length === 1);
      await idle(t, b.id);
      await idle(t, c.id);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe('prompts', () => {
  it('include the publishing rule, author kinds, instructions and access', async () => {
    t = await startTestApp();
    const prompts: string[] = [];
    const driver = (t.app.hub as unknown as { drivers: Record<string, { run: (i: { prompt: string }) => Promise<unknown> }> }).drivers.mock!;
    const orig = driver.run.bind(driver);
    driver.run = async (input) => {
      prompts.push(input.prompt);
      return orig(input as never);
    };
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    await post(room.id, 'first');
    await idle(t, room.id);
    await post(room.id, 'second');
    await idle(t, room.id);
    const p = prompts.at(-1)!;
    expect(p).toContain(PUBLISH_RULE);
    expect(p).toContain('author kind is "user"');
    expect(p).toContain('[user] You: first');
    expect(p).toContain('[agent] Mock A: echo: first');
    expect(p).toContain('Message to answer, from [user] You:');
    expect(p).toContain('@mock-a');
  });
});

describe('security', () => {
  it('rejects bad Host, bad Origin, Origin null and proxy headers on /api, /mcp and /ws', async () => {
    t = await startTestApp();
    const port = t.port;
    const okHost = `127.0.0.1:${port}`;
    const cases: [Record<string, string>, number, string][] = [
      [{ host: 'evil.example' }, 403, 'forbidden_host'],
      [{ host: `127.0.0.1:${port + 1}` }, 403, 'forbidden_host'],
      [{ host: okHost, origin: 'http://evil.example' }, 403, 'forbidden_origin'],
      [{ host: okHost, origin: 'null' }, 403, 'forbidden_origin'],
      [{ host: okHost, 'x-forwarded-for': '1.2.3.4' }, 403, 'forbidden_proxy'],
      [{ host: okHost, forwarded: 'for=1.2.3.4' }, 403, 'forbidden_proxy'],
      [{ host: okHost, 'x-real-ip': '1.2.3.4' }, 403, 'forbidden_proxy'],
      [{ host: okHost, 'cf-connecting-ip': '1.2.3.4' }, 403, 'forbidden_proxy'],
    ];
    for (const p of ['/api/health', '/mcp']) {
      for (const [headers, status, code] of cases) {
        const r = await rawRequest(port, { method: p === '/mcp' ? 'POST' : 'GET', path: p, headers });
        expect([p, headers, r.status]).toEqual([p, headers, status]);
        expect(JSON.parse(r.body).error.code).toBe(code);
      }
    }
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, 'http://localhost:5173', 'http://127.0.0.1:5173']) {
      expect((await rawRequest(port, { path: '/api/health', headers: { host: okHost, origin } })).status).toBe(200);
    }
    expect((await rawRequest(port, { path: '/api/health', headers: { host: `localhost:${port}` } })).status).toBe(200);
    for (const [headers, , code] of cases) {
      const err = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
        ws.on('unexpected-response', (_req, res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => resolve(`${res.statusCode} ${JSON.parse(b).error.code}`));
        });
        ws.on('open', () => resolve('open'));
        ws.on('error', () => {});
      });
      expect(err).toBe(`403 ${code}`);
    }
  });

  it('listens on 127.0.0.1 only', async () => {
    t = await startTestApp();
    const addr = t.app.server.address();
    expect(typeof addr === 'object' && addr?.address).toBe('127.0.0.1');
  });
});

describe('restart', () => {
  it('messages left streaming become failed', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hub-restart-'));
    try {
      // A previous run that stopped mid-turn left this in the database.
      mkdirSync(dataDir, { recursive: true });
      const store = new Store(path.join(dataDir, 'hub.sqlite'));
      const now = new Date().toISOString();
      store.insertRoom({ id: 'room_1', name: 'r', projectPath: null, agentIds: ['mock-a'], paused: false, createdAt: now, access: 'read', recall: true, shareToGitHub: false, webAccess: true, commands: 'off', team: null });
      store.insertMessage({ id: 'msg_1', roomId: 'room_1', author: { kind: 'agent', id: 'mock-a', name: 'Mock A' }, text: 'half', status: 'streaming', error: null, replyTo: null, createdAt: now, files: [] });
      store.close();
      const second = await startTestApp({ dataDir });
      try {
        const msgs = await messages(second, 'room_1');
        expect(msgs).toHaveLength(1);
        expect(msgs[0]).toMatchObject({ status: 'failed', error: 'The server restarted', text: 'half' });
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('deleted seeded agents do not come back', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hub-seed-'));
    try {
      const first = await startTestApp({ dataDir });
      await first.api('DELETE', '/api/agents/gemini');
      await first.close();
      const second = await startTestApp({ dataDir });
      try {
        expect((await second.api<Agent[]>('GET', '/api/agents')).body.map((a) => a.id)).not.toContain('gemini');
        expect((await second.api<Agent>('POST', '/api/agents', { name: 'Gemini', provider: 'gemini' })).body.id).toBe('gemini-2');
        } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('web app', () => {
  it('shows a short page when web/dist is missing', async () => {
    t = await startTestApp({ webDist: null });
    const r = await fetch(`${t.base}/`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('npm run build');
    expect((await t.api('GET', '/api/nope')).status).toBe(404);
  });

  it('serves web/dist with a CSP, falls back to index.html, and blocks traversal', async () => {
    const dist = mkdtempSync(path.join(tmpdir(), 'hub-web-'));
    try {
      mkdirSync(path.join(dist, 'assets'));
      const { writeFileSync } = await import('node:fs');
      writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>app</title>');
      writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)');
      t = await startTestApp({ webDist: dist });
      const index = await fetch(`${t.base}/`);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain('<title>app</title>');
      const csp = index.headers.get('content-security-policy')!;
      // Strict: the page holds the session token, so only its own scripts run and it talks only to itself.
      const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
      expect(directives['default-src']).toEqual(["'none'"]);
      expect(directives['script-src']).toEqual(["'self'"]);
      expect(csp).not.toMatch(/unsafe-eval|'unsafe-inline'[^;]*;?\s*$|script-src[^;]*unsafe/);
      expect(directives['connect-src']).toEqual([`http://127.0.0.1:${t.port}`, `ws://127.0.0.1:${t.port}`, `http://localhost:${t.port}`, `ws://localhost:${t.port}`]);
      for (const k of ['object-src', 'base-uri', 'form-action', 'frame-ancestors']) expect(directives[k], k).toEqual(["'none'"]);
      // Images, fonts and styles only from the app itself: nothing in a message loads from another site.
      expect(directives['img-src']).toEqual(["'self'", 'data:', 'blob:']);
      expect(directives['font-src']).toEqual(["'self'"]);
      expect(directives['style-src']).toEqual(["'self'"]);
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)|\*/);
      expect(index.headers.get('x-content-type-options')).toBe('nosniff');
      expect(index.headers.get('referrer-policy')).toBe('no-referrer');
      const js = await fetch(`${t.base}/assets/app.js`);
      expect(js.headers.get('content-type')).toMatch(/javascript/);
      expect((await fetch(`${t.base}/rooms/abc`)).status).toBe(200);
      expect((await fetch(`${t.base}/missing.js`)).status).toBe(404);
      expect((await rawRequest(t.port, { path: '/..%2f..%2fpackage.json', headers: { host: `127.0.0.1:${t.port}` } })).status).toBe(404);
      expect((await rawRequest(t.port, { path: '/', headers: { host: 'evil.example' } })).status).toBe(403);
      expect((await fetch(`${t.base}/api/health`)).status).toBe(200);
      expect((await t.api('GET', '/api/nope')).status).toBe(404);
    } finally {
      await t?.close();
      t = undefined;
      rmSync(dist, { recursive: true, force: true });
    }
  });
});
