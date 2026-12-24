// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoomController } from '../src/state/roomController';
import { rawSocket, sleep, startHarness, waitFor, WS, type Harness } from './helpers';

let h: Harness;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const d of disposers.splice(0)) d();
  await h.close();
});

function open(roomId: string) {
  const c = new RoomController(roomId, { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [20, 40] });
  disposers.push(() => c.dispose());
  c.start();
  return c;
}

describe('room deleted (4404)', () => {
  it('sends room.deleted, closes with 4404, and the client does not reconnect', async () => {
    const room = await h.api.createRoom({ name: 'Short-lived', agentIds: ['mock-a'] });
    const raw = rawSocket(h.server.wsUrl(room.id));
    const app = rawSocket(h.server.wsUrl());
    await Promise.all([raw.opened, app.opened]);
    const c = open(room.id);
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    await c.send('[mock:slow]');
    await waitFor(() => c.state.messages.some((m) => m.status === 'streaming'), 4000, 'streaming');
    await h.api.deleteRoom(room.id);
    await waitFor(() => c.state.deleted && c.state.conn === 'gone', 2000, 'gone');
    await waitFor(() => raw.closeCode === 4404, 2000, '4404');
    expect(raw.events.at(-1)).toEqual({ type: 'room.deleted', roomId: room.id });
    await sleep(300);
    // One raw socket and one controller socket; no reconnect attempts after 4404.
    expect(h.server.upgrades.get(room.id)).toBe(2);
    // The app-wide socket hears about it and stays open.
    expect(app.events.some((e) => e.type === 'room.deleted' && e.roomId === room.id)).toBe(true);
    expect(app.closeCode).toBeNull();
    raw.close();
    app.close();
  });

  it('closes a socket for an unknown room with 4404 and does not reconnect', async () => {
    const c = open('no-such-room');
    await waitFor(() => c.state.deleted, 2000, 'deleted');
    await sleep(300);
    expect(c.state.conn).toBe('gone');
    expect(h.server.upgrades.get('no-such-room')).toBe(1);
  });
});
