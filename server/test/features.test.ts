import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Driver, TurnInput } from '../src/adapters/types.js';
import { rawToolResult, type Feature, type FeatureHost, type FeatureTool, type TurnAdditions, type TurnContext } from '../src/features/feature.js';
import type { RoomFile } from '../src/features/files/types.js';
import { HubError, type FeatureEvent, type Message, type Room } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, until, type TestApp } from './helpers.js';

let t: TestApp | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

async function start(make: (host: FeatureHost) => Omit<Feature, 'name'>, opts: Parameters<typeof startTestApp>[0] = {}): Promise<TestApp> {
  return (t = await startTestApp({ features: [(host) => ({ name: 'test', ...make(host) })], ...opts }));
}

async function mcp(key: string): Promise<Client> {
  const client = new Client({ name: 'tester', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${t!.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}

/** Provider gpt, run by the test. */
const gpt = (run: (i: TurnInput) => Promise<void>): { gpt: Driver } => ({
  gpt: {
    provider: 'gpt',
    detect: async () => ({ available: true, reason: null, model: null }),
    run: async (i) => {
      await run(i);
      i.onDelta('ok');
      return { inputTokens: null, outputTokens: null };
    },
  },
});

const FILE: RoomFile = {
  id: 'f1', roomId: 'r', messageId: null, name: 'a.png', size: 1, sha256: '', kind: 'image', mime: 'image/png',
  from: { kind: 'user', id: null, name: 'You' }, reviewed: true, grokBots: false, createdAt: '',
};

describe('feature seams', () => {
  it('routes need the browser session; status, errors and raw bodies work; open is outside /api', async () => {
    await start(() => ({
      routes(add) {
        add('POST', '/api/test/:id', ({ params, body }) => ({ id: params[0], body }));
        add('POST', '/api/test-ok', () => ({ ok: true }), { status: 200 });
        add('GET', '/api/test-bad', () => {
          throw new HubError(409, 'nope', 'No');
        });
        add('PUT', '/api/test-raw', async ({ req, res }) => {
          let n = 0;
          for await (const c of req) n += (c as Buffer).length;
          res.writeHead(200).end(String(n));
        }, { raw: true });
      },
      open(_req, res, url) {
        if (url.pathname !== '/media/ticket') return false;
        res.writeHead(200).end('media');
        return true;
      },
    }));
    expect(await t!.api('POST', '/api/test/x', { a: 1 })).toEqual({ status: 201, body: { id: 'x', body: { a: 1 } } });
    expect((await t!.api('POST', '/api/test-ok')).status).toBe(200);
    expect(await t!.api('GET', '/api/test-bad')).toEqual({ status: 409, body: { error: { code: 'nope', message: 'No' } } });
    // Not JSON and over the JSON limit: a raw route reads it itself.
    const raw = await fetch(`${t!.base}/api/test-raw`, { method: 'PUT', body: Buffer.alloc(3_000_000), headers: { authorization: `Bearer ${t!.session}` } });
    expect(await raw.text()).toBe('3000000');
    for (const p of ['/api/test-bad', '/api/test-raw']) expect((await fetch(t!.base + p, { method: p.endsWith('raw') ? 'PUT' : 'GET' })).status).toBe(401);
    expect(await (await fetch(`${t!.base}/media/ticket`)).text()).toBe('media');
    // Not taken by the feature: the web app's own page, or 404 when it isn't built.
    expect(await (await fetch(`${t!.base}/media/other`)).text()).not.toBe('media');
    expect((await fetch(`${t!.base}/media/ticket`, { headers: { 'x-forwarded-for': '1.2.3.4' } })).status).toBe(403);
  });

  it('adds to a turn only what it may, and sees the turn from start to end', async () => {
    let seen!: TurnInput;
    const log: string[] = [];
    let ctx!: TurnContext;
    const askOwner = { waiting: () => false };
    await start(
      () => ({
        beforeTurn(turn) {
          ctx = turn;
          return { prompt: ['EXTRA RULE'], input: { askOwner, readDirs: ['/a'], images: ['/i'], access: 'edit', cwd: '/evil', allowedCommands: ['rm'], reviewHold: false } } as TurnAdditions;
        },
        onActivity: (_turn, u) => void log.push(u.key),
        afterTurn(_turn, final) {
          log.push(final.status);
          throw new Error('broken feature');
        },
      }),
      { drivers: gpt(async (i) => { seen = i; i.onActivity!({ key: 'k', status: 'done' }); }) },
    );
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const room = await createRoom(t!, { agentIds: ['gpt'] });
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: 'go' });
    await idle(t!, room.id);
    expect(seen).toMatchObject({ askOwner, readDirs: ['/a'], images: ['/i'], allowedCommands: [], reviewHold: false, cwd: ctx.cwd });
    expect(seen.cwd).not.toBe('/evil');
    expect(seen.prompt).toContain('EXTRA RULE');
    expect(ctx).toMatchObject({ roomId: room.id, agentId: 'gpt', afk: false, secrets: [seen.mcp!.token] });
    expect(log).toEqual(['k', 'complete']);
    expect((await messages(t!, room.id)).at(-1)).toMatchObject({ status: 'complete', text: 'ok' });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('broken feature'));
  });

  it('fails the turn when a feature cannot prepare it, and never starts the agent', async () => {
    const run = vi.fn(async () => {});
    await start(() => ({ beforeTurn: async () => { throw new Error('The files are gone'); } }), { drivers: gpt(run) });
    const room = await createRoom(t!, { agentIds: ['gpt'] });
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: 'go' });
    await idle(t!, room.id);
    expect((await messages(t!, room.id)).at(-1)).toMatchObject({ status: 'failed', error: 'The files are gone' });
    expect(run).not.toHaveBeenCalled();
  });

  it('gives agents in a turn its tools, and the owner key only those for everyone', async () => {
    const got: Record<string, unknown> = {};
    await start(
      (host) => ({
        tools: (): FeatureTool[] => [
          { name: 'mine', title: 'm', description: 'm', inputSchema: { roomId: z.string().optional() }, call: (a, c) => ({ room: host.toolRoom(c.caller, a.roomId) }) },
          { name: 'open_to_all', title: 'o', description: 'o', inputSchema: {}, for: 'everyone', call: (_a, c) => (c.progress('x'), rawToolResult({ content: [{ type: 'text', text: 'fixed' }] })) },
        ],
      }),
      {
        drivers: gpt(async (i) => {
          const c = await mcp(i.mcp!.token);
          got.tools = (await c.listTools()).tools.map((x) => x.name);
          got.own = await c.callTool({ name: 'mine', arguments: {} });
          got.other = await c.callTool({ name: 'mine', arguments: { roomId: other.id } });
          await c.close();
        }),
      },
    );
    const other = await createRoom(t!);
    const room = await createRoom(t!, { agentIds: ['gpt'] });
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: 'go' });
    await idle(t!, room.id);
    expect(got.tools).toEqual(expect.arrayContaining(['mine', 'open_to_all', 'read_messages']));
    expect(got.own).toMatchObject({ structuredContent: { room: room.id } });
    expect(got.other).toMatchObject({ isError: true });
    const owner = await mcp(t!.ownerKey);
    const names = (await owner.listTools()).tools.map((x) => x.name);
    expect(names).toContain('open_to_all');
    expect(names).not.toContain('mine');
    expect(await owner.callTool({ name: 'open_to_all', arguments: {} })).toMatchObject({ content: [{ text: 'fixed' }] });
    await owner.close();
  });

  it('puts files on messages, in events and REST alike, and allows a message with only files', async () => {
    const on = new Map<string, RoomFile[]>();
    const gone: string[] = [];
    await start(() => ({
      filesOf: (id) => on.get(id) ?? [],
      userMessage(_room, body) {
        if (body.fileIds === undefined) return;
        if (body.fileIds !== 'good') throw new HubError(400, 'unknown_file', 'No such file');
        return { allowEmptyText: true, attach: (id) => void on.set(id, [FILE]) };
      },
      roomDeleted: (id) => void gone.push(id),
    }));
    const room = await createRoom(t!, { agentIds: ['mock-a'] });
    const s = await openSocket(t!, room.id);
    const sent = await t!.api<Message>('POST', `/api/rooms/${room.id}/messages`, { text: '', fileIds: 'good' });
    expect(sent).toMatchObject({ status: 201, body: { text: '', files: [FILE] } });
    const ev = await s.waitFor((e) => e.type === 'message.created');
    expect(ev).toEqual({ type: 'message.created', message: sent.body });
    expect((await messages(t!, room.id))[0]).toEqual(sent.body);
    expect((await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: 'x', fileIds: 'bad' })).status).toBe(400);
    expect((await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: '' })).status).toBe(400);
    await idle(t!, room.id);
    await t!.api('DELETE', `/api/rooms/${room.id}`);
    expect(gone).toEqual([room.id]);
  });

  it('sends events to the room, and to the app-wide socket only when asked; locks the folder', async () => {
    let host!: FeatureHost;
    await start((h) => ((host = h), {}));
    const room = await createRoom(t!, { agentIds: ['mock-a'] });
    const app = await openSocket(t!);
    const inRoom = await openSocket(t!, room.id);
    const ev = (id: string) => ({ type: 'activity.updated', activity: { id } }) as unknown as FeatureEvent;
    host.emit(ev('room'), room.id);
    host.emit(ev('both'), room.id, { appWide: true });
    await app.waitFor((e) => e.type === 'activity.updated');
    await inRoom.waitFor((e) => e.type === 'activity.updated' && e.activity.id === 'both');
    expect(app.events.filter((e) => e.type === 'activity.updated')).toEqual([ev('both')]);
    expect(inRoom.events.filter((e) => e.type === 'activity.updated')).toHaveLength(2);
    expect(await host.reviewHold(room.id)).toBe(false);
    const release = await host.lockFolder(room.id, new AbortController().signal);
    const second = new AbortController();
    const waiting = host.lockFolder(room.id, second.signal);
    second.abort();
    await expect(waiting).rejects.toThrow();
    release();
    (await host.lockFolder(room.id, new AbortController().signal))();
    expect(() => host.room('nope')).toThrow(HubError);
  });

  it('sends turn.ended once per turn, app-wide too, also for turns that never reach the agent', async () => {
    let mode: 'ok' | 'fail' | 'hang' = 'ok';
    const drivers = gpt(async (i) => {
      if (mode === 'fail') throw new Error('broke');
      if (mode === 'hang') await new Promise((_, no) => i.signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));
    });
    let available = true;
    drivers.gpt.detect = async () => ({ available, reason: available ? null : 'Not installed', model: null });
    let host!: FeatureHost;
    await start((h) => ((host = h), {}), { drivers });
    const folder = mkdtempSync(path.join(tmpdir(), 'hub-ended-'));
    try {
      const room = await createRoom(t!, { agentIds: ['gpt'], projectPath: folder, access: 'edit' });
      const app = await openSocket(t!);
      const inRoom = await openSocket(t!, room.id);
      const ended = (s: typeof app) => s.events.filter((e) => e.type === 'turn.ended');
      const say = (text = 'go') => t!.api('POST', `/api/rooms/${room.id}/messages`, { text });
      const lastId = async () => (await messages(t!, room.id)).filter((m) => m.author.kind === 'agent').at(-1)!.id;
      const want: unknown[] = [];
      const check = async (status: string, messageId: string | null) => {
        want.push({ type: 'turn.ended', roomId: room.id, agentId: 'gpt', messageId, status });
        await until(() => ended(app).length >= want.length && ended(inRoom).length >= want.length);
        expect(ended(app)).toEqual(want);
        expect(ended(inRoom)).toEqual(want);
      };

      await say();
      await idle(t!, room.id);
      await check('complete', await lastId());
      const types = inRoom.events.map((e) => e.type);
      expect(types.indexOf('turn.ended')).toBeGreaterThan(types.lastIndexOf('message.updated'));

      mode = 'fail';
      await say();
      await idle(t!, room.id);
      await check('failed', await lastId());

      mode = 'hang';
      await say();
      await until(() => inRoom.events.filter((e) => e.type === 'message.created' && e.message.status === 'streaming').length === 3);
      await t!.api('POST', `/api/rooms/${room.id}/stop`);
      await idle(t!, room.id);
      await check('stopped', await lastId());

      // Stopped while it waits for the folder: it never had a message.
      const release = await host.lockFolder(room.id, new AbortController().signal);
      await say();
      await t!.api('POST', `/api/rooms/${room.id}/stop`);
      await check('stopped', null);
      release();
      await idle(t!, room.id);

      // Unavailable: fails before the agent starts, with a message that says why.
      available = false;
      await t!.app.hub.refreshAgentOptions();
      await say();
      await idle(t!, room.id);
      await check('failed', await lastId());
      expect((await messages(t!, room.id)).at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('Not installed') });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("offers commands: 'ask' only when a feature can ask; other rooms and older databases have 'off'", async () => {
    await start(() => ({}));
    const room = await createRoom(t!);
    expect(room.commands).toBe('off');
    expect(await t!.api('PATCH', `/api/rooms/${room.id}`, { commands: 'ask' })).toMatchObject({ status: 400, body: { error: { code: 'not_available' } } });
    expect((await t!.api('PATCH', `/api/rooms/${room.id}`, { commands: 'yes' })).status).toBe(400);
    expect((await t!.api('PATCH', `/api/rooms/${room.id}`, { commands: 'off' })).status).toBe(200);
    await t!.close();
    await start(() => ({ offersCommands: true }));
    const r2 = await createRoom(t!, { commands: 'ask' });
    expect(r2.commands).toBe('ask');
    expect((await t!.api<Room[]>('GET', '/api/rooms')).body[0]!.commands).toBe('ask');
  });
});
