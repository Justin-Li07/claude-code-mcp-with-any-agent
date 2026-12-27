import { ApiError } from '../../api/client';
import type { Activity } from './types';
import { ActivityPart, mergeSteps, readActivity, upsertStep } from './activityStore';
import { stepWords, summary } from './summary';

const at = (n: number) => new Date(Date.UTC(2026, 11, 27, 10, 0, n)).toISOString();
export const step = (n: number, p: Partial<Activity> = {}): Activity => ({
  id: `a${n}`,
  roomId: 'r1',
  messageId: 'm1',
  agentId: 'mock-a',
  kind: 'read',
  label: 'Reading',
  detail: `file-${n}.ts`,
  files: [],
  status: 'done',
  startedAt: at(n),
  endedAt: at(n),
  ...p,
});
const running = (n: number, p: Partial<Activity> = {}) => step(n, { status: 'running', endedAt: null, ...p });
const ids = (l: readonly Activity[]) => l.map((a) => a.id).join(' ');
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A hub whose answers the test releases one by one. */
function hub() {
  const calls: { id: string; answer: (v: unknown) => void; fail: (e: unknown) => void }[] = [];
  const request = (_m: string, path: string) =>
    new Promise((answer, fail) => calls.push({ id: new URL('http://x' + path).searchParams.get('messageId')!, answer, fail }));
  const part = new ActivityPart({ roomId: 'r1', api: { request } as never });
  const event = (activity: unknown) => part.onEvent({ type: 'activity.updated', activity: activity as Activity });
  return { calls, part, event };
}

describe('steps in any order', () => {
  it('keeps the order of arrival, replaces by id, and never reopens a finished step', () => {
    let l: readonly Activity[] = [];
    for (const a of [step(3), running(1), step(1), running(1), step(3), step(2)]) l = upsertStep(l, a);
    expect(ids(l)).toBe('a3 a1 a2');
    expect(l.every((a) => a.status === 'done')).toBe(true);
    expect(upsertStep(l, step(1, { status: 'refused' }))[1].status).toBe('refused'); // a refusal can come late
    expect(upsertStep(l, step(2))).toBe(l); // a repeat changes nothing, so nothing renders
  });

  it('a list keeps what events said while it was on its way, and drops what the hub no longer has', () => {
    const held = [step(0), step(1), running(2), step(4)];
    const l = mergeSteps(held, [running(1), step(2), step(3), step(3)], new Set(['a1', 'a4']));
    expect(ids(l)).toBe('a1 a2 a3 a4');
    expect(l.map((a) => a.status)).toEqual(['done', 'done', 'done', 'done']);
  });

  it('takes only what it understands', () => {
    for (const bad of [null, 'x', {}, { ...step(1), status: 'maybe' }, { ...step(1), label: 7 }]) expect(readActivity(bad)).toBeNull();
    const odd = readActivity({ ...step(1), kind: 'from-a-newer-hub', detail: 5, files: [null, { path: 1, change: 'added' }, { path: 'a', change: 'moved' }, { path: 'b', change: 'added' }] });
    expect(odd).toMatchObject({ kind: 'from-a-newer-hub', detail: null, files: [{ path: 'b', change: 'added' }] });
  });
});

describe('loading steps', () => {
  it('loads only watched messages, three at a time, newest first, once each', async () => {
    const { calls, part } = hub();
    const stops = Array.from({ length: 8 }, (_, i) => part.watch(`m${i}`));
    expect(calls.map((c) => c.id)).toEqual(['m0', 'm1', 'm2']);
    stops[6](); // scrolled away before its turn
    for (let i = 0; i < 7; i++) {
      calls[i].answer([]);
      await tick();
    }
    expect(calls.map((c) => c.id)).toEqual(['m0', 'm1', 'm2', 'm7', 'm5', 'm4', 'm3']);
    part.watch('m0');
    expect(calls).toHaveLength(7);
    part.watch('m6');
    expect(calls).toHaveLength(8);
  });

  it('after a reconnect asks again for what is on screen, and for the rest when it is seen', async () => {
    const { calls, part, event } = hub();
    part.watch('m1');
    const stop = part.watch('m2');
    calls[0].answer([running(1)]);
    calls[1].answer([]);
    await tick();
    stop();
    part.onSync();
    expect(calls.slice(2).map((c) => c.id)).toEqual(['m1']);
    event(step(2)); // arrives before the answer
    calls[2].answer([step(1)]);
    await tick();
    expect(ids(part.steps('m1').get())).toBe('a1 a2');
    part.watch('m2');
    expect(calls.at(-1)!.id).toBe('m2');
    expect(calls).toHaveLength(4);
  });

  it('a second reconnect during a request asks once more after it', async () => {
    const { calls, part } = hub();
    part.watch('m1');
    part.onSync();
    expect(calls).toHaveLength(1);
    calls[0].answer([]);
    await tick();
    expect(calls).toHaveLength(2);
  });

  it('a hub without the route is asked no more until the next connection, or its first event', async () => {
    const { calls, part, event } = hub();
    for (let i = 0; i < 6; i++) part.watch(`m${i}`);
    calls[0].fail(new ApiError(404, 'not_found', 'Not found'));
    calls[1].fail(new ApiError(404, 'not_found', 'Not found'));
    calls[2].fail(new ApiError(404, 'not_found', 'Not found'));
    await tick();
    expect(calls).toHaveLength(3);
    expect(part.steps('m1').get()).toEqual([]);
    part.onSync();
    expect(calls).toHaveLength(6);
    for (const c of calls.slice(3)) c.fail(new ApiError(404, 'not_found', 'Not found'));
    await tick();
    event(step(1));
    expect(calls).toHaveLength(9);
  });

  it('tries a failed request once more, then waits for the next connection', async () => {
    vi.useFakeTimers();
    try {
      const { calls, part } = hub();
      part.watch('m1');
      for (const n of [0, 1]) {
        calls[n].fail(new ApiError(500, 'internal', 'Internal error'));
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(calls).toHaveLength(2);
      part.onSync();
      expect(calls).toHaveLength(3);
      part.dispose();
      calls[2].fail(new ApiError(0, 'network', 'gone'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps events for a message it does not know, and ignores other rooms and other events', () => {
    const { part, event } = hub();
    event(step(1, { messageId: 'later' }));
    event(step(2, { roomId: 'r2' }));
    event(null);
    part.onEvent({ type: 'room.deleted', roomId: 'r1' });
    expect(ids(part.steps('later').get())).toBe('a1');
    expect(part.steps('m1').get()).toEqual([]);
  });
});

describe('the folded line', () => {
  const change = (n: number, path: string, p: Partial<Activity> = {}) => step(n, { kind: 'change', files: [{ path, change: 'changed' }], ...p });
  it('counts steps, different files, failures and refusals', () => {
    expect(summary([step(1)])).toBe('1 step');
    expect(summary([step(1), change(2, 'a.css'), change(3, 'a.css'), change(4, 'b.css')])).toBe('4 steps, 2 files changed');
    expect(summary([change(1, 'a'), change(2, 'b', { status: 'failed' }), step(3, { status: 'refused' })])).toBe('3 steps, 1 file changed, 1 failed, 1 refused');
  });
  it('says when the hub stopped keeping them', () => {
    const kept = Array.from({ length: 300 }, (_, i) => step(i));
    expect(summary(kept)).toBe('300 steps');
    expect(summary([...kept, step(300, { kind: 'more' })])).toBe('More than 300 steps');
  });
});

describe('the words of a step', () => {
  it('read on into what the step was about, and never claim that a refused step happened', () => {
    expect(stepWords(running(1))).toBe('Reading');
    expect(stepWords(step(1))).toBe('Read');
    expect(stepWords(step(1, { kind: 'command', status: 'refused' }))).toBe('Tried to run');
    expect(stepWords(step(1, { label: 'Read a file', detail: null }))).toBe('Read a file');
    expect(stepWords(step(1, { kind: 'tool', label: 'Used a tool' }))).toBe('Used a tool:');
    expect(stepWords(step(1, { kind: 'new' as never, label: 'Did something new' }))).toBe('Did something new:');
  });
});
