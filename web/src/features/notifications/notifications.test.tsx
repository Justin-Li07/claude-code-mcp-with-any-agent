import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AfkSession, Approval, HubEvent, Team } from '../../api/types';
import { AppController } from '../../state/appController';
import { FakeWebSocket, agent, afkSession, fakeApi, flush, iso, msg, newHub, room, type FakeHub } from '../../test/fakes';
import { forgetClaims } from './claims';
import { compose } from './content';
import { NotificationSettings } from './NotificationSettings';
import { SETTING_KEY, notificationState, turnOff, turnOn } from './setting';
import { BURST_MS, NotificationWatcher } from './watcher';

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static answer: NotificationPermission = 'granted';
  static shown: FakeNotification[] = [];
  static requestPermission = vi.fn(async () => (FakeNotification.permission = FakeNotification.answer));
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor(
    readonly title: string,
    readonly options: NotificationOptions = {},
  ) {
    FakeNotification.shown.push(this);
  }
  close() {
    this.closed = true;
    this.onclose?.();
  }
}

let hidden = true;
const bodies = () => FakeNotification.shown.map((n) => n.options.body);
const watchers: NotificationWatcher[] = [];
const apps: AppController[] = [];

beforeEach(() => {
  hidden = true;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  FakeNotification.permission = 'granted';
  FakeNotification.answer = 'granted';
  FakeNotification.shown = [];
  FakeNotification.requestPermission.mockClear();
  vi.stubGlobal('Notification', FakeNotification);
  localStorage.clear();
  localStorage.setItem(SETTING_KEY, 'on');
  forgetClaims();
  window.location.hash = '';
  vi.useFakeTimers();
});

afterEach(() => {
  for (const w of watchers.splice(0)) w.dispose();
  for (const a of apps.splice(0)) a.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const team = (status: Team['status']): Team => ({ parentRoomId: 'r1', goal: 'g', startedBy: { id: 'a', name: 'A' }, leadId: 'a', branch: 'team/secret-branch', turnLimit: 8, status, summary: 'secret summary' });

function approval(p: Partial<Approval> & { id: string }): Approval {
  return { roomId: 'r1', agentId: 'a', title: 'SECRET title', details: 'SECRET details', push: null, status: 'pending', note: null, createdAt: '2026-12-24T10:00:00.000Z', decidedAt: null, standing: false, coveredBy: null, ...p };
}

const hubWith = (p: Partial<FakeHub> = {}) =>
  newHub({ rooms: [room({ id: 'r1', name: 'Kitchen' }), room({ id: 't1', name: 'Painters', team: team('working') })], agents: [agent({ id: 'a', name: 'Ada' }), agent({ id: 'b', name: 'Bo' })], ...p });

async function start(hub = hubWith()) {
  FakeWebSocket.reset();
  const api = fakeApi(hub);
  const app = new AppController(api, 'ws://hub/ws', FakeWebSocket as unknown as typeof WebSocket, [10], 0);
  const watcher = new NotificationWatcher(app);
  watchers.push(watcher);
  apps.push(app);
  watcher.start();
  app.start();
  const ws = () => FakeWebSocket.last();
  ws().open();
  await flush(30);
  const emit = async (...events: HubEvent[]) => {
    for (const e of events) ws().emit(e);
    await flush(30);
  };
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(BURST_MS);
  };
  /** The hub says a turn ended (contract v1.35). */
  const turn = (status: Extract<HubEvent, { type: 'turn.ended' }>['status'], messageId: string | null = 'm-turn', roomId = 'r1') =>
    emit({ type: 'turn.ended', roomId, agentId: 'a', messageId, status });
  return { hub, app, watcher, ws, emit, settle, turn };
}

const ADA = iso('Ada');
const KITCHEN = iso('Kitchen');

describe('what raises a notice', () => {
  it('an approval that waits, once, and clicking opens it', async () => {
    const t = await start();
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    await t.emit({ type: 'approval.updated', approval: approval({ id: 'p 1' }) });
    await t.emit({ type: 'approval.updated', approval: approval({ id: 'p 1' }) });
    await t.settle();
    expect(bodies()).toEqual([`${ADA} is waiting for your approval in ${KITCHEN}.`]);
    expect(FakeNotification.shown[0].title).toBe('Tessera needs you');
    FakeNotification.shown[0].onclick!();
    expect(focus).toHaveBeenCalled();
    expect(window.location.hash).toBe('#/approvals?id=p%201');
    expect(FakeNotification.shown[0].closed).toBe(true);
    focus.mockRestore();
  });

  it('a turn that fails, once, and clicking opens the room', async () => {
    const t = await start();
    await t.turn('failed');
    await t.turn('failed');
    await t.settle();
    expect(bodies()).toEqual([`${ADA} could not finish a turn in ${KITCHEN}.`]);
    vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    FakeNotification.shown[0].onclick!();
    expect(window.location.hash).toBe('#/room/r1');
  });

  it('a turn of an unavailable agent, which fails without the agent ever being busy', async () => {
    const hub = hubWith();
    hub.agents[0].status = 'unavailable';
    const t = await start(hub);
    await t.turn('failed');
    await t.settle();
    expect(bodies()).toEqual([`${ADA} could not finish a turn in ${KITCHEN}.`]);
  });

  it('the very event the real hub sends for an unavailable agent, the only one that arrives', async () => {
    const hub = hubWith({ agents: [agent({ id: 'claude', name: 'Claude', status: 'unavailable' })], rooms: [room({ id: 'room_11e7b7327c9347b4826b', name: 'Kitchen' })] });
    const t = await start(hub);
    await t.emit({ type: 'turn.ended', roomId: 'room_11e7b7327c9347b4826b', agentId: 'claude', messageId: 'msg_a67a29e536884b10b4b5', status: 'failed' });
    await t.settle();
    expect(bodies()).toEqual([`${iso('Claude')} could not finish a turn in ${KITCHEN}.`]);
  });

  it('a failed turn in a team room names the room the team works for, not the team', async () => {
    const t = await start();
    await t.turn('failed', 'm1', 't1');
    await t.settle();
    expect(bodies()).toEqual([`${ADA} could not finish a turn in a team in ${KITCHEN}.`]);
  });

  it.each(['finished', 'stopped'] as const)('a team that has %s, once', async (status) => {
    const t = await start();
    await t.emit({ type: 'room.updated', room: room({ id: 't1', name: 'Painters', team: team(status) }) });
    await t.emit({ type: 'room.updated', room: room({ id: 't1', name: 'Painters 2', team: team(status) }) });
    await t.settle();
    expect(bodies()).toEqual([`A team has ${status} in ${KITCHEN}.`]);
  });

  it('an away session that ends', async () => {
    const t = await start();
    const s: AfkSession = afkSession({ id: 's1', goal: 'SECRET goal', allowedCommands: ['SECRET command'] });
    await t.emit({ type: 'afk.updated', session: s });
    await t.emit({ type: 'afk.updated', session: { ...s, status: 'finished', leadReport: 'SECRET report' } });
    await t.emit({ type: 'afk.updated', session: { ...s, status: 'finished' } });
    await t.settle();
    expect(bodies()).toEqual([`Away mode finished in ${KITCHEN}.`]);
  });

  it('an away session that was running at page load and then ends', async () => {
    const t = await start(hubWith({ afk: [afkSession({ id: 's1' })] }));
    await t.emit({ type: 'afk.updated', session: afkSession({ id: 's1', status: 'limit' }) });
    await t.settle();
    expect(bodies()).toEqual([`Away mode ended because the agents ran out of usage in ${KITCHEN}.`]);
  });
});

describe('what raises nothing', () => {
  it('pushes being sent, settled approvals, and approvals given in advance', async () => {
    const t = await start();
    await t.emit(
      { type: 'approval.updated', approval: approval({ id: '1', status: 'pushing' }) },
      { type: 'approval.updated', approval: approval({ id: '2', status: 'approved' }) },
      { type: 'approval.updated', approval: approval({ id: '3', standing: true, status: 'approved' }) },
      { type: 'approval.updated', approval: approval({ id: '4', coveredBy: '3' }) },
      { type: 'approval.updated', approval: approval({ id: '5', status: 'expired' }) },
    );
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('an approval decided before the notice is shown', async () => {
    const t = await start();
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1', status: 'rejected' }) });
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('a turn that was stopped (by the owner or for a merge) or completed', async () => {
    const t = await start();
    await t.turn('stopped', 'm1');
    await t.turn('stopped', null);
    await t.turn('complete', 'm2');
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('an agent going busy and idle with a failed message, as with an older hub that sends no turn.ended', async () => {
    const hub = hubWith();
    hub.agents[0].busyRoomIds = ['r1'];
    const t = await start(hub);
    hub.messages.push(msg({ author: { kind: 'agent', id: 'a', name: 'Ada' }, status: 'failed' }));
    await t.emit({ type: 'agent.updated', agent: agent({ id: 'a', name: 'Ada' }) });
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('a second time for the same failed turn after a reconnect', async () => {
    const t = await start();
    await t.turn('failed');
    await t.settle();
    t.ws().serverClose(1006);
    await vi.advanceTimersByTimeAsync(20);
    t.ws().open();
    // Held while the lists load, then once more when live.
    t.ws().emit({ type: 'turn.ended', roomId: 'r1', agentId: 'a', messageId: 'm-turn', status: 'failed' });
    await flush(30);
    await t.turn('failed');
    await t.settle();
    expect(bodies()).toHaveLength(1);
  });

  it('things already there at page load, also when the hub sends them again unchanged', async () => {
    const hub = hubWith({ afk: [afkSession({ id: 's1', status: 'finished' })] });
    hub.rooms[1].team = team('finished');
    const api = fakeApi(hub);
    const held = approval({ id: 'old' });
    FakeWebSocket.reset();
    const app = new AppController({ ...api, approvals: async (q) => (q?.status === 'pending' ? [held] : []) }, 'ws://hub/ws', FakeWebSocket as unknown as typeof WebSocket, [10], 0);
    const watcher = new NotificationWatcher(app);
    watchers.push(watcher);
    apps.push(app);
    app.start();
    FakeWebSocket.last().open();
    await flush(30);
    watcher.start();
    FakeWebSocket.last().emit({ type: 'approval.updated', approval: held });
    FakeWebSocket.last().emit({ type: 'room.updated', room: hub.rooms[1] });
    FakeWebSocket.last().emit({ type: 'afk.updated', session: hub.afk![0] });
    await flush(30);
    await vi.advanceTimersByTimeAsync(BURST_MS);
    expect(bodies()).toEqual([]);
  });

  it('what happened while disconnected, and events held during the sync after a reconnect', async () => {
    const hub = hubWith();
    const t = await start(hub);
    t.ws().serverClose(1006);
    // While away: the team finished.
    hub.rooms[1].team = team('finished');
    await vi.advanceTimersByTimeAsync(20);
    t.ws().open();
    // Arrives before the lists do.
    t.ws().emit({ type: 'approval.updated', approval: approval({ id: 'replayed' }) });
    await flush(30);
    await t.emit({ type: 'room.updated', room: hub.rooms[1] }, { type: 'approval.updated', approval: approval({ id: 'replayed' }) });
    await t.settle();
    expect(bodies()).toEqual([]);
    // And it goes on working afterwards.
    await t.emit({ type: 'approval.updated', approval: approval({ id: 'new' }) });
    await t.settle();
    expect(bodies()).toHaveLength(1);
  });

  it('anything while the tab is visible, also after it is hidden again', async () => {
    const t = await start();
    hidden = false;
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    hidden = true;
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('when the owner comes back before the burst is over', async () => {
    const t = await start();
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    hidden = false;
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('when turned off, not allowed, or blocked', async () => {
    const t = await start();
    turnOff();
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    localStorage.setItem(SETTING_KEY, 'on');
    FakeNotification.permission = 'denied';
    await t.emit({ type: 'approval.updated', approval: approval({ id: '2' }) });
    await t.settle();
    expect(bodies()).toEqual([]);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });
});

describe('bursts, several tabs and the end of a session', () => {
  it('puts a burst into one notice', async () => {
    const t = await start();
    await t.emit(
      { type: 'approval.updated', approval: approval({ id: '1' }) },
      { type: 'approval.updated', approval: approval({ id: '2' }) },
      { type: 'room.updated', room: room({ id: 't1', name: 'Painters', team: team('finished') }) },
    );
    await t.settle();
    expect(bodies()).toEqual(['2 approvals are waiting. 1 team ended.']);
  });

  it('shows one notice per event with two tabs, and none if one of them is being looked at', async () => {
    const a = await start();
    const socketA = a.ws();
    const b = await start();
    const socketB = b.ws();
    const both = async (e: HubEvent) => {
      socketA.emit(e);
      socketB.emit(e);
      await flush(30);
    };
    await both({ type: 'approval.updated', approval: approval({ id: '1' }) });
    await a.settle();
    expect(bodies()).toHaveLength(1);

    // A visible tab claims at once, so the hidden one stays quiet.
    hidden = false;
    socketB.emit({ type: 'approval.updated', approval: approval({ id: '2' }) });
    await flush(30);
    hidden = true;
    socketA.emit({ type: 'approval.updated', approval: approval({ id: '2' }) });
    await a.settle();
    expect(bodies()).toHaveLength(1);
  });

  it('a claim written by another tab is honoured', async () => {
    const t = await start();
    localStorage.setItem('tessera.notified', JSON.stringify(['approval:1']));
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    await t.settle();
    expect(bodies()).toEqual([]);
  });

  it('sign-out closes open notices and stops', async () => {
    const t = await start();
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    await t.settle();
    await t.emit({ type: 'approval.updated', approval: approval({ id: '2' }) });
    t.ws().serverClose(4401);
    await t.settle();
    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0].closed).toBe(true);
  });

  it('turning it off closes open notices', async () => {
    const t = await start();
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1' }) });
    await t.settle();
    turnOff();
    expect(FakeNotification.shown[0].closed).toBe(true);
  });
});

describe('contents', () => {
  it('uses only the app’s words and cleaned, shortened names', () => {
    const names = { rooms: [room({ id: 'r1', name: `Bad\u202Eroom ${'x'.repeat(200)}` })], agents: [] };
    const { body } = compose([{ key: 'k', kind: 'turn-failed', roomId: 'r1', agentId: 'gone' }], names);
    expect(body).toContain('[U+202E]');
    expect(body).not.toContain('\u202E');
    expect(body).toContain('…');
    expect(body.length).toBeLessThan(110);
  });

  it('never carries message text, request titles, commands, branches or reports', async () => {
    const t = await start();
    await t.turn('failed');
    await t.emit({ type: 'approval.updated', approval: approval({ id: '1', push: { remote: 'SECRET', branch: 'SECRET', commit: 'SECRET', files: ['SECRET'] } }) });
    await t.settle();
    expect(FakeNotification.shown).toHaveLength(1);
    expect(JSON.stringify(FakeNotification.shown.map((n) => [n.title, n.options]))).not.toMatch(/secret/i);
  });
});

describe('the button', () => {
  it('asks only after a click, then can be turned off', async () => {
    localStorage.clear();
    FakeNotification.permission = 'default';
    render(<NotificationSettings />);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('are off');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Turn on notifications' }));
    });
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('are on');
    expect(localStorage.getItem(SETTING_KEY)).toBe('on');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off notifications' }));
    expect(screen.getByRole('status')).toHaveTextContent('are off');
    expect(localStorage.getItem(SETTING_KEY)).toBe('off');
  });

  it('says when the permission question was closed without an answer', async () => {
    localStorage.clear();
    FakeNotification.permission = 'default';
    FakeNotification.answer = 'default';
    render(<NotificationSettings />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('did not give permission');
  });

  it('says blocked, with how to allow it, and not supported', async () => {
    FakeNotification.permission = 'denied';
    const view = render(<NotificationSettings />);
    expect(screen.getByRole('status')).toHaveTextContent(/blocked by the browser.*address bar/);
    expect(screen.queryByRole('button')).toBeNull();
    view.unmount();
    vi.stubGlobal('Notification', undefined);
    render(<NotificationSettings />);
    expect(screen.getByRole('status')).toHaveTextContent('does not support');
    expect(await turnOn()).toBe('unsupported');
    expect(notificationState()).toBe('unsupported');
  });
});
