import { describe, expect, it } from 'vitest';
import type { Approval } from '../api/types';
import { FakeWebSocket, agent, fakeApi, flush, newHub, room } from '../test/fakes';
import { AppController, mergeApprovals, pendingApprovals, pushingApprovals, laterApproval } from './appController';

const push = { remote: 'origin', branch: 'team/x', commit: 'a'.repeat(40), files: ['a.ts'] };
function approval(over: Partial<Approval> = {}): Approval {
  return {
    id: 'apr_1',
    roomId: 'r0',
    agentId: 'mock-a',
    title: 'Push team/x',
    details: '',
    push,
    status: 'pending',
    note: null,
    createdAt: '2026-12-24T10:00:00.000Z',
    decidedAt: null,
    standing: false,
    coveredBy: null,
    ...over,
  };
}

/** An app whose GET /api/approvals answers by status from `lists`. */
async function startApp(lists: () => Partial<Record<Approval['status'] | 'all', Approval[]>>, decide?: (id: string) => Promise<Approval>) {
  FakeWebSocket.reset();
  const hub = newHub({ rooms: [room({ id: 'r0' })], agents: [agent({ id: 'mock-a' })] });
  const api = fakeApi(hub);
  const asked: string[] = [];
  api.approvals = (q = {}) => {
    asked.push(q.status ?? 'all');
    return Promise.resolve(lists()[q.status ?? 'all'] ?? []);
  };
  if (decide) api.decideApproval = (id) => decide(id);
  const app = new AppController(api, 'ws://hub/ws', FakeWebSocket as unknown as typeof WebSocket, [10], 0);
  app.start();
  const ws = FakeWebSocket.last();
  ws.open();
  await flush();
  return { app, ws, asked };
}

describe('pushing approvals', () => {
  it('is neither waiting nor settled', () => {
    const s = { approvals: [approval({ status: 'pushing' }), approval({ id: 'apr_2' })] } as never;
    expect(pendingApprovals(s).map((a) => a.id)).toEqual(['apr_2']);
    expect(pushingApprovals(s).map((a) => a.id)).toEqual(['apr_1']);
  });

  it('a status never moves back: pending < pushing < settled', () => {
    const settled = approval({ status: 'approved' });
    expect(laterApproval(settled, approval({ status: 'pushing' }))).toBe(settled);
    const fresh = approval({ status: 'failed' });
    expect(laterApproval(approval({ status: 'pushing' }), fresh)).toBe(fresh);
  });

  it('shows pushing from the event while the decision is still running, then the answer', async () => {
    let finish!: (a: Approval) => void;
    const { app, ws } = await startApp(
      () => ({ pending: [approval()] }),
      () => new Promise<Approval>((r) => (finish = r)),
    );
    expect(pendingApprovals(app.store.get())).toHaveLength(1);
    const decided = app.decideApproval('apr_1', { decision: 'approve' });
    ws.emit({ type: 'approval.updated', approval: approval({ status: 'pushing', decidedAt: '2026-12-24T10:01:00.000Z' }) });
    await flush();
    expect(app.store.get().approvals[0].status).toBe('pushing');
    expect(pendingApprovals(app.store.get())).toHaveLength(0);
    finish(approval({ status: 'approved', decidedAt: '2026-12-24T10:01:00.000Z' }));
    await decided;
    expect(app.store.get().approvals[0].status).toBe('approved');
  });

  it('a late pushing event does not undo the answer that the push finished', async () => {
    const { app, ws } = await startApp(
      () => ({ pending: [approval()] }),
      () => Promise.resolve(approval({ status: 'failed', note: 'Push not confirmed: timed out' })),
    );
    await app.decideApproval('apr_1', { decision: 'approve' });
    ws.emit({ type: 'approval.updated', approval: approval({ status: 'pushing' }) });
    await flush();
    expect(app.store.get().approvals[0].status).toBe('failed');
  });

  it('after a reload in the middle of a push, the sync fetches pushing ones too', async () => {
    const covered = approval({ id: 'apr_c', status: 'pushing', coveredBy: 'apr_s' });
    const { app, asked } = await startApp(() => ({ pending: [], pushing: [covered] }));
    expect(asked).toEqual(expect.arrayContaining(['pending', 'pushing']));
    expect(pushingApprovals(app.store.get()).map((a) => a.id)).toEqual(['apr_c']);
    expect(pendingApprovals(app.store.get())).toHaveLength(0);
  });

  it('a push that settled while disconnected is loaded from the history on reconnect', async () => {
    let lists: Partial<Record<Approval['status'] | 'all', Approval[]>> = { pending: [], pushing: [approval({ status: 'pushing' })] };
    const { app, ws, asked } = await startApp(() => lists);
    expect(app.store.get().approvals[0].status).toBe('pushing');
    lists = { pending: [], pushing: [], all: [approval({ status: 'approved' })] };
    asked.length = 0;
    ws.serverClose(1006);
    await new Promise((r) => setTimeout(r, 60));
    FakeWebSocket.last().open();
    await flush();
    await flush();
    expect(asked).toContain('all');
    expect(app.store.get().approvals.map((a) => a.status)).toEqual(['approved']);
  });

  it('mergeApprovals keeps held pushing ones when the hub has no pushing list', () => {
    const held = [approval({ status: 'pushing' })];
    expect(mergeApprovals(held, [], null)).toHaveLength(1);
    expect(mergeApprovals(held, [], [])).toHaveLength(0);
  });
});
