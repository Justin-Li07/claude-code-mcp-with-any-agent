import type { Message } from '../api/types';
import { FakeWebSocket, agent, fakeApi, flush, msg, newHub, room, type FakeHub } from '../test/fakes';
import { RoomController } from './roomController';
import { AppController } from './appController';

function setup(hub: FakeHub = newHub(), extra: { sendMessage?: (t: string) => Promise<Message> } = {}) {
  FakeWebSocket.reset();
  const api = fakeApi(hub);
  if (extra.sendMessage) api.sendMessage = (_r, b) => extra.sendMessage!(b.text);
  const ctl = new RoomController('r1', {
    api,
    wsUrl: (id) => `ws://hub/ws?roomId=${id}`,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    delays: [100, 200, 400],
  });
  ctl.start();
  return { hub, api, ctl };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RoomController sync', () => {
  it('opens the socket first, then fetches agents, room, messages, tasks and usage', async () => {
    const { hub, ctl } = setup(newHub({ messages: [msg({ id: 'a', text: 'hi' })] }));
    expect(FakeWebSocket.last().url).toBe('ws://hub/ws?roomId=r1');
    expect(hub.calls).toEqual([]);
    FakeWebSocket.last().open();
    await flush();
    expect(hub.calls.sort()).toEqual(['agents', 'messages', 'rooms', 'tasks', 'usage']);
    expect(ctl.state.loaded).toBe(true);
    expect(ctl.state.conn).toBe('live');
    expect(ctl.state.messages.map((m) => m.text)).toEqual(['hi']);
  });

  it('holds events that arrive during the sync and applies them after the snapshot', async () => {
    const { ctl } = setup(newHub({ messages: [msg({ id: 'a', text: 'hel', status: 'streaming' })] }));
    const ws = FakeWebSocket.last();
    ws.open();
    // These arrive before the GET resolves. The snapshot already has "hel".
    ws.emit({ type: 'message.delta', messageId: 'a', offset: 0, text: 'hel' }); // already in the snapshot: ignored
    ws.emit({ type: 'message.delta', messageId: 'a', offset: 3, text: 'lo' }); // new: appended
    await flush();
    expect(ctl.state.messages[0].text).toBe('hello');
  });

  it('refetches when a delta skips ahead of what we hold', async () => {
    const { hub, ctl } = setup(newHub({ messages: [msg({ id: 'a', text: 'ab', status: 'streaming' })] }));
    const ws = FakeWebSocket.last();
    ws.open();
    await flush();
    hub.calls = [];
    hub.messages = [msg({ id: 'a', text: 'abcdef', status: 'streaming' })];
    ws.emit({ type: 'message.delta', messageId: 'a', offset: 4, text: 'ef' });
    await flush();
    expect(hub.calls).toContain('messages');
    expect(ctl.state.messages[0].text).toBe('abcdef');
    ws.emit({ type: 'message.delta', messageId: 'a', offset: 6, text: 'g' });
    expect(ctl.state.messages[0].text).toBe('abcdefg');
  });
});

describe('RoomController reconnecting', () => {
  it('reconnects with backoff after an unexpected close and syncs again', async () => {
    vi.useFakeTimers();
    const { hub, ctl } = setup(newHub({ messages: [msg({ id: 'a', text: 'partial', status: 'streaming' })] }));
    FakeWebSocket.last().open();
    await flush();
    FakeWebSocket.last().serverClose(1006);
    expect(ctl.state.conn).toBe('reconnecting');
    expect(FakeWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(2);
    // While we were away the message finished.
    hub.messages = [msg({ id: 'a', text: 'partial and done', status: 'complete' })];
    hub.calls = [];
    FakeWebSocket.last().open();
    await flush();
    expect(hub.calls).toContain('agents');
    expect(ctl.state.conn).toBe('live');
    expect(ctl.state.messages).toHaveLength(1);
    expect(ctl.state.messages[0]).toMatchObject({ text: 'partial and done', status: 'complete' });
  });

  it('backs off further after repeated failures and resets after success', async () => {
    vi.useFakeTimers();
    setup();
    FakeWebSocket.last().serverClose(1006); // never opened
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(2); // now waits 200
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('a failed sync drops the socket and tries again', async () => {
    vi.useFakeTimers();
    const hub = newHub({ fail: true });
    const { ctl } = setup(hub);
    const first = FakeWebSocket.last();
    first.open();
    await flush();
    expect(first.closedWith).toBe(4000);
    expect(ctl.state.conn).toBe('reconnecting');
    expect(ctl.state.syncError).toBe('hub down');
    hub.fail = false;
    await vi.advanceTimersByTimeAsync(100);
    FakeWebSocket.last().open();
    await flush();
    expect(ctl.state.conn).toBe('live');
  });

  it('does not reconnect after close code 4404', async () => {
    vi.useFakeTimers();
    const { ctl } = setup();
    FakeWebSocket.last().serverClose(4404);
    expect(ctl.state.deleted).toBe(true);
    expect(ctl.state.conn).toBe('gone');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('room.deleted then 4404 shows the room gone and stops', async () => {
    vi.useFakeTimers();
    const { ctl } = setup();
    const ws = FakeWebSocket.last();
    ws.open();
    await flush();
    ws.emit({ type: 'room.deleted', roomId: 'r1' });
    ws.serverClose(4404);
    expect(ctl.state.deleted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('dispose stops reconnecting', async () => {
    vi.useFakeTimers();
    const { ctl } = setup();
    FakeWebSocket.last().serverClose(1006);
    ctl.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});

describe('RoomController sending', () => {
  const userMsg = (text: string, id = 'u1') => msg({ id, text, author: { kind: 'user', id: null, name: 'You' } });

  it('shows one copy when message.created arrives before the POST response', async () => {
    let resolve!: (m: Message) => void;
    const { ctl } = setup(newHub(), { sendMessage: () => new Promise((r) => (resolve = r)) });
    FakeWebSocket.last().open();
    await flush();
    const p = ctl.send('hello');
    expect(ctl.state.pending).toHaveLength(1);
    FakeWebSocket.last().emit({ type: 'message.created', message: userMsg('hello') });
    expect(ctl.state.pending).toHaveLength(0);
    expect(ctl.state.messages).toHaveLength(1);
    resolve(userMsg('hello'));
    await p;
    expect(ctl.state.messages).toHaveLength(1);
    expect(ctl.state.pending).toHaveLength(0);
  });

  it('shows one copy when the POST response arrives before message.created', async () => {
    const { ctl } = setup(newHub(), { sendMessage: async () => userMsg('hello') });
    FakeWebSocket.last().open();
    await flush();
    await ctl.send('hello');
    FakeWebSocket.last().emit({ type: 'message.created', message: userMsg('hello') });
    expect(ctl.state.messages).toHaveLength(1);
    expect(ctl.state.pending).toHaveLength(0);
  });

  it('a failed send stays visible with its reason and can be retried', async () => {
    let fail = true;
    const { ctl } = setup(newHub(), {
      sendMessage: async (t) => {
        if (fail) throw new Error('Cannot reach the hub. Is the server running?');
        return userMsg(t);
      },
    });
    FakeWebSocket.last().open();
    await flush();
    await ctl.send('hello');
    expect(ctl.state.pending[0]).toMatchObject({ state: 'error', error: 'Cannot reach the hub. Is the server running?' });
    fail = false;
    await ctl.retry(ctl.state.pending[0].tempId);
    expect(ctl.state.pending).toHaveLength(0);
    expect(ctl.state.messages.map((m) => m.text)).toEqual(['hello']);
  });

  it('loads older pages with before=<oldest id>', async () => {
    const many = Array.from({ length: 5 }, (_, i) => msg({ id: `m${i}`, text: String(i) }));
    FakeWebSocket.reset();
    const hub = newHub({ messages: many });
    const ctl = new RoomController('r1', {
      api: fakeApi(hub),
      wsUrl: () => 'ws://x',
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      pageSize: 2,
    });
    ctl.start();
    FakeWebSocket.last().open();
    await flush();
    expect(ctl.state.messages.map((m) => m.id)).toEqual(['m3', 'm4']);
    expect(ctl.state.hasMore).toBe(true);
    await ctl.loadOlder();
    expect(hub.calls).toContain('messages:before=m3');
    expect(ctl.state.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
  });
});

describe('AppController (sidebar feed)', () => {
  it('uses /ws without roomId, refetches agents and rooms on open, and applies agent and room events', async () => {
    FakeWebSocket.reset();
    const hub = newHub({ rooms: [room({ id: 'r1', agentIds: ['mock-a', 'bot'] })], agents: [agent({ id: 'mock-a' }), agent({ id: 'bot' })] });
    const app = new AppController(fakeApi(hub), 'ws://hub/ws', FakeWebSocket as unknown as typeof WebSocket);
    app.start();
    const ws = FakeWebSocket.last();
    expect(ws.url).toBe('ws://hub/ws');
    ws.open();
    await flush();
    expect(app.store.get().rooms).toHaveLength(1);
    ws.emit({ type: 'room.updated', room: room({ id: 'r2', name: 'New' }) });
    ws.emit({ type: 'agent.deleted', agentId: 'bot' });
    app.flushEvents(); // app-wide events are applied together, at most a frame later
    const s = app.store.get();
    expect(s.rooms.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(s.agents.map((a) => a.id)).toEqual(['mock-a']);
    expect(s.rooms[0].agentIds).toEqual(['mock-a']);
    ws.emit({ type: 'room.deleted', roomId: 'r1' });
    app.flushEvents();
    expect(app.store.get().rooms.map((r) => r.id)).toEqual(['r2']);
  });
});
