// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoomController } from '../src/state/roomController';
import { waitingGrokBots } from '../src/state/roomState';
import { rawSocket, sleep, startHarness, waitFor, WS, type Harness } from './helpers';

const DELAY = 200;
let h: Harness;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  h = await startHarness({ grokbotDelayMs: DELAY });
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

describe('Grok Bot agents', () => {
  it('delivers the whole reply at once after the delay', async () => {
    const s = rawSocket(h.server.wsUrl('grok-bot-research'));
    await s.opened;
    const c = open('grok-bot-research');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    const t0 = Date.now();
    await c.send('@grok-bot [mock:say Survey done. Branch: `grokbot/grok-bot/survey`]');
    const waiting = await waitFor(() => c.state.messages.find((m) => m.author.id === 'grok-bot' && m.status === 'streaming'), 2000, 'waiting');
    expect(waiting.text).toBe('');
    expect(waitingGrokBots(c.state).map((a) => a.id)).toEqual(['grok-bot']);
    const done = await waitFor(() => c.state.messages.find((m) => m.id === waiting.id && m.status === 'complete'), 3000, 'reply');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(DELAY - 20);
    expect(done.text).toBe('Survey done. Branch: `grokbot/grok-bot/survey`');
    const deltas = s.events.filter((e) => e.type === 'message.delta' && e.messageId === waiting.id);
    expect(deltas).toEqual([{ type: 'message.delta', messageId: waiting.id, offset: 0, text: done.text }]);
    s.close();
  });

  it('stop expires the turn and the late reply is discarded', async () => {
    const c = open('grok-bot-research');
    await waitFor(() => c.state.conn === 'live', 4000, 'live');
    await c.send('@grok-bot please research this');
    const waiting = await waitFor(() => c.state.messages.find((m) => m.author.id === 'grok-bot' && m.status === 'streaming'), 2000, 'waiting');
    await c.stop();
    await waitFor(() => c.state.messages.find((m) => m.id === waiting.id && m.status === 'stopped'), 2000, 'stopped');
    await sleep(DELAY * 2);
    const [server] = (await h.api.messages('grok-bot-research')).filter((m) => m.id === waiting.id);
    expect(server.status).toBe('stopped');
    expect(server.text).toBe('');
    expect(c.state.messages.find((m) => m.id === waiting.id)?.text).toBe('');
    expect(h.logs).toContain('grokbot reply rejected: invalid_turn');
    const agents = await h.api.agents();
    expect(agents.find((a) => a.id === 'grok-bot')?.status).toBe('ready');
  });

  it('runs one turn at a time across rooms', async () => {
    const other = await h.api.createRoom({ name: 'Second bot room', agentIds: ['grok-bot'] });
    const s = rawSocket(h.server.wsUrl());
    await s.opened;
    await h.api.sendMessage('grok-bot-research', { text: '@grok-bot first' });
    await h.api.sendMessage(other.id, { text: 'second' });
    await sleep(DELAY / 2);
    const busy = (await h.api.agents()).find((a) => a.id === 'grok-bot')!;
    expect(busy.busyRoomIds).toEqual(['grok-bot-research']);
    expect((await h.api.messages(other.id)).filter((m) => m.author.id === 'grok-bot')).toHaveLength(0);
    await waitFor(() => h.server.hub.idle(), 3000, 'both turns');
    const replies = (await h.api.messages(other.id)).filter((m) => m.author.id === 'grok-bot');
    expect(replies.map((m) => m.status)).toEqual(['complete']);
    for (const e of s.events) if (e.type === 'agent.updated' && e.agent.id === 'grok-bot') expect(e.agent.busyRoomIds.length).toBeLessThanOrEqual(1);
    s.close();
  });

  it('accepts the webhook key but never returns, sends or logs it', async () => {
    const key = 'xai-key-0123456789-very-secret';
    const url = 'https://hooks.grok.example/routines/secret-path-abc';
    const s = rawSocket(h.server.wsUrl());
    await s.opened;
    const created = await h.api.createAgent({ name: 'Research Bot', provider: 'grokbot', webhookUrl: url, webhookKey: key });
    expect(created).toMatchObject({ id: 'research-bot', webhookHost: 'hooks.grok.example', hasWebhookKey: true, status: 'ready' });
    const updated = await h.api.updateAgent('research-bot', { webhookKey: key + '-2' });
    expect(updated.hasWebhookKey).toBe(true);
    await h.api.createRoom({ name: 'Bot room', agentIds: ['research-bot'] });
    const room = (await h.api.rooms()).find((r) => r.name === 'Bot room')!;
    await h.api.sendMessage(room.id, { text: 'hello bot' });
    await waitFor(() => h.server.hub.idle(), 3000, 'turn');
    const everything = [
      JSON.stringify(created),
      JSON.stringify(updated),
      JSON.stringify(await h.api.agents()),
      JSON.stringify(await h.api.messages(room.id)),
      ...s.raw,
      ...h.logs,
    ].join('\n');
    expect(everything).not.toContain(key);
    expect(everything).not.toContain('secret-path-abc');
    s.close();
  });
});
