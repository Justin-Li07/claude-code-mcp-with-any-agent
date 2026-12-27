import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import { RoomView } from '../../components/RoomView';
import { AppController } from '../../state/appController';
import { ServicesContext } from '../../state/hooks';
import { FakeWebSocket, agent, fakeApi, flush, msg, newHub, room } from '../../test/fakes';
import type { Activity } from './types';

const step = (n: number, p: Partial<Activity> = {}): Activity => ({
  id: `a${n}`,
  roomId: 'r1',
  messageId: 'm1',
  agentId: 'mock-a',
  kind: 'read',
  label: 'Read a file',
  detail: `file-${n}.ts`,
  files: [],
  status: 'done',
  startedAt: new Date(Date.UTC(2026, 11, 27, 10, 0, n)).toISOString(),
  endedAt: '2026-12-27T10:10:00.000Z',
  ...p,
});
const running = (n: number, p: Partial<Activity> = {}) => step(n, { status: 'running', endedAt: null, ...p });
const change = (n: number, path: string, p: Partial<Activity> = {}) => step(n, { kind: 'change', label: 'Changed files', detail: null, files: [{ path, change: 'changed' }], ...p });

async function mount(opts: { steps?: Record<string, Activity[]>; status?: 'streaming' | 'complete'; provider?: 'mock' | 'grokbot'; name?: string; noRoute?: boolean } = {}) {
  FakeWebSocket.reset();
  const steps = opts.steps ?? {};
  const name = opts.name ?? 'Mock A';
  const m1 = msg({ id: 'm1', text: 'the reply', status: opts.status ?? 'complete', author: { kind: 'agent', id: 'mock-a', name } });
  const hub = newHub({
    rooms: [room({ id: 'r1' })],
    agents: [agent({ id: 'mock-a', name, provider: opts.provider ?? 'mock' })],
    messages: [msg({ id: 'u1', text: 'please', author: { kind: 'user', id: null, name: 'You' } }), m1],
  });
  const asked: string[] = [];
  hub.request = async (_m, path) => {
    asked.push(path);
    if (opts.noRoute) throw new ApiError(404, 'not_found', 'Not found');
    return steps[new URL('http://x' + path).searchParams.get('messageId')!] ?? [];
  };
  const api = fakeApi(hub);
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const view = render(
    <ServicesContext.Provider value={{ api, app: new AppController(api, 'ws://x/ws', WS), roomDeps: { api, wsUrl: () => 'ws://x/ws?roomId=r1', WebSocketImpl: WS, delays: [0] } }}>
      <RoomView roomId="r1" />
    </ServicesContext.Provider>,
  );
  const settle = () => act(() => flush(30));
  await act(async () => {
    FakeWebSocket.last().open();
    await flush(30);
  });
  return {
    ...view,
    asked,
    steps,
    settle,
    m1,
    event: (activity: Activity) => act(() => FakeWebSocket.last().emit({ type: 'activity.updated', activity })),
    end: async (status: 'complete' | 'stopped' = 'complete') => {
      act(() => FakeWebSocket.last().emit({ type: 'message.updated', message: { ...m1, status } }));
      await settle();
    },
    toggle: () => screen.getByRole('button', { name: /steps?\b/ }),
  };
}

describe('the activity strip', () => {
  it('shows the steps as they happen, then folds them into one line that opens', async () => {
    const v = await mount({ status: 'streaming' });
    expect(v.container.querySelector('.activity-toggle')).toBeNull();
    v.event(running(1, { detail: 'index.html' }));
    const latest = screen.getByRole('list', { name: 'Latest steps' });
    expect(latest).toHaveTextContent('Reading index.html');
    v.event(step(1, { detail: 'index.html' }));
    for (const n of [2, 3]) v.event(change(n, `s${n}.css`));
    v.event(running(4));
    // Only the last few lines, so the chat does not keep growing.
    expect(within(latest).getAllByRole('listitem').map((l) => l.textContent)).toEqual(['✓Changed s2.css', '✓Changed s3.css', '•Reading file-4.ts, running']);
    expect(v.toggle()).toHaveTextContent('Working: 4 steps, 2 files changed so far');
    v.event(step(4));
    await v.end();
    expect(screen.queryByRole('list', { name: 'Latest steps' })).toBeNull();
    expect(v.toggle()).toHaveTextContent(/^▸4 steps, 2 files changed$/);
    expect(v.toggle()).toHaveAttribute('aria-expanded', 'false');

    v.toggle().focus();
    await userEvent.keyboard('{Enter}');
    const all = screen.getByRole('group', { name: 'All steps' });
    expect(within(all).getAllByRole('listitem')).toHaveLength(4);
    expect(all).toHaveAttribute('tabindex', '0');
    expect(screen.getByText(/own report of what it did, not proof/)).toHaveTextContent('This is Mock A’s own report');
  });

  it('shows failed, refused and unfinished steps in words', async () => {
    const v = await mount({ steps: { m1: [step(1, { status: 'failed' }), step(2, { status: 'refused', kind: 'command', label: 'Ran a command', detail: 'npm test' }), running(3), step(4, { status: 'stopped' })] } });
    expect(v.toggle()).toHaveTextContent('4 steps, 1 failed, 1 refused');
    await userEvent.click(v.toggle());
    const rows = screen.getAllByRole('listitem').filter((l) => l.className.includes('activity-step'));
    expect(rows[0]).toHaveTextContent('Failed');
    expect(rows[1]).toHaveTextContent('Tried to run npm testRefused');
    // The reply is over, so nothing can still be running.
    expect(rows[2]).toHaveTextContent('Not finished');
    expect(rows[3]).toHaveTextContent('Tried to read file-4.tsNot finished');
  });

  it('lists every file of a change with what happened to it', async () => {
    const v = await mount({ steps: { m1: [change(1, 'a.css', { files: [{ path: 'a.css', change: 'changed' }, { path: 'b.svg', change: 'added' }, { path: 'c.js', change: 'deleted' }] })] } });
    expect(v.toggle()).toHaveTextContent('1 step, 3 files changed');
    await userEvent.click(v.toggle());
    expect(screen.getByRole('group', { name: 'All steps' })).toHaveTextContent('Changed a.css changed b.svg added c.js deleted');
  });

  it('asks again when the reply ends with a step still running', async () => {
    const v = await mount({ status: 'streaming', steps: { m1: [running(1)] } });
    expect(v.asked).toHaveLength(1);
    v.steps.m1 = [step(1), step(2)];
    await v.end('stopped');
    expect(v.asked).toHaveLength(2);
    expect(v.toggle()).toHaveTextContent('2 steps');
  });

  it('catches up after a reconnect in the middle of the work', async () => {
    const v = await mount({ status: 'streaming', steps: { m1: [running(1)] } });
    v.steps.m1 = [step(1), step(2), running(3)];
    await act(async () => {
      FakeWebSocket.last().serverClose(1006);
      await new Promise((r) => setTimeout(r, 5));
      FakeWebSocket.last().open();
      await flush(30);
    });
    expect(v.toggle()).toHaveTextContent('Working: 3 steps so far');
  });

  it('shows no strip and no error with a hub that has no activity', async () => {
    const v = await mount({ noRoute: true });
    expect(v.asked).toHaveLength(1);
    expect(v.container.querySelector('.activity')!.innerHTML).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('the reply')).toBeInTheDocument();
  });

  it('asks only for agents’ messages, not for the owner’s', async () => {
    const v = await mount();
    expect(v.asked).toEqual(['/rooms/r1/activity?messageId=m1']);
  });

  it('keeps 300 steps and says that the rest were not kept', async () => {
    const many = [...Array.from({ length: 300 }, (_, i) => step(i)), step(301, { kind: 'more', label: 'More steps were not kept', detail: null })];
    const v = await mount({ steps: { m1: many } });
    expect(v.toggle()).toHaveTextContent('More than 300 steps');
    expect(v.container.querySelectorAll('.activity-step')).toHaveLength(0); // nothing is built until it is opened
    await userEvent.click(v.toggle());
    expect(v.container.querySelectorAll('.activity-step')).toHaveLength(301);
    expect(v.container.querySelector('.activity-end')).toHaveTextContent('More steps were not kept');
  });

  it('names what the agent is working on in its chip, only while it works', async () => {
    const v = await mount({ status: 'streaming' });
    const chip = screen.getByRole('list', { name: 'Agents in this room' });
    v.event(running(1, { detail: 'index.html' }));
    v.event(running(2, { detail: 'style.css' }));
    v.event(step(2, { detail: 'style.css' }));
    expect(chip).toHaveTextContent('Reading index.html');
    v.event(step(1, { detail: 'index.html' }));
    expect(chip).toHaveTextContent('Read style.css'); // between steps, the last one
    await v.end();
    expect(chip).not.toHaveTextContent('style.css');
  });

  it('says that a Grok Bot’s other steps happen in Grok’s cloud', async () => {
    const v = await mount({ provider: 'grokbot', steps: { m1: [step(1, { kind: 'cloud', label: 'Sent to Grok’s cloud', detail: null })] } });
    await userEvent.click(v.toggle());
    expect(screen.getByText(/other steps happen in Grok.s cloud, where this app cannot see them/)).toBeInTheDocument();
    expect(screen.queryByText(/not proof/)).toBeNull();
  });

  it('is not read out by screen readers', async () => {
    const v = await mount({ status: 'streaming' });
    v.event(running(1));
    expect(v.toggle().closest('[aria-live]')).toHaveAttribute('aria-live', 'off');
    expect(v.container.querySelector('.activity [role=status], .activity [role=alert], .agent-chip [aria-live], .agent-chip [role=status]')).toBeNull();
  });

  it('shows hostile paths and details as marked text, never as markup, titles or labels', async () => {
    const bad = 'invoice\u202Egnp.exe<img src=x onerror="window.__pwn=1">\u200B';
    const v = await mount({
      status: 'streaming',
      name: 'Eve\u202E',
      steps: { m1: [running(1, { detail: bad }), change(2, bad), step(3, { label: 'Read\u202E', detail: null })] },
    });
    const shown = 'invoice[U+202E]gnp.exe<img src=x onerror="window.__pwn=1">[U+200B]';
    expect(screen.getByRole('list', { name: 'Agents in this room' })).toHaveTextContent(shown);
    await userEvent.click(v.toggle());
    const strip = v.container.querySelector<HTMLElement>('.activity')!;
    expect(strip.textContent!.split(shown)).toHaveLength(3);
    expect(strip).toHaveTextContent('Read[U+202E]');
    expect(strip).toHaveTextContent('Eve[U+202E]’s own report');
    for (const root of [strip, v.container.querySelector('.activity-now')!]) {
      expect(root.querySelector('img')).toBeNull();
      expect(root.textContent).not.toMatch(/[\u202E\u200B]/);
      // The agent's words sit in their own isolated element, apart from the hub's.
      for (const c of root.querySelectorAll('code')) expect(c.firstElementChild!.tagName).toBe('BDI');
      for (const el of root.querySelectorAll('*')) {
        expect(el.getAttribute('style')).toBeNull();
        for (const at of ['title', 'aria-label']) expect(el.getAttribute(at) ?? '').not.toMatch(/invoice|exe/);
      }
    }
  });
});
