import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Room } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close().catch(() => {});
  client = undefined;
  await t?.close();
  t = undefined;
});

async function pausedRoom(): Promise<Room> {
  const room = await createRoom(t!);
  const sock = await openSocket(t!, room.id);
  await t!.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-a [mock:loop]' });
  await sock.waitFor((e) => e.type === 'room.updated' && e.room.paused);
  await idle(t!, room.id);
  sock.close();
  return room;
}

const agentCount = async (roomId: string) => (await messages(t!, roomId)).filter((m) => m.author.kind === 'agent' && m.author.id).length;

async function call(name: string, args: Record<string, unknown>) {
  const r = (await client!.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!r.isError, text: r.content.map((p) => p.text).join('') };
}

describe('paused rooms', () => {
  it('MCP post_message and ask_agent start no turns while paused, and neither resumes the room', async () => {
    t = await startTestApp();
    const room = await pausedRoom();
    const before = await agentCount(room.id);
    client = new Client({ name: 'probe', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${t.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t.ownerKey}` } } }));

    const posted = await call('post_message', { roomId: room.id, text: '@mock-a [mock:say hi] @mock-b' });
    expect(posted.isError).toBe(false);
    const asked = await call('ask_agent', { roomId: room.id, agentId: 'mock-a', text: 'hello @mock-b', timeoutSeconds: 2 });
    expect(asked.isError).toBe(true);
    expect(asked.text).toMatch(/^room_paused: /);
    await expect(t.app.hub.askAgent(room.id, 'mock-a', 'hello', 5, 'probe')).rejects.toMatchObject({ code: 'room_paused' });

    await new Promise((r) => setTimeout(r, 400));
    await idle(t, room.id);
    expect(await agentCount(room.id)).toBe(before);
    expect(t.app.hub.isActive(room.id)).toBe(false);
    const rooms = (await t.api<Room[]>('GET', '/api/rooms')).body;
    expect(rooms.find((r) => r.id === room.id)!.paused).toBe(true);

    // Only the owner resumes it.
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-a [mock:say back]' });
    await idle(t, room.id);
    expect(await agentCount(room.id)).toBe(before + 1);
  });

  it('a hand-off at the limit pauses the room instead of starting a ninth turn', async () => {
    t = await startTestApp();
    const room = await pausedRoom();
    const msgs = await messages(t, room.id);
    expect(msgs.filter((m) => m.author.kind === 'agent' && m.author.id)).toHaveLength(8);
    // The 8th reply mentioned the other mock, and no turn was started for it.
    expect(msgs.at(-1)!.author.kind).toBe('system');
    expect(msgs.at(-1)!.text).toMatch(/Paused after 8/);
  });

  it('[mock:slow] streams for about the configured time', async () => {
    t = await startTestApp({ mockSlowMs: 2000 });
    const room = await createRoom(t, { agentIds: ['mock-a'] });
    const start = Date.now();
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '[mock:slow]' });
    await idle(t, room.id, 10_000);
    expect(Date.now() - start).toBeLessThan(3500);
  });
});
