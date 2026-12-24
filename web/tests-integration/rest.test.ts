// @vitest-environment node
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import { startHarness, waitFor, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return 'ok';
}

function rawGet(path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: h.server.port, path, headers, setHost: !('Host' in headers) }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('seed data', () => {
  it('has many projects and rooms, every provider, an unavailable agent, tasks and usage', async () => {
    const [agents, rooms] = await Promise.all([h.api.agents(), h.api.rooms()]);
    expect(new Set(agents.map((a) => a.provider))).toEqual(new Set(['claude', 'gemini', 'grok', 'grokbot', 'gpt', 'mock']));
    const unavailable = agents.filter((a) => a.status === 'unavailable');
    expect(unavailable.length).toBeGreaterThanOrEqual(1);
    expect(unavailable[0].statusReason).toBeTruthy();
    expect(new Set(rooms.map((r) => r.projectPath).filter(Boolean)).size).toBeGreaterThanOrEqual(5);
    expect(rooms.length).toBeGreaterThanOrEqual(10);
    expect(rooms.some((r) => r.agentIds.length === 0)).toBe(true);
    // Phase 2 seed adds team rooms and their helpers; ordinary rooms have no team.
    expect(rooms.filter((r) => r.team === null).every((r) => r.webAccess === true)).toBe(true);
    for (const a of agents) {
      expect(a).toHaveProperty('busyRoomIds');
      expect(a).toHaveProperty('webhookHost');
      expect(a).toHaveProperty('hasWebhookKey');
      expect(typeof a.hasFreeApiKey).toBe('boolean');
      if (a.teamRoomId !== null) expect(rooms.find((r) => r.id === a.teamRoomId)?.team).toBeTruthy();
    }
    expect((await h.api.tasks('tessera-chat-ui')).length).toBeGreaterThan(0);
    const usage = await h.api.usage('tessera-chat-ui');
    expect(usage.some((u) => u.inputTokens === null)).toBe(true);
    expect(usage.some((u) => (u.inputTokens ?? 0) > 0)).toBe(true);
  });

  it('pages messages oldest first with before and limit', async () => {
    const latest = await h.api.messages('long-history', { limit: 50 });
    expect(latest).toHaveLength(50);
    expect(latest.at(-1)?.text).toBe('75 squared is **5625**.');
    const older = await h.api.messages('long-history', { before: latest[0].id, limit: 200 });
    expect(older).toHaveLength(100);
    expect(older.at(-1)?.id).not.toBe(latest[0].id);
    expect(await code(h.api.messages('long-history', { before: 'nope' }))).toBe('400 invalid_cursor');
    expect(await code(h.api.messages('long-history', { limit: 0 }))).toBe('400 invalid_limit');
  });
});

describe('agents', () => {
  it('makes ids from names, never reuses them, and reserves all', async () => {
    expect((await h.api.createAgent({ name: 'Café Bot!', provider: 'claude' })).id).toBe('cafe-bot');
    expect((await h.api.createAgent({ name: 'cafe bot', provider: 'gpt' })).id).toBe('cafe-bot-2');
    await h.api.deleteAgent('cafe-bot');
    expect((await h.api.createAgent({ name: 'Café Bot', provider: 'claude' })).id).toBe('cafe-bot-3');
    expect((await h.api.createAgent({ name: 'All', provider: 'grok' })).id).toBe('all-2');
    expect((await h.api.createAgent({ name: '!!!', provider: 'grok' })).id).toBe('grok-2');
    const renamed = await h.api.updateAgent('cafe-bot-2', { name: 'Totally different' });
    expect(renamed.id).toBe('cafe-bot-2');
  });

  it('treats a blank model as the provider default and keeps it when left out', async () => {
    expect((await h.api.createAgent({ name: 'M', provider: 'gpt', model: '   ' })).model).toBeNull();
    expect((await h.api.updateAgent('m', { model: 'gpt-5' })).model).toBe('gpt-5');
    expect((await h.api.updateAgent('m', { name: 'M2' })).model).toBe('gpt-5');
    expect((await h.api.updateAgent('m', { model: '' })).model).toBeNull();
    await h.api.updateAgent('m', { model: 'gpt-5' });
    const res = await fetch(`${h.server.url}/api/agents/m`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: null }),
    });
    expect(((await res.json()) as { model: string | null }).model).toBeNull();
  });

  it('returns the listed error codes', async () => {
    expect(await code(h.api.createAgent({ name: '', provider: 'claude' }))).toBe('400 invalid_name');
    expect(await code(h.api.createAgent({ name: 'x'.repeat(81), provider: 'claude' }))).toBe('400 invalid_name');
    expect(await code(h.api.createAgent({ name: 'X', provider: 'nope' as 'claude' }))).toBe('400 invalid_provider');
    expect(await code(h.api.createAgent({ name: 'X', provider: 'grokbot', webhookUrl: 'http://a.example/x', webhookKey: 'k' }))).toBe(
      '400 invalid_webhook',
    );
    expect(await code(h.api.createAgent({ name: 'X', provider: 'grokbot', webhookUrl: 'https://192.168.1.2/x', webhookKey: 'k' }))).toBe(
      '400 invalid_webhook',
    );
    expect(await code(h.api.createAgent({ name: 'X', provider: 'grokbot', webhookUrl: 'https://a.example/x' }))).toBe('400 invalid_webhook');
    expect(await code(h.api.createAgent({ name: 'X', provider: 'claude', webhookUrl: 'https://a.example/x', webhookKey: 'k' }))).toBe(
      '400 invalid_webhook',
    );
    expect(await code(h.api.updateAgent('mock-a', { name: 'Y' }))).toBe('409 builtin_agent');
    expect(await code(h.api.deleteAgent('mock-b'))).toBe('409 builtin_agent');
    h.server.hub.setCredentialStoreDown(true);
    expect(await code(h.api.createAgent({ name: 'X', provider: 'grokbot', webhookUrl: 'https://a.example/x', webhookKey: 'k' }))).toBe(
      '503 credential_store_unavailable',
    );
    const bot = (await h.api.agents()).find((a) => a.id === 'grok-bot')!;
    expect(bot.status).toBe('unavailable');
    expect(bot.statusReason).toMatch(/credential store/);
  });

  it('deleting an agent removes it from rooms, unassigns tasks and keeps its messages', async () => {
    await h.api.deleteAgent('claude-reviewer');
    const rooms = await h.api.rooms();
    expect(rooms.some((r) => r.agentIds.includes('claude-reviewer'))).toBe(false);
    const sqlite = rooms.find((r) => r.id === 'hub-sqlite')!;
    expect(sqlite.agentIds).toEqual([]);
    const msgs = await h.api.messages('hub-sqlite');
    expect(msgs.some((m) => m.author.name === 'Claude (reviewer)')).toBe(true);
    await h.api.sendMessage('hub-sqlite', { text: 'anyone?' });
    const after = await h.api.messages('hub-sqlite');
    expect(after.at(-1)?.author.kind).toBe('system');
    expect(after.at(-1)?.text).toMatch(/no agents/);
    await h.api.createTask('tessera-chat-ui', { title: 'Review', assigneeId: 'gpt' });
    await h.api.deleteAgent('gpt');
    expect((await h.api.tasks('tessera-chat-ui')).every((t) => t.assigneeId !== 'gpt')).toBe(true);
  });
});

describe('rooms and tasks', () => {
  it('validates rooms', async () => {
    expect(await code(h.api.createRoom({ name: 'R', agentIds: [] }))).toBe('400 invalid_agent');
    expect(await code(h.api.createRoom({ name: 'R', agentIds: ['ghost'] }))).toBe('400 invalid_agent');
    expect(await code(h.api.createRoom({ name: 'R', agentIds: ['claude'], projectPath: 'relative/path' }))).toBe('400 invalid_project_path');
    expect(await code(h.api.createRoom({ name: 'R', agentIds: ['claude'], projectPath: 'C:\\' }))).toBe('400 invalid_project_path');
    expect(await code(h.api.createRoom({ name: 'R', agentIds: ['claude'], projectPath: 'C:\\Windows\\System32' }))).toBe(
      '400 invalid_project_path',
    );
    const r = await h.api.createRoom({ name: 'R', agentIds: ['claude', 'gemini'], projectPath: 'C:\\Users\\owner\\code\\x' });
    expect(r).toMatchObject({ access: 'read', recall: true, paused: false, shareToGitHub: false, team: null });
    expect((await h.api.updateRoom(r.id, { recall: false })).recall).toBe(false);
    expect((await h.api.createRoom({ name: 'R3', agentIds: ['claude'], recall: false })).recall).toBe(false);
    expect(await code(h.api.updateRoom(r.id, { agentIds: [] }))).toBe('400 invalid_agent');
    expect((await h.api.updateRoom(r.id, { access: 'edit', name: 'R2' })).access).toBe('edit');
    expect(await code(h.api.messages('missing-room'))).toBe('404 not_found');
  });

  it('creates and updates tasks', async () => {
    const t = await h.api.createTask('scratchpad', { title: 'Pick a name', assigneeId: 'grok' });
    expect(t.status).toBe('todo');
    const u = await h.api.updateTask(t.id, { status: 'done', assigneeId: null });
    expect(u).toMatchObject({ status: 'done', assigneeId: null });
    expect(await code(h.api.createTask('scratchpad', { title: 'X', assigneeId: 'ghost' }))).toBe('400 invalid_agent');
  });

  it('failNext injects a failure once', async () => {
    h.server.failNext({ method: 'GET', path: '/api/rooms', status: 500, code: 'boom' });
    expect(await code(h.api.rooms())).toBe('500 boom');
    expect(await code(h.api.rooms())).toBe('ok');
  });
});

describe('Host, Origin and proxy checks', () => {
  it('rejects unexpected headers', async () => {
    const port = h.server.port;
    expect((await rawGet('/api/health', { Host: `127.0.0.1:${port}` })).status).toBe(200);
    expect((await rawGet('/api/health', { Host: `localhost:${port}`, Origin: 'http://localhost:5173' })).status).toBe(200);
    const bad = await rawGet('/api/health', { Host: `evil.example:${port}` });
    expect(bad.status).toBe(403);
    expect(JSON.parse(bad.body).error.code).toBe('forbidden_host');
    expect(JSON.parse((await rawGet('/api/health', { Host: `127.0.0.1:${port}`, Origin: 'null' })).body).error.code).toBe('forbidden_origin');
    expect(JSON.parse((await rawGet('/api/health', { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' })).body).error.code).toBe(
      'forbidden_origin',
    );
    expect(JSON.parse((await rawGet('/api/health', { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '1.2.3.4' })).body).error.code).toBe(
      'forbidden_proxy',
    );
    expect(JSON.parse((await rawGet('/api/health', { Host: `127.0.0.1:${port}`, 'CF-Connecting-IP': '1.2.3.4' })).body).error.code).toBe(
      'forbidden_proxy',
    );
  });
});

describe('turn-taking', () => {
  it('queues mentions in order, @all in agentIds order, ignores code and self-mentions', async () => {
    const room = await h.api.createRoom({ name: 'Order', agentIds: ['mock-b', 'mock-a'] });
    await h.api.sendMessage(room.id, { text: '`@mock-a` first\n```\n@mock-b\n```\n@all @mock-b [mock:say done]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const replies = (await h.api.messages(room.id)).filter((m) => m.author.kind === 'agent');
    expect(replies.map((m) => m.author.id)).toEqual(['mock-b', 'mock-a']);
  });
});
