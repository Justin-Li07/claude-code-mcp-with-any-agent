// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoomController } from '../src/state/roomController';
import { isRunning } from '../src/state/roomState';
import { sleep, startHarness, waitFor, WS, type Harness } from './helpers';

let h: Harness;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  h = await startHarness({ slowMs: 1500 });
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

describe('stop', () => {
  it('stops the running turn and drops the queue', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    await c.send('@mock-a @mock-b [mock:slow]');
    const running = await waitFor(
      () => c.state.messages.find((m) => m.author.id === 'mock-a' && m.status === 'streaming' && m.text.length > 0),
      3000,
      'streaming',
    );
    expect(isRunning(c.state)).toBe(true);
    await c.stop();
    const stopped = await waitFor(() => c.state.messages.find((m) => m.id === running.id && m.status === 'stopped'), 2000, 'stopped');
    await sleep(200);
    expect(c.state.messages.find((m) => m.id === running.id)?.text).toBe(stopped.text);
    // The queued mock-b turn never created a message.
    expect(c.state.messages.some((m) => m.author.id === 'mock-b')).toBe(false);
    await waitFor(() => !isRunning(c.state), 2000, 'not running');
  });

  it('returns 204 when nothing is running', async () => {
    await expect(h.api.stop('scratchpad')).resolves.toBeUndefined();
  });
});

describe('pause after 8 agent turns', () => {
  it('pauses a loop, and a user message resumes the room', async () => {
    const c = open('mock-playground');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    await c.send('[mock:loop]');
    await waitFor(() => c.state.room?.paused === true, 5000, 'paused');
    await sleep(100);
    const agentMsgs = c.state.messages.filter((m) => m.author.kind === 'agent');
    expect(agentMsgs).toHaveLength(8);
    expect(c.state.messages.at(-1)?.author.kind).toBe('system');
    expect(c.state.messages.at(-1)?.text).toContain('Paused after 8');
    await c.send('[mock:say back again]');
    await waitFor(() => c.state.room?.paused === false, 2000, 'resumed');
    await waitFor(() => c.state.messages.some((m) => m.text === 'back again' && m.status === 'complete'), 3000, 'reply');
  });

  it('the seeded paused room resumes on a user message', async () => {
    const rooms = await h.api.rooms();
    expect(rooms.find((r) => r.id === 'paused-room')?.paused).toBe(true);
    await h.api.sendMessage('paused-room', { text: '[mock:say ok]' });
    expect((await h.api.rooms()).find((r) => r.id === 'paused-room')?.paused).toBe(false);
  });
});
