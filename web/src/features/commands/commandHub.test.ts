import { ApiError, type Api } from '../../api/client';
import type { CommandRequest } from './types';
import { CommandHub, readRequest, results, signature, waiting } from './commandHub';
import { request } from './testing';

type Handler = (method: string, path: string, body?: unknown) => Promise<unknown>;
function make(handler: Handler) {
  const calls: [string, string, unknown][] = [];
  const api = {
    request: (m: string, p: string, b?: unknown) => {
      calls.push([m, p, b]);
      return handler(m, p, b);
    },
  } as unknown as Api;
  const hub = new CommandHub(api);
  const release = hub.retain();
  return { hub, calls, release, event: (r: CommandRequest) => hub.onEvent({ type: 'command-request.updated', request: r }) };
}
const settle = () => new Promise((r) => setTimeout(r, 5));
const entry = (hub: CommandHub, id = 'c1') => hub.store.get().entries[id];

describe('what the app knows about waiting commands', () => {
  it('stays empty and quiet with a hub that has no such routes', async () => {
    const { hub, calls } = make(() => Promise.reject(new ApiError(404, 'not_found', 'Not found')));
    await settle();
    expect(hub.store.get()).toMatchObject({ supported: false, failed: false, entries: {} });
    expect(calls).toHaveLength(1);
  });

  it('only moves forward: repeats and late events never bring a request back', async () => {
    const { hub, event } = make(async () => []);
    await settle();
    event(request());
    event(request());
    expect(waiting(hub.store.get())).toHaveLength(1);
    event(request({ status: 'denied' }));
    event(request());
    event(request({ status: 'allowed', scope: 'once' }));
    expect(entry(hub).request.status).toBe('denied');
    // One that ended before it was seen here is not news.
    event(request({ id: 'c2', status: 'expired' }));
    event(request({ id: 'c2' }));
    expect(entry(hub, 'c2')).toBeUndefined();
  });

  it('ignores what it cannot read completely', () => {
    for (const bad of [null, 'x', {}, { ...request(), command: undefined }, { ...request(), id: 5 }, { ...request(), status: 'maybe' }]) expect(readRequest(bad)).toBeNull();
    expect(readRequest({ ...request(), warnings: 'deletes', why: 7 })).toMatchObject({ warnings: [], why: null });
  });

  it('shows a command as allowed only after the hub says so', async () => {
    let answer: (v: unknown) => void = () => {};
    const { hub, event, calls } = make((m) => (m === 'POST' ? new Promise((r) => (answer = r)) : Promise.resolve([request()])));
    await settle();
    event(request());
    const shown = signature(request());
    const p = hub.decide('c1', 'allow_room', '  go on ', shown);
    void hub.decide('c1', 'allow_once', '', shown); // a second answer while the first is on its way
    expect(entry(hub)).toMatchObject({ sending: 'allow_room', request: { status: 'pending' } });
    answer(request({ status: 'allowed', scope: 'room' }));
    await p;
    expect(entry(hub)).toMatchObject({ sending: null, request: { status: 'allowed', scope: 'room' } });
    expect(hub.store.get().rules).toBe(1);
    expect(calls.filter(([m]) => m === 'POST')).toEqual([['POST', '/command-requests/c1', { decision: 'allow_room', note: 'go on' }]]);
  });

  it.each([
    ['an empty answer', null],
    ['one that is still pending', request()],
    ['one about another request', request({ id: 'c9', status: 'allowed' })],
  ])('does not take %s for a yes', async (_n, reply) => {
    const { hub } = make(async (m) => (m === 'POST' ? reply : [request()]));
    await settle();
    await hub.decide('c1', 'allow_once', '', signature(request()));
    expect(entry(hub).request.status).toBe('pending');
    expect(entry(hub).error).toMatch(/did not confirm/);
  });

  it('sends nothing for a card that changed, ended or ran out of time', async () => {
    const { hub, event, calls } = make(async () => []);
    await settle();
    event(request());
    event(request({ command: 'npm test --all' }));
    await hub.decide('c1', 'allow_once', '', signature(request()));
    event(request({ id: 'c2', expiresAt: new Date(Date.now() - 1).toISOString() }));
    await hub.decide('c2', 'allow_once', '', signature(request({ id: 'c2' })));
    event(request({ id: 'c3' }));
    event(request({ id: 'c3', status: 'expired' }));
    await hub.decide('c3', 'allow_once', '', signature(request({ id: 'c3' })));
    expect(calls.filter(([m]) => m === 'POST')).toEqual([]);
  });

  it('already_decided: says so, and takes the outcome from the hub', async () => {
    const { hub, event } = make(async (m) => {
      if (m === 'POST') throw new ApiError(409, 'already_decided', 'This request is already denied');
      return [];
    });
    await settle();
    event(request());
    await hub.decide('c1', 'allow_once', '', signature(request()));
    expect(entry(hub)).toMatchObject({ gone: true, sent: null, sending: null, request: { status: 'pending' } });
    event(request({ status: 'denied' }));
    expect(entry(hub)).toMatchObject({ gone: false, request: { status: 'denied' } });
  });

  it('any other 409: the hub’s own reason, with hidden characters shown, and never allowed', async () => {
    const { hub } = make(async (m) => {
      if (m === 'POST') throw new ApiError(409, 'something_new', 'The folder is busy\u202E');
      return [request()];
    });
    await settle();
    await hub.decide('c1', 'allow_once', '', signature(request()));
    expect(entry(hub).request.status).toBe('pending');
    expect(entry(hub).error).toContain('The folder is busy[U+202E]');
  });

  it('a network failure leaves it open whether the answer arrived', async () => {
    let list: CommandRequest[] = [request()];
    let down = true;
    const { hub } = make(async (m) => {
      if (m === 'POST' && down) throw new ApiError(0, 'network', 'x');
      if (m === 'POST') return request({ status: 'allowed', scope: 'once' });
      return list;
    });
    await settle();
    await hub.decide('c1', 'allow_once', '', signature(request()));
    expect(entry(hub)).toMatchObject({ uncertain: true, gone: false, request: { status: 'pending' } });
    expect(entry(hub).error).toMatch(/could not be reached/);
    list = [];
    await hub.refresh();
    expect(results(hub.store.get(), 'r1')[0]).toMatchObject({ gone: true, uncertain: true });
    // Back again, so it can be answered after all.
    list = [request()];
    await hub.refresh();
    down = false;
    await hub.decide('c1', 'allow_once', '', signature(request()));
    expect(entry(hub).request.status).toBe('allowed');
  });

  it('a list that was already out of date does not remove a request that came meanwhile', async () => {
    let answer: (v: unknown) => void = () => {};
    const { hub, event } = make(() => new Promise((r) => (answer = r)));
    event(request());
    answer([]);
    await settle();
    expect(waiting(hub.store.get())).toHaveLength(1);
    // And one that settled while an old list was on its way stays settled.
    void hub.refresh();
    event(request({ status: 'denied' }));
    answer([request()]);
    await settle();
    expect(waiting(hub.store.get())).toHaveLength(0);
  });

  it('forgets a deleted room, and everything once nothing shows it', async () => {
    const { hub, event, release } = make(async () => []);
    await settle();
    event(request());
    event(request({ id: 'c2', roomId: 'r2' }));
    hub.onEvent({ type: 'room.deleted', roomId: 'r1' });
    expect(Object.keys(hub.store.get().entries)).toEqual(['c2']);
    release();
    expect(hub.store.get().entries).toEqual({});
  });
});
