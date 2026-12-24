import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppOptions } from '../src/app.js';
import type { Agent, Message, Room } from '../src/types.js';
import { checkWebhookUrl, localWebhooksAllowed } from '../src/webhook-url.js';
import { createRoom, idle, startTestApp, type TestApp } from './helpers.js';

const GATEWAY_TOKEN = 'gateway-token-' + 'r'.repeat(40);
let t: TestApp | undefined;
let gwPort = 0;
const clients: Client[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function start(opts: Partial<AppOptions> = {}): Promise<TestApp> {
  gwPort = await freePort();
  t = await startTestApp({ gateway: { port: gwPort, token: GATEWAY_TOKEN, publicHost: `127.0.0.1:${gwPort}` }, allowUnsafeWebhooks: true, ...opts });
  return t;
}

async function bot(name = 'Bot'): Promise<Agent> {
  // The webhook is never called in these tests: no message mentions the bot.
  const r = await t!.api<Agent>('POST', '/api/agents', { name, provider: 'grokbot', webhookUrl: 'http://127.0.0.1:9/hook', webhookKey: 'k-' + name });
  expect(r.status).toBe(201);
  return r.body;
}

async function recall(args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const c = new Client({ name: 'grok', version: '1.0.0' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gwPort}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${GATEWAY_TOKEN}` } } }),
  );
  clients.push(c);
  const r = (await c.callTool({ name: 'recall', arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!r.isError, text: r.content.map((p) => p.text).join('') };
}

const listed = async () => JSON.parse((await recall()).text) as { id: string; name: string }[];

async function say(roomId: string, text: string): Promise<void> {
  await t!.api('POST', `/api/rooms/${roomId}/messages`, { text: `@mock-a [mock:say ${text}]` });
  await idle(t!, roomId);
}

describe('recall', () => {
  it('lists and reads only rooms with recall on and a Grok Bot in them now', async () => {
    await start();
    const b = await bot();
    const withBot = await createRoom(t!, { name: 'Design', agentIds: ['mock-a', b.id] });
    expect(withBot.recall).toBe(true);
    const off = await createRoom(t!, { name: 'Secret', agentIds: ['mock-a', b.id], recall: false });
    expect(off.recall).toBe(false);
    const noBot = await createRoom(t!, { name: 'Plain', agentIds: ['mock-a'] });
    await say(withBot.id, 'decided blue');
    await say(off.id, 'hidden');
    await say(noBot.id, 'not shared');

    expect(await listed()).toEqual([{ id: withBot.id, name: 'Design' }]);
    const read = await recall({ room: 'design', limit: 5 });
    expect(read.isError).toBe(false);
    const msgs = JSON.parse(read.text) as Message[];
    expect(msgs.map((m) => m.text)).toContain('decided blue');
    expect(msgs.length).toBeLessThanOrEqual(5);

    const unknown = await recall({ room: 'Nope' });
    for (const name of ['Secret', off.id, 'Plain', noBot.id]) {
      const r = await recall({ room: name });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(unknown.text);
    }
    expect((await recall({ room: 'Design', limit: 0 })).isError).toBe(true);
    expect((await recall({ room: 'Design', limit: 51 })).isError).toBe(true);

    // The owner turns it on and off.
    expect((await t!.api<Room>('PATCH', `/api/rooms/${off.id}`, { recall: true })).body.recall).toBe(true);
    expect((await listed()).map((r) => r.name).sort()).toEqual(['Design', 'Secret']);
    expect((await t!.api('PATCH', `/api/rooms/${off.id}`, { recall: 'yes' })).status).toBe(400);
  });

  it('stops at once when the last Grok Bot is removed or deleted, and resumes when one is added', async () => {
    await start();
    const b1 = await bot('One');
    const b2 = await bot('Two');
    const room = await createRoom(t!, { name: 'Room', agentIds: ['mock-a', b1.id, b2.id] });
    await say(room.id, 'hello');
    expect(await listed()).toHaveLength(1);

    await t!.api('PATCH', `/api/rooms/${room.id}`, { agentIds: ['mock-a', b2.id] });
    expect(await listed()).toHaveLength(1);
    await t!.api('PATCH', `/api/rooms/${room.id}`, { agentIds: ['mock-a'] });
    expect(await listed()).toEqual([]);
    expect((await recall({ room: 'Room' })).isError).toBe(true);

    // The setting is kept and applies again with a bot.
    await t!.api('PATCH', `/api/rooms/${room.id}`, { agentIds: ['mock-a', b2.id] });
    expect(await listed()).toHaveLength(1);
    expect((await t!.api('DELETE', `/api/agents/${b2.id}`)).status).toBe(204);
    expect(await listed()).toEqual([]);
    expect((await recall({ room: room.id })).isError).toBe(true);
  });

  it('asks for the id when names repeat', async () => {
    await start();
    const b = await bot();
    const r1 = await createRoom(t!, { name: 'Same', agentIds: ['mock-a', b.id] });
    const r2 = await createRoom(t!, { name: 'same', agentIds: ['mock-a', b.id] });
    const r = await recall({ room: 'Same' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^ambiguous_room: /);
    expect((await listed()).map((x) => x.id).sort()).toEqual([r1.id, r2.id].sort());
    expect((await recall({ room: r2.id })).isError).toBe(false);
  });

  it('has its own limit of 30 calls a minute', async () => {
    await start({ gatewayLimits: { recall: 3 } });
    await bot();
    for (let i = 0; i < 3; i++) expect((await recall()).isError).toBe(false);
    const r = await recall();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^rate_limited/);
  });
});

describe('local test webhooks', () => {
  it('need both MOCK_AGENTS=1 and TEST_ALLOW_LOCAL_WEBHOOKS=1', () => {
    expect(localWebhooksAllowed({ MOCK_AGENTS: '1', TEST_ALLOW_LOCAL_WEBHOOKS: '1' })).toBe(true);
    expect(localWebhooksAllowed({ MOCK_AGENTS: '1' })).toBe(false);
    expect(localWebhooksAllowed({ TEST_ALLOW_LOCAL_WEBHOOKS: '1' })).toBe(false);
    expect(localWebhooksAllowed({})).toBe(false);
  });

  it('accept only http://127.0.0.1:<port> when allowed', async () => {
    expect(await checkWebhookUrl('http://127.0.0.1:8080/hook', true)).toBeNull();
    expect(await checkWebhookUrl('http://127.0.0.1:8080/hook', false)).not.toBeNull();
    for (const url of ['http://127.0.0.1/hook', 'http://localhost:8080/hook', 'http://192.168.1.5:80/hook', 'https://10.0.0.1/hook', 'http://u:p@127.0.0.1:8080/'])
      expect(await checkWebhookUrl(url, true)).not.toBeNull();
  });

  it('are refused without mock agents, even when the option is set', async () => {
    t = await startTestApp({ mockAgents: false, allowUnsafeWebhooks: true });
    const r = await t.api('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'http://127.0.0.1:9/hook', webhookKey: 'k' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: { code: 'invalid_webhook' } });
  });
});
