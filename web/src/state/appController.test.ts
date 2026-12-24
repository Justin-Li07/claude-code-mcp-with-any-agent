import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { createElement } from 'react';
import { FakeWebSocket, agent, fakeApi, flush, newHub, room } from '../test/fakes';
import { AppController, APP_EVENT_BATCH_MS } from './appController';
import { useStore } from './hooks';

afterEach(() => {
  vi.useRealTimers();
});

async function startApp() {
  FakeWebSocket.reset();
  const hub = newHub({ rooms: [room({ id: 'r0' })], agents: [agent({ id: 'mock-a' })] });
  const app = new AppController(fakeApi(hub), 'ws://hub/ws', FakeWebSocket as unknown as typeof WebSocket);
  app.start();
  const ws = FakeWebSocket.last();
  ws.open();
  await flush();
  return { app, ws };
}

describe('AppController event batching (the stall when many rooms were created and deleted)', () => {
  it('applies a burst of 400 room events in one store update instead of 400', async () => {
    const { app, ws } = await startApp();
    vi.useFakeTimers();
    const updates = vi.fn();
    app.store.subscribe(updates);
    for (let i = 0; i < 200; i++) ws.emit({ type: 'room.updated', room: room({ id: `c${i}`, name: `Churn ${i}` }) });
    for (let i = 0; i < 200; i++) ws.emit({ type: 'room.deleted', roomId: `c${i}` });
    expect(updates).not.toHaveBeenCalled();
    vi.advanceTimersByTime(APP_EVENT_BATCH_MS);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(app.store.get().rooms.map((r) => r.id)).toEqual(['r0']);
  });

  it('renders a subscribed component once for the burst', async () => {
    const { app, ws } = await startApp();
    vi.useFakeTimers();
    let renders = 0;
    function Probe() {
      renders++;
      return createElement('span', null, useStore(app.store).rooms.length);
    }
    const view = render(createElement(Probe));
    const before = renders;
    act(() => {
      for (let i = 0; i < 300; i++) ws.emit({ type: 'room.updated', room: room({ id: `c${i}` }) });
    });
    act(() => {
      vi.advanceTimersByTime(APP_EVENT_BATCH_MS);
    });
    expect(renders - before).toBe(1);
    expect(view.container.textContent).toBe('301');
  });

  it('keeps the order: queued socket events are applied before a local change', async () => {
    const { app, ws } = await startApp();
    ws.emit({ type: 'room.updated', room: room({ id: 'r0', name: 'From the socket' }) });
    // A local apply (as after a REST call) flushes first, so the later local state wins.
    (app as unknown as { apply: (e: unknown) => void }).apply({ type: 'room.updated', room: room({ id: 'r0', name: 'Local' }) });
    expect(app.store.get().rooms[0].name).toBe('Local');
  });
});

describe('AppController sign-out', () => {
  it('a 4401 close signs out, clears the session data and does not reconnect', async () => {
    const { app, ws } = await startApp();
    expect(app.store.get().rooms.length).toBe(1);
    const sockets = FakeWebSocket.instances.length;
    vi.useFakeTimers();
    ws.serverClose(4401);
    const s = app.store.get();
    expect(s.auth).toBe('signedOut');
    expect(s.rooms).toEqual([]);
    expect(s.approvals).toEqual([]);
    expect(s.agents).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances.length).toBe(sockets);
  });
});

