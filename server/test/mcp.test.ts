import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent, Message, Room, Task } from '../src/types.js';
import { createRoom, idle, messages, startTestApp, until, type TestApp } from './helpers.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let t: TestApp | undefined;
const clients: Client[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  if (t) await t.close();
  t = undefined;
});

async function connectHttp(name = 'test-client'): Promise<Client> {
  const c = new Client({ name, version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${t!.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t!.ownerKey}` } } }));
  clients.push(c);
  return c;
}

async function connectStdio(port: number, name = 'stdio-client'): Promise<Client> {
  const c = new Client({ name, version: '1.0.0' });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.PORT = String(port);
  env.AGENT_HUB_OWNER_KEY = t?.ownerKey ?? 'no-hub-' + 'k'.repeat(40);
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/mcp-stdio.ts'],
      cwd: SERVER_DIR,
      env,
      stderr: 'pipe',
    }),
  );
  clients.push(c);
  return c;
}

interface CallOut<T> {
  isError: boolean;
  text: string;
  json: T;
}

async function call<T = unknown>(c: Client, name: string, args: Record<string, unknown> = {}): Promise<CallOut<T>> {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content.map((p) => p.text).join('');
  let json: T = undefined as T;
  if (!r.isError) json = JSON.parse(text) as T;
  return { isError: !!r.isError, text, json };
}

function rawPost(port: number, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(t ? { authorization: `Bearer ${t.ownerKey}` } : {}), ...headers },
      },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
      }),
    );
  });
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('MCP over Streamable HTTP', () => {
  it('lists exactly the twenty tools, rooms and agents', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();
    const { tools } = await c.listTools();
    expect(tools.map((x) => x.name).sort()).toEqual(
      ['ask_agent', 'create_task', 'list_agents', 'list_rooms', 'list_tasks', 'post_message', 'read_messages', 'request_approval', 'update_task', 'start_team', 'finish_team', 'list_teams', 'share_branch', 'merge_bot_branch', 'search_memory', 'remember', 'finish_afk', 'afk_note', 'record_lesson', 'record_review', 'review_diff'].sort(),
    );
    for (const tool of tools) expect(tool.description?.length).toBeGreaterThan(20);

    const rooms = await call<Room[]>(c, 'list_rooms');
    expect(rooms.isError).toBe(false);
    expect(rooms.json.map((r) => r.id)).toEqual([room.id]);
    expect(rooms.json).toEqual((await t.api('GET', '/api/rooms')).body);

    const agents = await call<Agent[]>(c, 'list_agents');
    expect(agents.json.map((a) => a.id)).toEqual(expect.arrayContaining(['mock-a', 'mock-b']));
  });

  it('post_message with a mention starts a turn; without one it does not', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();

    const quiet = await call<Message>(c, 'post_message', { roomId: room.id, text: 'just a note' });
    expect(quiet.isError).toBe(false);
    expect(quiet.json.author).toEqual({ kind: 'agent', id: null, name: 'test-client (MCP)' });
    expect(t.app.hub.isActive(room.id)).toBe(false);
    expect((await messages(t, room.id)).length).toBe(1);

    const posted = await call<Message>(c, 'post_message', { roomId: room.id, text: '@mock-a hi there', replyTo: quiet.json.id });
    expect(posted.json.author).toEqual({ kind: 'agent', id: null, name: 'test-client (MCP)' });
    expect(posted.json.replyTo).toBe(quiet.json.id);
    await until(async () => (await messages(t!, room.id)).some((m) => m.author.id === 'mock-a' && m.status === 'complete'));
    await idle(t, room.id);
    const msgs = await messages(t, room.id);
    expect(msgs.map((m) => [m.author.name, m.text])).toEqual([
      ['test-client (MCP)', 'just a note'],
      ['test-client (MCP)', '@mock-a hi there'],
      [expect.any(String), 'echo: mock-a hi there'],
    ]);

    const read = await call<Message[]>(c, 'read_messages', { roomId: room.id });
    expect(read.json).toEqual(msgs);
    const page = await call<Message[]>(c, 'read_messages', { roomId: room.id, before: msgs[2]!.id, limit: 1 });
    expect(page.json.map((m) => m.id)).toEqual([msgs[1]!.id]);
    const bad = await call(c, 'read_messages', { roomId: room.id, before: 'nope' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/^invalid_cursor: /);
    const missing = await call(c, 'post_message', { roomId: 'no-such-room', text: 'x' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/^not_found: /);
  });

  it('ask_agent returns the completed reply', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();
    const r = await call<Message>(c, 'ask_agent', { roomId: room.id, agentId: 'mock-a', text: '[mock:say hello back]' });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ roomId: room.id, text: 'hello back', status: 'complete', author: { kind: 'agent', id: 'mock-a' } });
    const msgs = await messages(t, room.id);
    expect(msgs[0]!.author).toEqual({ kind: 'agent', id: null, name: 'test-client (MCP)' });
  });

  it('ask_agent rejects timeouts outside 1 to 600', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();
    for (const timeoutSeconds of [0, 601]) {
      const r = await call(c, 'ask_agent', { roomId: room.id, agentId: 'mock-a', text: 'hi', timeoutSeconds });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/timeoutSeconds must be 1 to 600/);
    }
    expect(await messages(t, room.id)).toEqual([]);
  });

  it('ask_agent returns the reply as it stands on timeout, and the turn continues', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();
    const r = await call<Message>(c, 'ask_agent', { roomId: room.id, agentId: 'mock-a', text: '[mock:slow]', timeoutSeconds: 1 });
    expect(r.isError).toBe(false);
    expect(r.json.status).toBe('streaming');
    expect(r.json.author.id).toBe('mock-a');
    expect(t.app.hub.isActive(room.id)).toBe(true);
    const later = await until(async () => {
      const m = (await messages(t!, room.id)).find((x) => x.id === r.json.id);
      return m && m.text.length > r.json.text.length ? m : null;
    });
    expect(later.status).toBe('streaming');
    await t.api('POST', `/api/rooms/${room.id}/stop`);
    await idle(t, room.id);
  });

  it('ask_agent in a paused room returns an error', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '[mock:loop]' });
    await until(async () => (await t!.api<Room[]>('GET', '/api/rooms')).body.find((r) => r.id === room.id)?.paused, 20_000);
    await idle(t, room.id);
    const r = await call(c, 'ask_agent', { roomId: room.id, agentId: 'mock-a', text: 'still there?' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^room_paused: /);
  });

  it('creates, updates and lists tasks', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp();
    const created = await call<Task>(c, 'create_task', { roomId: room.id, title: 'Write tests', assigneeId: 'mock-a' });
    expect(created.json).toMatchObject({ roomId: room.id, title: 'Write tests', assigneeId: 'mock-a', status: 'todo' });
    const updated = await call<Task>(c, 'update_task', { taskId: created.json.id, status: 'doing', assigneeId: null });
    expect(updated.json).toMatchObject({ id: created.json.id, title: 'Write tests', assigneeId: null, status: 'doing' });
    const list = await call<Task[]>(c, 'list_tasks', { roomId: room.id });
    expect(list.json).toEqual([updated.json]);
    expect(list.json).toEqual((await t.api('GET', `/api/rooms/${room.id}/tasks`)).body);
    const bad = await call(c, 'update_task', { taskId: 'nope', title: 'x' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/^not_found: /);
  });

  it("an empty client name gives 'MCP client (MCP)'", async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectHttp('');
    const r = await call<Message>(c, 'post_message', { roomId: room.id, text: 'hello' });
    expect(r.json.author).toEqual({ kind: 'agent', id: null, name: 'MCP client (MCP)' });
  });

  it('rejects a bad Host or Origin, and unknown sessions', async () => {
    t = await startTestApp();
    const host = await rawPost(t.port, { host: 'evil.example' });
    expect(host.status).toBe(403);
    expect(JSON.parse(host.body).error.code).toBe('forbidden_host');
    const origin = await rawPost(t.port, { origin: 'http://evil.example' });
    expect(origin.status).toBe(403);
    expect(JSON.parse(origin.body).error.code).toBe('forbidden_origin');
    const gone = await rawPost(t.port, { 'mcp-session-id': 'not-a-session' });
    expect(gone.status).toBe(404);
    expect(JSON.parse(gone.body)).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } });
    const ok = await rawPost(t.port, {});
    expect(ok.status).toBe(200);
    // Without the owner key, or with a wrong one, /mcp refuses.
    for (const authorization of ['', 'Bearer wrong-key', `Basic ${t.ownerKey}`]) {
      const r = await rawPost(t.port, { authorization });
      expect(r.status).toBe(401);
      expect(JSON.parse(r.body).error.code).toBe('not_signed_in');
    }
  });
});

describe('MCP over stdio', () => {
  it('works when started from any folder, as Claude Code and Codex do', async () => {
    // Build the stdio entry the way the README tells owners to run it.
    execFileSync(process.execPath, [path.join(SERVER_DIR, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], { cwd: SERVER_DIR });
    t = await startTestApp();
    const room = await createRoom(t);
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'agent-hub-cwd-'));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env.PORT = String(t.port);
    env.AGENT_HUB_OWNER_KEY = t.ownerKey;
    const c = new Client({ name: 'elsewhere', version: '1.0.0' });
    try {
      await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(SERVER_DIR, 'dist', 'mcp-stdio.js')], cwd: elsewhere, env, stderr: 'pipe' }));
      clients.push(c);
      const rooms = await call<Room[]>(c, 'list_rooms');
      expect(rooms.json.map((r) => r.id)).toEqual([room.id]);
      const tools = (await c.listTools()).tools;
      expect(tools.find((x) => x.name === 'list_rooms')!.description).toMatch(/what another agent/);
      expect(tools.find((x) => x.name === 'read_messages')!.description).toMatch(/what another agent said/);
    } finally {
      await c.close().catch(() => {});
      // The child may take a moment to exit and release the folder.
      for (let i = 0; i < 20; i++) {
        try {
          rmSync(elsewhere, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }
  }, 120_000);

  it('forwards to the running hub with the stdio client name', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const c = await connectStdio(t.port, 'stdio-client');
    expect((await c.listTools()).tools).toHaveLength(21);
    const rooms = await call<Room[]>(c, 'list_rooms');
    expect(rooms.isError).toBe(false);
    expect(rooms.json.map((r) => r.id)).toEqual([room.id]);
    const posted = await call<Message>(c, 'post_message', { roomId: room.id, text: '@mock-b hello' });
    expect(posted.json.author).toEqual({ kind: 'agent', id: null, name: 'stdio-client (MCP)' });
    await idle(t, room.id);
    const msgs = await messages(t, room.id);
    expect(msgs.map((m) => m.text)).toEqual(['@mock-b hello', 'echo: mock-b hello']);
    const asked = await call<Message>(c, 'ask_agent', { roomId: room.id, agentId: 'mock-a', text: '[mock:say done]' });
    expect(asked.json).toMatchObject({ text: 'done', status: 'complete' });
  }, 60_000);

  it('says the hub is not running when nothing listens', async () => {
    const port = await freePort();
    const c = await connectStdio(port);
    const r = await call(c, 'list_rooms');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('not running');
    expect(r.text).toContain(`http://127.0.0.1:${port}/mcp`);
    expect(r.text).toContain('npm start');
  }, 60_000);
});
