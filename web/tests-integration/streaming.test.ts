// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Message } from '../src/api/types';
import { RoomController } from '../src/state/roomController';
import { rawSocket, startHarness, waitFor, WS, type Harness } from './helpers';

let h: Harness;
let controllers: RoomController[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const c of controllers) c.dispose();
  controllers = [];
  await h.close();
});

function open(roomId: string) {
  const c = new RoomController(roomId, { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [20, 40] });
  controllers.push(c);
  c.start();
  return c;
}

describe('streaming', () => {
  it('streams a reply in several deltas with contiguous offsets', async () => {
    const s = rawSocket(h.server.wsUrl('mock-playground'));
    await s.opened;
    const sent = await h.api.sendMessage('mock-playground', { text: '[mock:say The quick brown fox jumps over the lazy dog 🦊 twice]' });
    const done = await waitFor(
      () => s.events.find((e) => e.type === 'message.updated' && e.message.author.id === 'mock-a') as
        | { type: 'message.updated'; message: Message }
        | undefined,
      4000,
      'reply to complete',
    );
    expect(done.message.status).toBe('complete');
    expect(done.message.replyTo).toBe(sent.id);
    expect(done.message.text).toBe('The quick brown fox jumps over the lazy dog 🦊 twice');
    const deltas = s.events.filter((e) => e.type === 'message.delta' && e.messageId === done.message.id);
    expect(deltas.length).toBeGreaterThan(1);
    let text = '';
    for (const d of deltas) {
      if (d.type !== 'message.delta') continue;
      expect(d.offset).toBe(text.length);
      text += d.text;
    }
    expect(text).toBe(done.message.text);
    // message.created for the agent message arrives before its first delta.
    const createdIdx = s.events.findIndex((e) => e.type === 'message.created' && e.message.id === done.message.id);
    const firstDelta = s.events.findIndex((e) => e.type === 'message.delta');
    expect(createdIdx).toBeGreaterThanOrEqual(0);
    expect(createdIdx).toBeLessThan(firstDelta);
    s.close();
  });

  it('shows the own message exactly once and the streamed reply in the state layer', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live' && c.state.loaded, 4000, 'live');
    await c.send('hello @nobody-here there');
    await c.send('second message');
    await waitFor(
      () => c.state.messages.filter((m) => m.author.id === 'mock-a' && m.status === 'complete').length === 1,
      4000,
      'one reply',
    );
    const own = c.state.messages.filter((m) => m.author.kind === 'user');
    expect(own.map((m) => m.text)).toEqual(['hello @nobody-here there', 'second message']);
    expect(new Set(c.state.messages.map((m) => m.id)).size).toBe(c.state.messages.length);
    expect(c.state.pending).toEqual([]);
    // The unknown mention got a system message and no reply.
    expect(c.state.messages.some((m) => m.author.kind === 'system' && m.text.includes('@nobody-here'))).toBe(true);
    const reply = c.state.messages.find((m) => m.author.id === 'mock-a')!;
    expect(reply.text).toBe('echo: second message');
    const server = await h.api.messages('mock-playground');
    expect(c.state.messages.map((m) => [m.id, m.text, m.status])).toEqual(server.map((m) => [m.id, m.text, m.status]));
  });

  it('marks failed replies and unavailable agents as failed', async () => {
    const c = open('tessera-chat-ui');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    await c.send('@gemini check the colours');
    const failed = await waitFor(
      () => c.state.messages.find((m) => m.author.id === 'gemini' && m.status === 'failed' && m.createdAt > c.state.room!.createdAt && m.id.startsWith('msg-')),
      4000,
      'gemini failure',
    );
    expect(failed.error).toBe('Gemini CLI is not installed');

    const m = open('mock-playground');
    await waitFor(() => m.state.conn === 'live', 4000, 'live');
    await m.send('[mock:fail]');
    const f = await waitFor(() => m.state.messages.find((x) => x.author.id === 'mock-a' && x.status === 'failed'), 4000, 'mock failure');
    expect(f.error).toBe('mock failure');
    expect(f.text.length).toBeGreaterThan(0);
  });

  it('streams usage and busy status while a turn runs', async () => {
    const s = rawSocket(h.server.wsUrl('mock-playground'));
    await s.opened;
    await h.api.sendMessage('mock-playground', { text: 'hi' });
    await waitFor(() => s.events.some((e) => e.type === 'usage.updated' && e.usage.agentId === 'mock-a'), 4000, 'usage');
    const busy = s.events.find((e) => e.type === 'agent.updated' && e.agent.id === 'mock-a' && e.agent.status === 'busy');
    expect(busy && busy.type === 'agent.updated' && busy.agent.busyRoomIds).toEqual(['mock-playground']);
    await waitFor(() => s.events.some((e) => e.type === 'agent.updated' && e.agent.id === 'mock-a' && e.agent.status === 'ready'), 4000, 'ready');
    const usage = await h.api.usage('mock-playground');
    expect(usage.find((u) => u.agentId === 'mock-a')?.turns).toBe(1);
    s.close();
  });
});
