import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPrompt, NO_RESEARCH_RULE, RESEARCH_RULE } from '../src/prompt.js';
import type { Agent, Message, Notice, Room } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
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

const TOKEN = 'gateway-token-' + 'w'.repeat(40);

async function withGateway(): Promise<{ grok: Client; bot: Agent }> {
  const gwPort = await freePort();
  t = await startTestApp({ gateway: { port: gwPort, token: TOKEN, publicHost: `127.0.0.1:${gwPort}` }, allowUnsafeWebhooks: true });
  const bot = (await t.api<Agent>('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'http://127.0.0.1:9/hook', webhookKey: 'k' })).body;
  const grok = new Client({ name: 'grok', version: '1.0.0' });
  await grok.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gwPort}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  clients.push(grok);
  return { grok, bot };
}

async function recall(c: Client, args: Record<string, unknown>) {
  return (await c.callTool({ name: 'recall', arguments: args })) as { isError?: boolean; content: { text: string }[] };
}

describe('webAccess', () => {
  it('defaults to true, can be set on create and changed, and is validated', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    expect(room.webAccess).toBe(true);
    const off = (await t.api<Room>('POST', '/api/rooms', { name: 'Private', agentIds: ['mock-a'], webAccess: false })).body;
    expect(off.webAccess).toBe(false);
    expect((await t.api<Room>('PATCH', `/api/rooms/${room.id}`, { webAccess: false })).body.webAccess).toBe(false);
    expect((await t.api<Room[]>('GET', '/api/rooms')).body.find((r) => r.id === room.id)!.webAccess).toBe(false);
    expect((await t.api('PATCH', `/api/rooms/${room.id}`, { webAccess: 'no' })).body).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('tells agents in the prompt whether they may research', () => {
    const trigger: Message = { id: 'm', roomId: 'r', author: { kind: 'user', id: null, name: 'You' }, text: 'hi', status: 'complete', error: null, replyTo: null, createdAt: '', files: [] };
    const base = { agent: { id: 'a', name: 'A', instructions: '' }, roomName: 'R', others: [], cwd: '.', canEdit: false, history: [trigger], trigger };
    expect(buildPrompt(base)).toContain(RESEARCH_RULE);
    const off = buildPrompt({ ...base, webAccess: false });
    expect(off).toContain(NO_RESEARCH_RULE);
    expect(off).not.toContain(RESEARCH_RULE);
  });

  it('with web research off, a Grok Bot fails its turn with the reason and is never called', async () => {
    const { bot } = await withGateway();
    const room = (await t!.api<Room>('POST', '/api/rooms', { name: 'Private', agentIds: ['mock-a', bot.id], webAccess: false })).body;
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: `@${bot.id} hello` });
    await idle(t!, room.id);
    const reply = (await messages(t!, room.id)).find((m) => m.author.id === bot.id)!;
    expect(reply.status).toBe('failed');
    expect(reply.error).toMatch(/^Web research is off in this room, and the hub cannot turn off Bot's own web search/);
    // Claude, ChatGPT and the mock agents still reply.
    await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-a [mock:say fine]' });
    await idle(t!, room.id);
    expect((await messages(t!, room.id)).some((m) => m.author.id === 'mock-a' && m.text === 'fine')).toBe(true);
  });
});

describe('recall notices', () => {
  it('shows one notice per room every 10 minutes when recall reads it, naming the room', async () => {
    const { grok, bot } = await withGateway();
    const a = await createRoom(t!, { name: 'Alpha', agentIds: ['mock-a', bot.id] });
    await createRoom(t!, { name: 'Beta', agentIds: ['mock-a', bot.id] });
    t!.app.hub.remember({ kind: 'owner' }, { roomId: a.id, text: 'Budget is 500' });
    const sock = await openSocket(t!);
    // Listing rooms reads no messages, so it shows no notice.
    expect((await recall(grok, {})).isError).toBeFalsy();
    expect((await t!.api<Notice[]>('GET', '/api/notices')).body.filter((n) => n.kind === 'recall_used')).toEqual([]);
    expect((await recall(grok, { room: 'Alpha' })).isError).toBeFalsy();
    await sock.waitFor((e) => e.type === 'notice' && e.notice.kind === 'recall_used');
    expect((await recall(grok, { room: a.id, limit: 5 })).isError).toBeFalsy();
    expect((await recall(grok, { query: 'budget' })).isError).toBeFalsy();
    // A search that finds nothing in Beta does not name it.
    let notices = (await t!.api<Notice[]>('GET', '/api/notices')).body.filter((n) => n.kind === 'recall_used');
    expect(notices.map((n) => n.text)).toEqual(['A Grok Bot used recall to read the room "Alpha".']);
    expect((await recall(grok, { room: 'Beta' })).isError).toBeFalsy();
    notices = (await t!.api<Notice[]>('GET', '/api/notices')).body.filter((n) => n.kind === 'recall_used');
    expect(notices.map((n) => n.text)).toEqual(['A Grok Bot used recall to read the room "Beta".', 'A Grok Bot used recall to read the room "Alpha".']);
    sock.close();
  });
});
