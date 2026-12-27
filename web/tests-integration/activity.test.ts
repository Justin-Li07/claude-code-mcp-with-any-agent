// The activity part of a room against the fake server: live steps, a dropped connection, limits.
import { RoomController } from '../src/state/roomController';
import { ActivityPart } from '../src/features/activity/activityStore';
import type { Activity, HubEvent } from '../src/api/types';
import { startHarness, waitFor, WS, type Harness } from './helpers';

let h: Harness;
let c: RoomController;
let part: ActivityPart;
let events: Activity[];
let roomId: string;

beforeEach(async () => {
  h = await startHarness({ chunkMs: 4, seed: true });
  roomId = (await h.api.createRoom({ name: 'Steps', agentIds: ['mock-a', 'grok-bot'] })).id;
  c = new RoomController(roomId, { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [10] });
  part = new ActivityPart({ roomId, api: h.api });
  events = [];
  c.listen({
    onEvent: (e: HubEvent) => {
      if (e.type === 'activity.updated') events.push(e.activity);
      part.onEvent(e);
    },
    onSync: () => part.onSync(),
  });
  c.start();
  await waitFor(() => c.state.conn === 'live');
});
afterEach(async () => {
  part.dispose();
  c.dispose();
  await h.close();
});

const reply = () => c.state.messages.find((m) => m.author.kind === 'agent');
const finished = () => waitFor(() => reply() && reply()!.status !== 'streaming' && reply(), 8000);
const asked = (id: string) => h.api.request<Activity[]>('GET', `/rooms/${roomId}/activity?messageId=${id}`);

it('steps arrive one by one, with a failed and a refused one, and match the hub’s list', async () => {
  await c.send('[mock:steps]');
  const m = await waitFor(reply);
  part.watch(m.id);
  await waitFor(() => part.steps(m.id).get().some((a) => a.status === 'running'));
  await finished();
  const steps = part.steps(m.id).get();
  expect(steps).toEqual(await asked(m.id));
  expect(steps.map((a) => a.status)).toEqual(['done', 'done', 'done', 'refused', 'done', 'done', 'failed', 'done', 'done']);
});

it('a connection lost in the middle leaves no gap and no double', async () => {
  await c.send('[mock:steps]');
  const m = await waitFor(reply);
  part.watch(m.id);
  await waitFor(() => events.length >= 3);
  h.server.dropSockets(roomId);
  await finished();
  await waitFor(() => part.steps(m.id).get().length === 9 && part.steps(m.id).get().every((a) => a.status !== 'running'));
  expect(part.steps(m.id).get()).toEqual(await asked(m.id));
});

it('events out of order, repeated and for unknown messages come out right', async () => {
  await c.send('[mock:steps messy]');
  const m = await finished();
  const steps = part.steps(m.id).get();
  expect(steps.map((a) => a.status)).toEqual(['done', 'done', 'refused', 'done']);
  expect(steps).toEqual(await asked(m.id));
  expect(part.steps('msg-nobody-has').get()).toHaveLength(1);
});

it('keeps 300 steps and one last entry', async () => {
  await c.send('[mock:steps 320]');
  const m = await finished();
  const list = await asked(m.id);
  expect(list).toHaveLength(301);
  expect(list.at(-1)).toMatchObject({ kind: 'more', files: [] });
  expect(part.steps(m.id).get()).toEqual(list);
});

it('stop leaves nothing running', async () => {
  await c.send('[mock:steps]');
  await waitFor(() => events.length >= 3);
  await c.stop();
  const m = await finished();
  expect(m.status).toBe('stopped');
  // The hub closes the open step before it sends the message's final state.
  expect(part.steps(m.id).get().at(-1)!.status).toBe('stopped');
});

it('a Grok Bot shows only what the hub sees', async () => {
  await c.send('@grok-bot hello');
  const m = await finished();
  await waitFor(() => part.steps(m.id).get().length === 3);
  expect(part.steps(m.id).get().map((a) => a.label)).toEqual(['Sent to Grok’s cloud', 'Read the conversation', 'Replied']);
});

it('an older hub without the route gives no steps and is not asked again and again', async () => {
  await fetch(`${h.server.url}/__fake/activity`, { method: 'POST', body: '{"off":true}' });
  for (const id of ['x1', 'x2', 'x3', 'x4', 'x5', 'x6']) part.watch(id);
  const tries = () => h.logs.filter((l) => l.includes('/activity 404')).length;
  await waitFor(() => tries() === 3);
  await c.send('[mock:say hi]');
  await finished();
  expect(tries()).toBe(3);
});
