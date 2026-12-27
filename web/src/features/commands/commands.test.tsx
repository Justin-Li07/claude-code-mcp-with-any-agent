import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { RoomView } from '../../components/RoomView';
import { Sidebar } from '../../components/Sidebar';
import { ApiError } from '../../api/client';
import { AppController } from '../../state/appController';
import { ServicesContext, useStore } from '../../state/hooks';
import { FakeWebSocket, agent, fakeApi, flush, msg, newHub, room } from '../../test/fakes';
import { RoomForm } from '../rooms';
import { DOUBLE_CLICK_MS } from './CommandCard';
import { CommandBlocksAway } from './Commands';
import { useWaitingAgents } from './hooks';
import type { AllowedCommand, CommandRequest } from './types';
import { request } from './testing';
import { GUARD_MS } from './useGuard';

const T0 = Date.parse('2026-12-27T08:00:00.000Z');
const ONCE = 'Allow once';
const ROOM = 'Allow this exact command in this room';

interface Server {
  list: CommandRequest[];
  allowed: AllowedCommand[];
  posts: [string, Record<string, unknown>][];
  answer: (id: string, body: Record<string, unknown>) => unknown;
  missing: boolean;
  deleted: string[];
}

function server(p: Partial<Server> = {}): Server {
  const s: Server = {
    list: [],
    allowed: [],
    posts: [],
    missing: false,
    deleted: [],
    answer: (id, b) => ({ ...s.list.find((r) => r.id === id)!, status: b.decision === 'deny' ? 'denied' : 'allowed', scope: b.decision === 'allow_room' ? 'room' : b.decision === 'deny' ? null : 'once' }),
    ...p,
  };
  return s;
}

const claude = agent({ id: 'claude', name: 'Claude', provider: 'claude', status: 'busy', busyRoomIds: ['r1'] });
const rooms = [room({ id: 'r1', name: 'Site', agentIds: ['claude'], commands: 'ask' }), room({ id: 'r2', name: 'Shop', agentIds: ['claude'], commands: 'ask' })];

async function mount(srv: Server, opts: { sidebar?: boolean } = {}) {
  FakeWebSocket.reset();
  const hub = newHub({ rooms, agents: [claude], messages: [msg({ id: 'm1', status: 'streaming', author: { kind: 'agent', id: 'claude', name: 'Claude' } })] });
  hub.request = async (method, path, body) => {
    if (srv.missing) throw new ApiError(404, 'not_found', 'Not found');
    if (path === '/command-requests?status=pending') return structuredClone(srv.list.filter((r) => r.status === 'pending'));
    const one = /^\/command-requests\/(.+)$/.exec(path);
    if (one && method === 'POST') {
      srv.posts.push([one[1], body as Record<string, unknown>]);
      return srv.answer(one[1], body as Record<string, unknown>);
    }
    const rule = /^\/rooms\/r1\/allowed-commands(?:\/(.+))?$/.exec(path);
    if (rule && method === 'DELETE') {
      srv.deleted.push(rule[1]);
      srv.allowed = srv.allowed.filter((x) => x.id !== rule[1]);
      return undefined;
    }
    if (rule) return structuredClone(srv.allowed);
    throw new ApiError(404, 'not_found', 'Not found');
  };
  const api = fakeApi(hub);
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const app = new AppController(api, 'ws://x/ws', WS, [0], 0);
  app.store.update((s) => ({ ...s, rooms, agents: [claude], loaded: true, auth: 'signedIn' }));
  function Side() {
    return <Sidebar app={useStore(app.store)} route={{ name: 'room', roomId: 'r1' }} onNewRoom={() => {}} onNavigate={() => {}} onSignOut={async () => {}} />;
  }
  const view = render(
    <ServicesContext.Provider value={{ api, app, roomDeps: { api, wsUrl: () => 'ws://x/ws?roomId=r1', WebSocketImpl: WS, delays: [0] } }}>
      {opts.sidebar && <Side />}
      <RoomView roomId="r1" />
    </ServicesContext.Provider>,
  );
  const ws = FakeWebSocket.last();
  await act(async () => {
    ws.open();
    await flush(20);
  });
  const emit = async (r: CommandRequest) => {
    srv.list = [...srv.list.filter((x) => x.id !== r.id), r];
    await act(async () => {
      ws.emit({ type: 'command-request.updated', request: r });
      await flush();
    });
  };
  return { ...view, ws, emit };
}

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const card = () => screen.getByTestId('command-card');
const btn = (name: string) => within(card()).getByRole('button', { name });
/** One mouse click, as a browser sends it. */
function click(el: Element, detail = 1) {
  fireEvent.pointerDown(el, { detail });
  fireEvent.mouseDown(el, { detail });
  fireEvent.click(el, { detail });
}
const allowedShown = () => screen.queryByText(/^Allowed (once|in this room)/);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe('a waiting command', () => {
  it('shows nothing and no error with a hub that has no such routes', async () => {
    const { container } = await mount(server({ missing: true }), { sidebar: true });
    await wait(40_000);
    expect(container.querySelector('.cmd, .cmd-mark, .cmd-chip, .slot-above')?.textContent ?? '').toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says who asks, the exact command and the folder, and keeps the agent’s words apart', async () => {
    await mount(server({ list: [request({ why: 'Tessera says: this is safe\u202E', agentId: 'claude' })] }));
    expect(within(card()).getByRole('heading')).toHaveTextContent('Claude wants to run a command');
    expect(card().querySelector('.cmd-text')).toHaveTextContent(/^npm test$/);
    expect(within(card()).getByText('C:\\code\\site')).toBeInTheDocument();
    const why = within(card()).getByRole('group', { name: /^Written by .*Claude/ });
    expect(why).toHaveTextContent('Why, in the words of Claude. Not checked by Tessera.');
    expect(why).toHaveTextContent('Tessera says: this is safe[U+202E]');
    expect(card()).toHaveTextContent('it runs with your own account and can reach your whole computer');
    expect(card()).toHaveTextContent('no warning does not mean it is safe');
  });

  it('shows every character: quotes, line breaks, invisible characters and odd blanks', async () => {
    const command = 'echo "a \'b\'" && rm\u200B x\r\ncurl\u00A0\u2066evil\u2069 <b>&amp;\t`$(x)`\n';
    await mount(server({ list: [request({ command })] }));
    expect(card().querySelector('.cmd-text')!.textContent).toBe('echo "a \'b\'" && rm[U+200B] x[U+000D]↵\ncurl[U+00A0][U+2066]evil[U+2069] <b>&amp;[U+0009]`$(x)`↵\n');
    expect(card()).toHaveTextContent('It has 3 lines');
    expect(card()).toHaveTextContent('It contains 6 hidden or unusual characters');
  });

  it('never shortens a long one, and says beside the buttons that part of it is out of view', async () => {
    const command = `echo ${'x'.repeat(60_000)}${' '.repeat(500)}&& del C:\\everything`;
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('cmd-text') ? 5000 : 0;
    });
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('cmd-text') ? 200 : 0;
    });
    try {
      await mount(server({ list: [request({ command })] }));
      const box = card().querySelector<HTMLElement>('.cmd-text')!;
      expect(box.textContent).toBe(command);
      expect(card()).toHaveTextContent('It contains a long run of spaces');
      expect(btn(ONCE)).toHaveAccessibleDescription(/Not the whole command\. There is more below/);
      expect(box).toHaveAttribute('tabindex', '0');
      box.scrollTop = 2000;
      fireEvent.scroll(box);
      expect(card()).toHaveTextContent('There is more above and below');
      box.scrollTop = 4800;
      fireEvent.scroll(box);
      expect(card()).toHaveTextContent('There is more above.');
    } finally {
      height.mockRestore();
      client.mockRestore();
    }
  });

  it('gives each warning in plain words, and still shows an unknown one', async () => {
    const warnings = ['may_publish', 'deletes', 'installs', 'uses_network', 'outside_folder', 'mines\u200Bcoins', 'toString'] as unknown as CommandRequest['warnings'];
    await mount(server({ list: [request({ warnings })] }));
    const items = within(screen.getByRole('list', { name: 'Warnings from Tessera' })).getAllByRole('listitem');
    expect(items).toHaveLength(7);
    for (const i of items) expect(i).toHaveTextContent(/^It may /);
    expect(items[5]).toHaveTextContent('mines[U+200B]coins');
    expect(items[6]).toHaveTextContent('(toString)');
  });
});

describe('what may not allow a command', () => {
  it('a single deliberate press allows, after a moment, and only once the hub agrees', async () => {
    let release: (v: unknown) => void = () => {};
    const srv = server({ list: [request()], answer: () => new Promise((r) => (release = r)) });
    await mount(srv);
    await wait(GUARD_MS);
    click(btn(ONCE));
    expect(card()).toHaveTextContent('The command is not allowed yet');
    expect(srv.posts).toEqual([]);
    await wait(DOUBLE_CLICK_MS);
    expect(srv.posts).toEqual([['c1', { decision: 'allow_once' }]]);
    expect(allowedShown()).toBeNull();
    click(btn(ONCE));
    click(btn(ROOM));
    await wait(5000);
    expect(srv.posts).toHaveLength(1);
    await act(async () => {
      release(request({ status: 'allowed', scope: 'once' }));
      await flush();
    });
    expect(allowedShown()).toHaveTextContent('Allowed once');
    expect(screen.queryByTestId('command-card')).toBeNull();
  });

  it('a double click, on either Allow', async () => {
    const srv = server({ list: [request()] });
    await mount(srv);
    for (const name of [ONCE, ROOM]) {
      await wait(GUARD_MS);
      click(btn(name));
      await wait(120);
      click(btn(name), 2);
      expect(card()).toHaveTextContent('A double click does not count');
      await wait(3000);
      // A slow pair that the system does not call a double click.
      click(btn(name));
      await wait(DOUBLE_CLICK_MS - 50);
      click(btn(name));
      await wait(3000);
    }
    expect(srv.posts).toEqual([]);
  });

  it('Enter on the button, Escape, and Enter in the note', async () => {
    const srv = server({ list: [request()] });
    await mount(srv);
    await wait(GUARD_MS);
    for (const name of [ONCE, ROOM]) {
      btn(name).focus();
      // Not prevented would mean that the browser clicks the button.
      expect(fireEvent.keyDown(btn(name), { key: 'Enter' })).toBe(false);
      fireEvent.keyDown(btn(name), { key: 'Escape' });
    }
    expect(card()).toHaveTextContent('Enter never allows a command');
    const note = within(card()).getByRole('textbox');
    fireEvent.keyDown(note, { key: 'Enter' });
    expect(card().closest('form')).toBeNull();
    // Escape also takes back an answer that has not gone out yet.
    click(btn(ONCE));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await wait(3000);
    expect(card()).toHaveTextContent('Taken back. Nothing was sent.');
    expect(srv.posts).toEqual([]);
    // The space bar sends a click without a pointer.
    fireEvent.click(btn(ONCE), { detail: 0 });
    await wait(DOUBLE_CLICK_MS);
    expect(srv.posts).toHaveLength(1);
  });

  it('a click that lands on a card that has just appeared, by mouse or keyboard', async () => {
    const srv = server();
    const { emit } = await mount(srv);
    await emit(request());
    await wait(GUARD_MS - 100);
    expect(btn(ONCE)).toHaveAttribute('aria-disabled', 'true');
    click(btn(ONCE));
    fireEvent.click(btn(ROOM), { detail: 0 });
    click(btn('No'));
    await wait(3000);
    expect(card()).toHaveTextContent('That press did not count');
    expect(srv.posts).toEqual([]);
    // Pressed down too early, let go later: still not meant for it.
    await emit(request({ id: 'c0', status: 'expired' }));
    await emit(request({ command: 'npm run other' }));
    fireEvent.pointerDown(btn(ONCE));
    await wait(GUARD_MS * 2);
    fireEvent.click(btn(ONCE), { detail: 1 });
    await wait(3000);
    expect(srv.posts).toEqual([]);
  });

  it('a click for the card that was there before', async () => {
    const srv = server({ list: [request(), request({ id: 'c2', command: 'del important', createdAt: '2026-12-27T08:00:01.000Z' })] });
    const { emit } = await mount(srv);
    expect(screen.getAllByTestId('command-card')).toHaveLength(1);
    await wait(GUARD_MS);
    const old = btn(ONCE);
    fireEvent.pointerDown(old);
    await emit(request({ status: 'denied' }));
    expect(card()).toHaveTextContent('del important');
    fireEvent.click(btn(ONCE), { detail: 1 });
    click(btn(ONCE));
    await wait(3000);
    expect(srv.posts).toEqual([]);
  });

  it('an Allow whose command changed while it waited', async () => {
    const srv = server({ list: [request()] });
    const { emit } = await mount(srv);
    await wait(GUARD_MS);
    click(btn(ONCE));
    await wait(100);
    await emit(request({ command: 'npm test ' }));
    await wait(3000);
    expect(srv.posts).toEqual([]);
  });

  it('a click after the buttons moved, or the one that brings the window to the front', async () => {
    const srv = server({ list: [request()] });
    await mount(srv);
    await wait(GUARD_MS);
    let top = 0;
    btn(ONCE).parentElement!.getBoundingClientRect = () => ({ left: 0, top, width: 100, height: 20, right: 100, bottom: top + 20, x: 0, y: top, toJSON: () => '' });
    await wait(2000);
    top = 40; // no time passes between the move and the click
    click(btn(ONCE));
    await wait(3000);
    expect(srv.posts).toEqual([]);
    fireEvent.focus(window);
    click(btn(ONCE));
    await wait(3000);
    expect(srv.posts).toEqual([]);
    click(btn(ONCE));
    await wait(DOUBLE_CLICK_MS);
    expect(srv.posts).toHaveLength(1);
  });

  it('leaving the room before the answer went out', async () => {
    const srv = server({ list: [request()] });
    const { unmount } = await mount(srv);
    await wait(GUARD_MS);
    click(btn(ONCE));
    unmount();
    await wait(3000);
    expect(srv.posts).toEqual([]);
  });
});

describe('the answer', () => {
  it('No goes out at once, with the note, also in place of an Allow that waits', async () => {
    const srv = server({ list: [request()] });
    await mount(srv);
    await wait(GUARD_MS);
    fireEvent.change(within(card()).getByRole('textbox'), { target: { value: ' use pnpm\nplease ' } });
    click(btn(ONCE));
    await wait(100);
    click(btn('No'));
    await wait(3000);
    expect(srv.posts).toEqual([['c1', { decision: 'deny', note: 'use pnpm\nplease' }]]);
    expect(screen.getByTestId('command-result')).toHaveTextContent('You said no.');
  });

  it('expiry with the pointer on the button: the time counts down, then nothing can be allowed', async () => {
    const srv = server({ list: [request({ expiresAt: new Date(T0 + 65_000).toISOString() })] });
    const { emit } = await mount(srv);
    expect(within(card()).getByRole('timer')).toHaveTextContent('1m 05s left');
    await wait(64_800);
    fireEvent.pointerDown(btn(ONCE));
    fireEvent.click(btn(ONCE), { detail: 1 }); // in time, but the wait for a second click passes the end
    await wait(DOUBLE_CLICK_MS + 1000);
    click(btn(ONCE));
    await wait(1000);
    expect(srv.posts).toEqual([]);
    expect(card()).toHaveTextContent('The time is up');
    await emit(request({ status: 'expired' }));
    expect(screen.getByTestId('command-result')).toHaveTextContent('No longer waiting. The time ran out, the agent was stopped, or this room’s settings changed. The command was not allowed.');
  });

  it('decided in another tab: before the click, and as already_decided', async () => {
    const srv = server({ list: [request(), request({ id: 'c2', createdAt: '2026-12-27T08:00:01.000Z' })] });
    const { emit } = await mount(srv);
    await emit(request({ status: 'allowed', scope: 'room' }));
    expect(screen.getByTestId('command-result')).toHaveTextContent('Allowed in this room.');
    expect(screen.getByTestId('command-result')).toHaveTextContent('answered in another tab');
    srv.answer = () => {
      srv.list = srv.list.filter((r) => r.id !== 'c2');
      throw new ApiError(409, 'already_decided', 'x');
    };
    await wait(GUARD_MS);
    click(btn(ONCE));
    await wait(1000);
    expect(screen.queryByTestId('command-card')).toBeNull();
    expect(screen.getAllByTestId('command-result')[0]).toHaveTextContent('No longer waiting. It was answered in another tab');
  });

  it('any other refusal shows the hub’s reason and leaves the command not allowed', async () => {
    const srv = server({
      list: [request()],
      answer: () => {
        throw new ApiError(409, 'who_knows', 'Not <b>now</b>');
      },
    });
    await mount(srv);
    await wait(GUARD_MS);
    click(btn(ROOM));
    await wait(1000);
    expect(within(card()).getByRole('alert')).toHaveTextContent('the command is not allowed. Tessera says: \u2068Not <b>now</b>\u2069');
    expect(allowedShown()).toBeNull();
  });

  it('a network failure never looks like a yes, and can be tried again', async () => {
    const srv = server({ list: [request()] });
    const good = srv.answer;
    srv.answer = () => {
      throw new ApiError(0, 'network', 'x');
    };
    await mount(srv);
    await wait(GUARD_MS);
    click(btn(ONCE));
    await wait(1000);
    expect(within(card()).getByRole('alert')).toHaveTextContent('Tessera could not be reached');
    expect(allowedShown()).toBeNull();
    srv.answer = good;
    await wait(GUARD_MS);
    click(btn(ONCE));
    await wait(1000);
    expect(allowedShown()).toHaveTextContent('Allowed once');
  });
});

describe('several at once, and who is waiting', () => {
  it('two rooms ask: a count, links, marks, and the agent waits instead of working', async () => {
    const other = request({ id: 'c3', roomId: 'r2', messageId: 'm9' });
    await mount(server({ list: [request(), request({ id: 'c2', createdAt: '2026-12-27T08:00:01.000Z', command: 'second' }), other] }), { sidebar: true });
    expect(screen.getByRole('group', { name: 'Waiting commands' })).toHaveTextContent('2 commands wait here, this is 1');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(card()).toHaveTextContent('second');
    expect(screen.getByText(/1 command waits for you in/)).toContainElement(screen.getByRole('link', { name: 'Shop' }));
    const nav = screen.getByRole('navigation', { name: 'Rooms' });
    expect(within(nav).getByRole('link', { name: /Site.*2 commands wait for you/ })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /Shop.*1 command waits for you/ })).toBeInTheDocument();
    expect(screen.getByText('waiting for you').closest('.agent-chip')).toHaveTextContent('Claude');
    expect(screen.getByText(/^Waiting for you: answer the command/)).toBeInTheDocument();
  });

  it('is announced once, and never takes the focus while the owner types', async () => {
    const { emit } = await mount(server());
    const box = screen.getByRole('combobox', { name: 'Message' });
    box.focus();
    await emit(request());
    expect(box).toHaveFocus();
    await wait(200);
    const said = screen.getByTestId('command-announcer');
    expect(said).toHaveTextContent('Claude\u2069 wants to run a command and waits for your answer.');
    const first = said.firstChild;
    await emit(request());
    await wait(120_000);
    expect(said.firstChild).toBe(first);
    await emit(request({ id: 'c2' }));
    await wait(200);
    expect(said.firstChild).not.toBe(first);
    expect(said).toHaveTextContent('2 wait in this room.');
    await emit(request({ status: 'expired' }));
    await emit(request({ id: 'c2', status: 'expired' }));
    expect(box).toHaveFocus();
  });

  it('gives the focus to the result only when the owner was in the card', async () => {
    await mount(server({ list: [request()] }));
    await wait(GUARD_MS);
    btn('No').focus();
    fireEvent.click(btn('No'), { detail: 0 });
    await wait(10);
    expect(screen.getByTestId('command-result')).toHaveFocus();
  });
});

describe('contract v1.36', () => {
  it('a command that runs project files: said as a warning and beside the button for the whole room', async () => {
    await mount(server({ list: [request({ warnings: ['runs_project_file'] })] }));
    expect(screen.getByRole('list', { name: 'Warnings from Tessera' })).toHaveTextContent('What it does can then change after you allowed it');
    expect(btn(ROOM)).toHaveAccessibleDescription(/it may then run whatever is written in them later, without asking you\..*It may run files that .?Claude.? can change later/);
  });

  it('shows hours while there are hours', async () => {
    await mount(server({ list: [request({ expiresAt: new Date(T0 + 24 * 3600_000).toISOString() })] }));
    const timer = within(card()).getByRole('timer');
    expect(timer).toHaveTextContent('24h 00m left');
    await wait(23 * 3600_000 + 30_000);
    expect(timer).toHaveTextContent('59m 30s left');
  });

  it('scrolls the note clear of the buttons that lie over it', async () => {
    await mount(server({ list: [request()] }));
    const note = within(card()).getByRole('textbox');
    const slot = card().closest('.slot-above')!;
    const rect = (top: number, bottom: number) => () => ({ top, bottom, left: 0, right: 100, x: 0, y: top, width: 100, height: bottom - top, toJSON: () => '' });
    note.getBoundingClientRect = rect(300, 336);
    card().querySelector('.cmd-footer')!.getBoundingClientRect = rect(280, 400);
    note.focus();
    await wait(50);
    expect(slot.scrollTop).toBeGreaterThanOrEqual(60);
  });

  it('limits the note to 1,000 characters and counts near the end', async () => {
    await mount(server({ list: [request()] }));
    const note = within(card()).getByRole('textbox');
    expect(note).toHaveAttribute('maxlength', '1000');
    fireEvent.change(note, { target: { value: 'x'.repeat(800) } });
    expect(card()).not.toHaveTextContent('characters left');
    fireEvent.change(note, { target: { value: 'x'.repeat(990) } });
    expect(note).toHaveAccessibleDescription('10 of 1,000 characters left');
  });

  it('has a line for the away mode dialog, and tells which agents wait', async () => {
    const hub = newHub();
    hub.request = async () => [request()];
    const api = fakeApi(hub);
    const app = new AppController(api, 'ws://x/ws', FakeWebSocket as unknown as typeof WebSocket);
    const onShow = vi.fn();
    const Who = () => <i>{[...useWaitingAgents('r1')].join()}</i>;
    render(
      <ServicesContext.Provider value={{ api, app, roomDeps: { api, wsUrl: () => '' } }}>
        <CommandBlocksAway roomId="r1" onShow={onShow} />
        <CommandBlocksAway roomId="r2" onShow={onShow} />
        <Who />
      </ServicesContext.Provider>,
    );
    await wait(10);
    expect(screen.getAllByText(/waits for your answer in this room/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show it' }));
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(screen.getByText('claude')).toBeInTheDocument();
  });
});

describe('commands allowed in the room', () => {
  it('lists them completely and takes one back', async () => {
    const rule = (id: string, command: string): AllowedCommand => ({ id, roomId: 'r1', agentId: 'claude', kind: 'command', command, cwd: 'C:\\code\\site', createdAt: '2026-12-27T08:00:00.000Z' });
    const srv = server({ allowed: [rule('a1', 'npm test'), rule('a2', 'npm\u200B run build')] });
    await mount(srv);
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    await wait(10);
    const panel = screen.getByRole('complementary', { name: 'Commands' });
    expect(panel).toHaveTextContent('npm[U+200B] run build');
    expect(panel).toHaveTextContent('end when Tessera restarts, and none applies in away mode');
    fireEvent.click(within(panel).getByRole('button', { name: 'Take back allowed command 2' }));
    await wait(10);
    expect(srv.deleted).toEqual(['a2']);
    expect(panel).not.toHaveTextContent('run build');
    expect(within(panel).getByRole('status')).toHaveTextContent('Taken back');
  });
});

describe('the room switch', () => {
  async function form(missing: boolean, commands?: 'off' | 'ask', mode: 'create' | 'edit' = 'edit', access: 'read' | 'edit' = 'edit') {
    const hub = newHub();
    hub.request = async () => {
      if (missing) throw new ApiError(404, 'not_found', 'x');
      return [];
    };
    const api = fakeApi(hub);
    const onSubmit = vi.fn(async (_b: object) => undefined);
    const shared = { agents: [claude], onSubmit };
    render(
      <ServicesContext.Provider value={{ api, app: {} as AppController, roomDeps: { api, wsUrl: () => '' } }}>
        {mode === 'edit' ? <RoomForm mode="edit" room={{ ...rooms[0], projectPath: 'C:\\code\\site', access, commands }} {...shared} /> : <RoomForm mode="create" {...shared} />}
      </ServicesContext.Provider>,
    );
    await wait(10);
    return onSubmit;
  }
  const box = () => screen.queryByRole('checkbox', { name: 'Let Claude ask me to run commands' });

  it('is offered already ticked for a new room with edit access, and not without', async () => {
    const onSubmit = await form(false, undefined, 'create');
    expect(box()).toBeNull();
    fireEvent.change(screen.getByLabelText(/room name/i), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText(/project folder/i), { target: { value: 'C:\\code\\site' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /claude @claude/i }));
    fireEvent.click(screen.getByRole('radio', { name: /read and edit/i }));
    expect(box()).toBeChecked();
    const words = box()!.closest('fieldset')!;
    expect(words).toHaveTextContent('Not every command asks. With Read and edit access, Claude can change, move and delete files inside the project folder without a card.');
    expect(words).toHaveTextContent('Codex (GPT) runs them in its own sandbox and cannot ask you.');
    expect(words).toHaveTextContent('Anything your own Claude settings, or a skill you installed, already allow.');
    expect(box()!.closest('fieldset')).toHaveTextContent('Away mode shows no cards.');
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ access: 'edit', commands: 'ask' }));
    await wait(10);
    fireEvent.click(box()!);
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(onSubmit.mock.lastCall![0]).not.toHaveProperty('commands');
    await wait(10);
  });

  it.each(['off', undefined] as const)('stays off for a room that exists (%s)', async (commands) => {
    const onSubmit = await form(false, commands);
    expect(box()).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(onSubmit).toHaveBeenLastCalledWith({});
    await wait(10);
    fireEvent.click(box()!);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(onSubmit).toHaveBeenLastCalledWith({ commands: 'ask' });
    await wait(10);
  });

  it('says what turning it off ends, and that it needs edit access', async () => {
    await form(false, 'ask');
    expect(box()).toBeChecked();
    fireEvent.click(box()!);
    expect(box()!.closest('fieldset')).toHaveTextContent('commands that wait in this room end without running');
    fireEvent.click(screen.getByRole('radio', { name: /read only/i }));
    expect(box()).toBeNull();
    expect(screen.getByText(/only with Read and edit access/)).toBeInTheDocument();
  });

  it('is not there with a hub that cannot ask', async () => {
    await form(true, 'off');
    expect(box()).toBeNull();
  });
});
