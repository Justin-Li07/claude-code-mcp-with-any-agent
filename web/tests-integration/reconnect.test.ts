// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppController } from '../src/state/appController';
import { RoomController } from '../src/state/roomController';
import { startHarness, waitFor, WS, type Harness } from './helpers';

let h: Harness;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  h = await startHarness({ slowMs: 1200 });
});
afterEach(async () => {
  for (const d of disposers.splice(0)) d();
  await h.close();
});

function open(roomId: string) {
  const c = new RoomController(roomId, { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [50, 100] });
  disposers.push(() => c.dispose());
  c.start();
  return c;
}

describe('reconnecting', () => {
  it('recovers a message that was streaming when the connection dropped', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    await c.send('[mock:slow]');
    const partial = await waitFor(
      () => c.state.messages.find((m) => m.author.id === 'mock-a' && m.status === 'streaming' && m.text.length > 0),
      4000,
      'some streamed text',
    );
    const lenBefore = partial.text.length;
    expect(h.server.dropSockets('mock-playground')).toBe(1);
    await waitFor(() => c.state.conn === 'reconnecting', 2000, 'reconnecting');
    await waitFor(() => c.state.conn === 'live', 4000, 'live again');
    expect(h.server.upgrades.get('mock-playground')).toBe(2);
    const done = await waitFor(
      () => c.state.messages.find((m) => m.id === partial.id && m.status === 'complete'),
      5000,
      'complete',
    );
    expect(done.text.length).toBeGreaterThan(lenBefore);
    const [server] = (await h.api.messages('mock-playground')).filter((m) => m.id === partial.id);
    expect(done.text).toBe(server.text);
    expect(c.state.messages.filter((m) => m.author.kind === 'user' && m.text === '[mock:slow]')).toHaveLength(1);
    expect(new Set(c.state.messages.map((m) => m.id)).size).toBe(c.state.messages.length);
  });

  it('refetches when a delta was lost (offset ahead of the text held)', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    const fetches = () => h.logs.filter((l) => l === 'GET /api/rooms/mock-playground/messages 200').length;
    const before = fetches();
    h.server.hub.loseNextDeltas(1);
    await c.send('[mock:say one two three four five six seven eight]');
    const done = await waitFor(
      () => c.state.messages.find((m) => m.author.id === 'mock-a' && m.status === 'complete'),
      4000,
      'complete',
    );
    expect(done.text).toBe('one two three four five six seven eight');
    expect(fetches()).toBeGreaterThan(before);
  });

  it('keeps an own message that was sent while disconnected, once', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    h.server.dropSockets();
    await c.send('[mock:say ok]');
    await waitFor(() => c.state.conn === 'live', 4000, 'live again');
    await waitFor(() => c.state.messages.some((m) => m.author.id === 'mock-a' && m.status === 'complete'), 4000, 'reply');
    expect(c.state.messages.filter((m) => m.text === '[mock:say ok]')).toHaveLength(1);
    expect(c.state.pending).toEqual([]);
  });

  it('a failed send can be retried without duplicates', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    h.server.failNext({ method: 'POST', path: '/api/rooms/mock-playground/messages', status: 503, code: 'busy' });
    await c.send('[mock:say retried]');
    const p = await waitFor(() => c.state.pending.find((x) => x.state === 'error'), 2000, 'error bubble');
    await c.retry(p.tempId);
    await waitFor(() => c.state.messages.some((m) => m.author.id === 'mock-a' && m.status === 'complete'), 4000, 'reply');
    expect(c.state.messages.filter((m) => m.text === '[mock:say retried]')).toHaveLength(1);
    expect(c.state.pending).toEqual([]);
  });

  it('the app-wide feed refetches agents and rooms after reconnecting', async () => {
    const app = new AppController(h.api, h.server.wsUrl(), WS, [50, 100]);
    disposers.push(() => app.dispose());
    app.start();
    await waitFor(() => app.store.get().conn === 'live', 4000, 'live');
    const before = app.store.get().rooms.length;
    // Live event while connected.
    const r1 = await h.api.createRoom({ name: 'Live room', agentIds: ['claude'] });
    await waitFor(() => app.store.get().rooms.some((r) => r.id === r1.id), 2000, 'room.updated');
    // Changes made while the socket is down arrive through the refetch.
    h.server.dropSockets(null);
    await waitFor(() => app.store.get().conn === 'reconnecting', 2000, 'reconnecting');
    const r2 = await h.api.createRoom({ name: 'Made while offline', agentIds: ['gpt'] });
    await h.api.deleteAgent('grok');
    await waitFor(() => app.store.get().conn === 'live', 4000, 'live again');
    // "live" comes with the socket opening; the refetch lands just after.
    await waitFor(() => app.store.get().rooms.some((r) => r.id === r2.id) && !app.store.get().agents.some((a) => a.id === 'grok'), 2000, 'refetched');
    const s = app.store.get();
    expect(s.rooms.length).toBe(before + 2);
    expect(s.rooms.some((r) => r.id === r2.id)).toBe(true);
    expect(s.agents.some((a) => a.id === 'grok')).toBe(false);
    expect(s.rooms.every((r) => !r.agentIds.includes('grok'))).toBe(true);
  });
});
