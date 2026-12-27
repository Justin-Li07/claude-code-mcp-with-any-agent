import { describe, expect, it } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import type { Approval } from '../../api/types';
import { AppController } from '../../state/appController';
import { ServicesContext, type Services } from '../../state/hooks';
import { FakeWebSocket, agent, fakeApi, flush, newHub, room } from '../../test/fakes';
import { ApprovalsScreen } from './ApprovalsScreen';

const push = { remote: 'origin', branch: 'team/x', commit: 'a'.repeat(40), files: ['a.ts'] };
const base: Approval = {
  id: 'apr_p',
  roomId: 'r1',
  agentId: 'mock-a',
  title: 'Push team/x',
  details: '',
  push,
  status: 'pushing',
  note: null,
  createdAt: '2026-12-24T10:00:00.000Z',
  decidedAt: '2026-12-24T10:01:00.000Z',
  standing: false,
  coveredBy: null,
};

/** The Approvals screen on a fresh app, as after a reload: the hub answers GET /api/approvals from `lists`. */
async function mount(lists: Partial<Record<string, Approval[]>>) {
  FakeWebSocket.reset();
  const hub = newHub({ rooms: [room({ id: 'r1', name: 'Docs' })], agents: [agent({ id: 'mock-a', name: 'Mock A' })] });
  const api = fakeApi(hub);
  api.approvals = (q = {}) => Promise.resolve(lists[q.status ?? 'all'] ?? []);
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const app = new AppController(api, 'ws://x/ws', WS, undefined, 0);
  const services: Services = { api, app, roomDeps: { api, wsUrl: (id) => `ws://x/ws?roomId=${id}`, WebSocketImpl: WS } };
  app.start();
  const ws = FakeWebSocket.last();
  await act(async () => {
    ws.open();
    await flush(10);
  });
  render(
    <ServicesContext.Provider value={services}>
      <ApprovalsScreen />
    </ServicesContext.Provider>,
  );
  await act(async () => {
    await flush(10);
  });
  return { ws };
}

const history = () => screen.getByRole('region', { name: 'History' });
const waiting = () => screen.getByRole('region', { name: /Waiting for you/ });

describe('Approvals screen: pushing', () => {
  it('after a reload in the middle of a push: in the history, labelled Pushing now, not waiting', async () => {
    await mount({ pending: [], pushing: [base], all: [base] });
    const card = within(history()).getByTestId('approval-card');
    expect(within(card).getByText('Pushing now', { selector: '.approval-status' })).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
    expect(within(waiting()).getByText('Nothing is waiting for a decision.')).toBeInTheDocument();
  });

  it('live: pending, then Pushing now from the event, then Approved', async () => {
    const pending = { ...base, status: 'pending' as const, decidedAt: null };
    const { ws } = await mount({ pending: [pending], all: [pending] });
    expect(within(waiting()).getByTestId('approval-card')).toBeInTheDocument();
    await act(async () => {
      ws.emit({ type: 'approval.updated', approval: base });
      await flush();
    });
    expect(within(history()).getByText('Pushing now', { selector: '.approval-status' })).toBeInTheDocument();
    expect(within(waiting()).queryByTestId('approval-card')).toBeNull();
    await act(async () => {
      ws.emit({ type: 'approval.updated', approval: { ...base, status: 'approved' } });
      await flush();
    });
    expect(within(history()).getByText('Approved', { selector: '.approval-status' })).toBeInTheDocument();
    expect(within(history()).getByText(/only this commit was pushed/)).toBeInTheDocument();
  });
});
