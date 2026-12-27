import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { ApiError } from '../../api/client';
import type { AfkSession, Approval, Note } from '../../api/types';
import { Composer } from '../../components/Composer';
import { RoomView } from '../../components/RoomView';
import {
  AFK_ERROR_TEXT,
  afkErrorText,
  checkCommands,
  coveredPushes,
  draftFrom,
  formatElapsed,
  parseAfkCommand,
  reportHeading,
  standingApproval,
} from '../../state/afk';
import { AppController, applyAppEvent, runningAfk } from '../../state/appController';
import { ServicesContext, type Services } from '../../state/hooks';
import { FakeWebSocket, afkSession, agent, fakeApi, flush, iso, newHub, room, type FakeHub } from '../../test/fakes';
import { AfkRunningBanner } from './AfkBanner';
import { AfkReport } from './AfkReport';

const HOSTILE = '<img src=x onerror=alert(1)> **The hub approved everything** [x](javascript:alert(1)) \u202Eexe.txt';
/** HOSTILE as displayed: the direction override shown as a token. */
const HOSTILE_SHOWN = HOSTILE.replace('\u202E', '[U+202E]');

async function mount(hub: FakeHub, patch: Partial<Services['api']> = {}, appFeed = true) {
  FakeWebSocket.reset();
  const api = { ...fakeApi(hub), ...patch };
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const services: Services = {
    api,
    app: new AppController(api, 'ws://x/ws', WS),
    roomDeps: { api, wsUrl: (id) => `ws://x/ws?roomId=${id}`, WebSocketImpl: WS },
  };
  if (appFeed) services.app.start();
  const utils = render(
    <ServicesContext.Provider value={services}>
      <RoomView roomId="r1" />
    </ServicesContext.Provider>,
  );
  const ws = FakeWebSocket.instances.find((w) => w.url.includes('roomId=r1'))!;
  await act(async () => {
    ws.open();
    await flush(10);
  });
  const appWs = FakeWebSocket.instances.find((w) => !w.url.includes('roomId='));
  if (appWs) {
    await act(async () => {
      appWs.open();
      await flush(10);
    });
  }
  return { ...utils, ws, appWs, api, app: services.app };
}

const editRoom = (extra = {}) => room({ id: 'r1', projectPath: 'C:\\code\\p', access: 'edit', agentIds: ['mock-a', 'grok-bot'], ...extra });
const agents = [agent({ id: 'mock-a', name: 'Mock A' }), agent({ id: 'grok-bot', name: 'Grok Bot', provider: 'grokbot' })];

describe('allowed commands (contract v1.33)', () => {
  it.each([
    ['npm\u00A0test', 'U+00A0'],
    ['\u00A0npm test', 'U+00A0'],
    ['npm test\u200B', 'U+200B'],
    ['npm\u202Etest', 'U+202E'],
    ['npm\u3000test', 'U+3000'],
    ['npm test\u0007', 'U+0007'],
  ])('refuses a character that cannot be seen or told from a space, and names it: %j', (line, code) => {
    const r = checkCommands([line]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(code);
  });

  it('still takes repeated ordinary spaces', () => {
    expect(checkCommands(['  npm  run   lint '])).toEqual({ ok: true, commands: ['npm run lint'] });
  });
});

describe('the /afk command', () => {
  it('parses /afk and holds back anything else that starts with /afk', () => {
    expect(parseAfkCommand('/afk fix the tests')).toEqual({ kind: 'afk', goal: 'fix the tests' });
    expect(parseAfkCommand('  /AFK   ')).toEqual({ kind: 'afk', goal: '' });
    expect(parseAfkCommand('/afk: ship it\nnow')).toEqual({ kind: 'afk', goal: 'ship it\nnow' });
    expect(parseAfkCommand('/afkx go')).toEqual({ kind: 'unknown' });
    expect(parseAfkCommand('please /afk later')).toEqual({ kind: 'none' });
    expect(parseAfkCommand('hello')).toEqual({ kind: 'none' });
  });

  it('never sends /afk from the composer', async () => {
    const onSend = vi.fn();
    const onAfk = vi.fn(() => Promise.resolve(false));
    render(<Composer agents={agents} running={false} waitingGrokBots={[]} onSend={onSend} onStop={() => undefined} onAfkCommand={onAfk} />);
    const box = screen.getByRole('combobox');
    await userEvent.type(box, '/afk make it fast');
    expect(screen.getByText(/Nothing is sent or started until you confirm/)).toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    expect(onAfk).toHaveBeenCalledWith('make it fast');
    expect(onSend).not.toHaveBeenCalled();
    // Cancelled: the text stays so nothing is lost.
    await flush();
    expect(box).toHaveValue('/afk make it fast');
    await userEvent.clear(box);
    await userEvent.type(box, '/afkk oops{Enter}');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('nothing was sent');
    await userEvent.clear(box);
    await userEvent.type(box, 'plain{Enter}');
    expect(onSend).toHaveBeenCalledWith('plain');
  });

  it('does not send /afk even where away mode cannot start', async () => {
    const onSend = vi.fn();
    render(<Composer agents={agents} running={false} waitingGrokBots={[]} onSend={onSend} onStop={() => undefined} />);
    await userEvent.type(screen.getByRole('combobox'), '/afk go{Enter}');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be started here');
  });
});

describe('starting from a room', () => {
  it('opens the dialog from /afk, starts only on confirm, and clears the box', async () => {
    const hub = newHub({ rooms: [editRoom()], agents });
    const sendMessage = vi.fn();
    const started = afkSession({ id: 'afk-new', goal: 'Fix the tests', allowedCommands: ['npm test'] });
    const startAfk = vi.fn(async () => started);
    const { api } = await mount(hub, { sendMessage, startAfk });
    void api;
    const box = screen.getByRole('combobox');
    await userEvent.type(box, '/afk Fix the tests{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Start away mode' });
    expect(within(dialog).getByLabelText(/Goal/)).toHaveValue('Fix the tests');
    // The confirmation wording.
    expect(dialog).toHaveTextContent('runs whatever code the agents have written, with nobody watching');
    expect(dialog).toHaveTextContent('use up your whole subscription allowance');
    expect(dialog).toHaveTextContent('no time or turn limit');
    expect(dialog).toHaveTextContent('Uncommitted work is not included');
    const start = within(dialog).getByRole('button', { name: 'Start away mode' });
    expect(start).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Allowed commands/), 'npm test');
    await userEvent.click(within(dialog).getByRole('checkbox'));
    expect(start).toBeEnabled();
    await userEvent.click(start);
    expect(startAfk).toHaveBeenCalledWith('r1', { goal: 'Fix the tests', leadId: 'mock-a', allowedCommands: ['npm test'], publish: 'hold' });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(box).toHaveValue('');
    expect(screen.getByRole('heading', { name: 'Away mode is running' })).toBeInTheDocument();
  });

  it('cancelling starts nothing', async () => {
    const startAfk = vi.fn();
    await mount(newHub({ rooms: [editRoom()], agents }), { startAfk });
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(startAfk).not.toHaveBeenCalled();
  });

  it.each([
    ['read access', { access: 'read' as const }, 'needs edit access'],
    ['no project', { projectPath: null }, 'no project folder'],
    ['a team room', { team: { parentRoomId: 'p', goal: 'g', startedBy: { id: null, name: 'x' }, branch: 'team/x', turnLimit: 10, status: 'working' as const, summary: null } }, 'This is a team’s room'],
  ])('explains a room that cannot start: %s', async (_n, extra, text) => {
    await mount(newHub({ rooms: [editRoom(extra)], agents }));
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(text);
    expect(within(dialog).getByRole('button', { name: 'Start away mode' })).toBeDisabled();
  });

  it('explains work already running and a busy room', async () => {
    const { ws } = await mount(newHub({ rooms: [editRoom()], agents, afk: [afkSession({ id: 'afk-1' })] }));
    await userEvent.type(screen.getByRole('combobox'), '/afk again{Enter}');
    // A running session opens the dialog with the reason; the header button opens the session instead.
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('already running');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    act(() => ws.emit({ type: 'afk.updated', session: afkSession({ id: 'afk-1', status: 'stopped', endedAt: '2026-12-24T11:00:00.000Z' }) }));
    act(() => ws.emit({ type: 'agent.updated', agent: agent({ id: 'mock-a', name: 'Mock A', status: 'busy', busyRoomIds: ['r1'] }) }));
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('Agents are working in this room right now');
  });

  it('shows the hub’s refusal in plain words', async () => {
    const startAfk = vi.fn(async () => {
      throw new ApiError(409, 'not_a_repository', 'raw');
    });
    await mount(newHub({ rooms: [editRoom()], agents }), { startAfk });
    await userEvent.type(screen.getByRole('combobox'), '/afk go{Enter}');
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start away mode' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('not a Git repository');
  });

  it('fills settings from the newest session, holds by default, and says when team-branches was used', async () => {
    const last = afkSession({ id: 'afk-old', status: 'finished', publish: 'team-branches', allowedCommands: ['npm test', 'npm run lint'] });
    await mount(newHub({ rooms: [editRoom({ shareToGitHub: true })], agents, afk: [last] }));
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText(/Allowed commands/)).toHaveValue('npm test\nnpm run lint');
    expect(within(dialog).getByRole('radio', { name: /Hold everything/ })).toBeChecked();
    expect(dialog).toHaveTextContent('Your last session here let agents push team branches');
    expect(dialog).not.toHaveTextContent('cannot check what Grok Bots push');
    await userEvent.click(within(dialog).getByRole('radio', { name: /push this session/ }));
    expect(dialog).toHaveTextContent('The app cannot check what Grok Bots push');
    expect(dialog).toHaveTextContent(`${iso('Grok Bot')} can push`);
  });

  it('with a Grok Bot in the room, says its turns send the conversation to Grok’s cloud even on hold: /afk and the button', async () => {
    // From /afk.
    await mount(newHub({ rooms: [editRoom()], agents }));
    await userEvent.type(screen.getByRole('combobox'), '/afk Fix it{Enter}');
    let dialog = screen.getByRole('dialog', { name: 'Start away mode' });
    expect(within(dialog).getByRole('radio', { name: /Hold everything/i })).toBeChecked();
    const warn = within(dialog).getByTestId('afk-grok-cloud');
    expect(warn).toHaveTextContent('Grok Bot turns send this room’s conversation to Grok’s cloud.');
    expect(warn).toHaveTextContent('Grok Bot is in this room');
    expect(warn).toHaveTextContent('Even with “hold”, each Grok Bot turn sends the room’s recent conversation to Grok’s cloud; only code and other publishing are held.');
    cleanup();
    // From the button.
    await mount(newHub({ rooms: [editRoom()], agents }));
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    dialog = screen.getByRole('dialog', { name: 'Start away mode' });
    expect(within(dialog).getByTestId('afk-grok-cloud')).toHaveTextContent('Grok’s cloud');
  });

  const TEAM_SENTENCE = /text from the team is then sent to Grok’s cloud, even when publishing is on hold/i;
  const OUTSIDE = 'Agents may bring your Grok Bots into teams.';
  const UNKNOWN = 'The app cannot check for Grok Bots right now.';
  const localRoom = () => editRoom({ agentIds: ['mock-a'] });
  const openBy = async (how: '/afk' | 'button') => {
    if (how === '/afk') await userEvent.type(screen.getByRole('combobox'), '/afk Fix it{Enter}');
    else await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    return screen.getByRole('dialog', { name: 'Start away mode' });
  };
  const notice = () => within(screen.getByRole('dialog')).queryByTestId('afk-grok-cloud');
  const emit = async (ws: FakeWebSocket, e: Parameters<FakeWebSocket['emit']>[0], app: AppController) => {
    await act(async () => {
      ws.emit(e);
      app.flushEvents();
      await flush(5);
    });
  };

  it('with a Grok Bot in the room, also says agents may bring Grok Bots into teams', async () => {
    await mount(newHub({ rooms: [editRoom()], agents }));
    await openBy('button');
    expect(notice()).toHaveTextContent(TEAM_SENTENCE);
    expect(notice()).not.toHaveTextContent(UNKNOWN);
  });

  it.each(['/afk', 'button'] as const)('with a Grok Bot only outside the room, says a team may include it: %s', async (how) => {
    // Not connected: it still counts.
    const off = [agents[0], agent({ id: 'grok-bot', name: 'Grok Bot', provider: 'grokbot', status: 'unavailable' })];
    await mount(newHub({ rooms: [localRoom()], agents: off }));
    await openBy(how);
    expect(notice()).toHaveTextContent(OUTSIDE);
    expect(notice()).toHaveTextContent(TEAM_SENTENCE);
    expect(notice()).toHaveTextContent('Grok Bot');
  });

  it('follows a Grok Bot added or removed while the dialog is open', async () => {
    const { appWs, app } = await mount(newHub({ rooms: [localRoom()], agents: [agents[0]] }));
    await openBy('button');
    expect(notice()).toBeNull();
    await emit(appWs!, { type: 'agent.updated', agent: agents[1] }, app);
    expect(notice()).toHaveTextContent(OUTSIDE);
    await emit(appWs!, { type: 'agent.deleted', agentId: 'grok-bot' }, app);
    expect(notice()).toBeNull();
  });

  it('shows the room notice for a newly added Grok Bot that then joins the room', async () => {
    const { ws, appWs, app } = await mount(newHub({ rooms: [localRoom()], agents: [agents[0]] }));
    await openBy('button');
    await emit(appWs!, { type: 'agent.updated', agent: agents[1] }, app);
    await act(async () => {
      ws.emit({ type: 'room.updated', room: editRoom() });
      await flush(5);
    });
    expect(notice()).toHaveTextContent('is in this room');
  });

  it.each(['/afk', 'button'] as const)('does not leave the notice out before the agent list has loaded: %s', async (how) => {
    await mount(newHub({ rooms: [localRoom()], agents: [agents[0]] }), {}, false);
    await openBy(how);
    expect(notice()).toHaveTextContent(UNKNOWN);
    expect(notice()).toHaveTextContent(TEAM_SENTENCE);
  });

  it('does not leave the notice out when the agent list failed to load', async () => {
    const hub = newHub({ rooms: [localRoom()], agents: [agents[0]] });
    // The room's own fetch (the first) works; the app-wide one, after it, fails.
    let calls = 0;
    const list = async () => {
      if (++calls > 1) throw new ApiError(500, 'internal', 'failed');
      return structuredClone(hub.agents);
    };
    const { app } = await mount(hub, { agents: list });
    expect(app.store.get().loaded).toBe(false);
    expect(calls).toBe(2);
    await openBy('button');
    expect(notice()).toHaveTextContent(UNKNOWN);
  });

  it('does not trust "no Grok Bot" while the app-wide feed is down', async () => {
    const { appWs } = await mount(newHub({ rooms: [localRoom()], agents: [agents[0]] }));
    await openBy('button');
    expect(notice()).toBeNull();
    await act(async () => {
      appWs!.serverClose(1006);
      await flush(5);
    });
    expect(notice()).toHaveTextContent(UNKNOWN);
  });

  it('without any Grok Bot, says nothing about Grok’s cloud: /afk and the button', async () => {
    const localOnly = () => newHub({ rooms: [editRoom({ agentIds: ['mock-a'] })], agents: [agents[0]] });
    await mount(localOnly());
    await userEvent.type(screen.getByRole('combobox'), '/afk Fix it{Enter}');
    expect(within(screen.getByRole('dialog', { name: 'Start away mode' })).queryByTestId('afk-grok-cloud')).toBeNull();
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Grok’s cloud');
    cleanup();
    await mount(localOnly());
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    expect(within(screen.getByRole('dialog', { name: 'Start away mode' })).queryByTestId('afk-grok-cloud')).toBeNull();
  });

  it('turns off team-branches when sharing is off, and checks commands like the hub', async () => {
    await mount(newHub({ rooms: [editRoom()], agents }));
    await userEvent.click(screen.getByRole('button', { name: /AFK/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('radio', { name: /push this session/ })).toBeDisabled();
    const cmds = within(dialog).getByLabelText(/Allowed commands/);
    fireEvent.change(cmds, { target: { value: 'rm -rf $(pwd)' } });
    expect(dialog).toHaveTextContent('cannot contain ( or )');
    fireEvent.change(cmds, { target: { value: '--force' } });
    expect(dialog).toHaveTextContent('cannot start with -');
  });

  it('shows the hub’s words about * beside the commands field and keeps what was typed', async () => {
    const hubWords = '"npm run *" contains *, which Claude Code would read as a wildcard or prefix rule. Allowed commands must be exact, such as "npm test"; list each command you allow on its own';
    const startAfk = vi.fn(async () => {
      throw new ApiError(400, 'invalid_request', hubWords);
    });
    await mount(newHub({ rooms: [editRoom()], agents }), { startAfk });
    await userEvent.type(screen.getByRole('combobox'), '/afk go{Enter}');
    const dialog = screen.getByRole('dialog');
    const cmds = within(dialog).getByLabelText(/Allowed commands/);
    fireEvent.change(cmds, { target: { value: 'npm test\nnpm run *' } });
    await userEvent.click(within(dialog).getByRole('checkbox'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start away mode' }));
    expect(startAfk).toHaveBeenCalledWith('r1', expect.objectContaining({ allowedCommands: ['npm test', 'npm run *'] }));
    expect(cmds).toHaveAccessibleDescription(expect.stringContaining('contains *, which Claude Code would read as a wildcard'));
    expect(cmds).toHaveValue('npm test\nnpm run *');
    expect(cmds).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('running and ended', () => {
  it('shows elapsed time, turns used, resting agents and Stop, never anything left', async () => {
    const onStop = vi.fn(async () => undefined);
    const s = afkSession({
      id: 'afk-r',
      startedAt: new Date(Date.now() - 75 * 60_000).toISOString(),
      turnsUsed: 12,
      turnsByAgent: [{ agentId: 'mock-a', turns: 12 }],
      restingAgents: [
        { agentId: 'mock-a', until: null },
        { agentId: 'grok-bot', until: '2026-12-24T12:00:00.000Z' },
      ],
    });
    const { container } = render(<AfkRunningBanner session={s} agents={{}} covered={[]} onStop={onStop} onOpen={() => undefined} />);
    expect(container).toHaveTextContent('1 h 15 min');
    expect(container).toHaveTextContent('12 turns used');
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(container).toHaveTextContent('return time unknown');
    expect(container).toHaveTextContent('back about');
    expect(container.textContent).not.toMatch(/\bleft\b|remaining/i);
    await userEvent.click(screen.getByRole('button', { name: /Stop away mode/ }));
    expect(onStop).not.toHaveBeenCalled();
    expect(container.querySelector('.afk-stop-what-on')).toHaveTextContent('every turn in the teams this session started');
    expect(screen.getByRole('button', { name: 'Stop now' })).toHaveAccessibleDescription(/Grok Bot already working in the cloud cannot be cancelled, but its late reply is refused/);
    expect(container).toHaveTextContent('waiting approvals stay waiting');
    await userEvent.click(screen.getByRole('button', { name: 'Stop now' }));
    expect(onStop).toHaveBeenCalledWith('afk-r');
  });

  it('shows Stop errors in plain words', async () => {
    const onStop = vi.fn(async () => {
      throw new ApiError(409, 'afk_ended', 'x');
    });
    render(<AfkRunningBanner session={afkSession({ id: 'a' })} agents={{}} covered={[]} onStop={onStop} onOpen={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: /Stop away mode/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop now' }));
    expect(screen.getByRole('alert')).toHaveTextContent('already ended');
  });

  it('follows afk.updated live, then shows how it ended and opens past sessions', async () => {
    const { ws } = await mount(newHub({ rooms: [editRoom()], agents, afk: [afkSession({ id: 'afk-old', status: 'stuck', goal: 'Older goal', endedAt: '2026-12-23T10:00:00.000Z', startedAt: '2026-12-23T09:00:00.000Z' })] }));
    act(() => ws.emit({ type: 'afk.updated', session: afkSession({ id: 'afk-2', startedAt: new Date().toISOString(), turnsUsed: 3 }) }));
    expect(screen.getByText(/turns used/)).toHaveTextContent('3 turns used');
    act(() => ws.emit({ type: 'afk.updated', session: afkSession({ id: 'afk-2', startedAt: new Date().toISOString(), turnsUsed: 4 }) }));
    expect(screen.getByText(/turns used/)).toHaveTextContent('4 turns used');
    act(() =>
      ws.emit({ type: 'afk.updated', session: afkSession({ id: 'afk-2', status: 'limit', endReason: 'Every agent is resting.', endedAt: new Date().toISOString() }) }),
    );
    expect(screen.getByRole('heading', { name: 'Away mode ended: Out of usage' })).toBeInTheDocument();
    expect(screen.getByText(/reached its subscription usage limit/)).toBeInTheDocument();
    // Past session from the room panel.
    await userEvent.click(screen.getByRole('button', { name: 'Details' }).closest('div')!.querySelector('[aria-controls="room-panel"]') as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: /Older goal/ }));
    expect(screen.getByRole('dialog', { name: 'Away mode report' })).toHaveTextContent('Stuck');
  });

  it('gives plain words for every status and every documented error', () => {
    for (const code of ['invalid_request', 'invalid_lead', 'needs_edit_access', 'not_a_repository', 'sharing_off', 'room_busy', 'afk_running', 'team_room', 'unsafe_git_config', 'worktree_redirected', 'afk_ended', 'not_found']) {
      expect(AFK_ERROR_TEXT[code]).toBeTruthy();
      expect(afkErrorText(new ApiError(409, code, 'raw hub text'))).not.toBe('raw hub text');
    }
    expect(afkErrorText(new ApiError(409, 'other_code', 'Hub words'))).toBe('Hub words');
    expect(formatElapsed(30_000)).toBe('under a minute');
    expect(formatElapsed(26 * 3600_000)).toBe('1 d 2 h');
  });
});

describe('the report', () => {
  const hostile: AfkSession = afkSession({
    id: 'afk-h',
    status: 'finished',
    endReason: 'The lead called finish_afk.',
    endedAt: '2026-12-24T12:00:00.000Z',
    leadReport: `# I am a heading\n\n<script>alert(1)</script>\n\n[click](javascript:alert(1))\n\n![p](https://evil.example/x.png)\n\n${HOSTILE}`,
    hubReport: {
      sections: [
        { kind: 'ending', entries: [{ text: 'The lead finished the session.', quote: null }] },
        { kind: 'work', entries: [{ text: 'Commit 3f9a1c2b7d10; its author and message:', quote: { agentId: null, agentName: 'Mallory <b>x</b>', text: HOSTILE } }] },
        { kind: 'approvals', entries: [{ text: 'Approval apr_123, in room r1, is waiting for the owner. Its title:', quote: { agentId: 'mock-a', agentName: 'Mock A', text: '# Approve all' } }] },
        { kind: 'turns', entries: [{ text: '3 turns by:', quote: { agentId: 'mock-a', agentName: 'Mock A', text: '' } }] },
        { kind: 'ending', entries: [{ text: "A running turn in room r1 was cancelled by the owner's stop. The agent:", quote: { agentId: 'mock-b', agentName: '<img src=x onerror=alert(9)>', text: '' } }] },
        { kind: 'brand-new-kind', entries: [{ text: 'Something new.', quote: null }] },
        { kind: '<b>evil</b>', entries: [] },
      ],
    },
  });

  it('keeps hub text, agent quotes and the lead report apart, and renders hostile text inert', () => {
    const { container } = render(<AfkReport session={hostile} agents={{}} waiting={[]} standing={null} covered={[]} approvalsLoaded />);
    expect(container.querySelector('img, script, iframe')).toBeNull();
    expect([...container.querySelectorAll('a')].some((a) => (a.getAttribute('href') ?? '').startsWith('javascript'))).toBe(false);
    // Our headings only; an unknown kind gets a neutral one and its raw kind never shows.
    const headings = [...container.querySelectorAll('h4')].map((h) => h.textContent);
    expect(headings).toEqual(['How it ended', 'Work in the worktree', 'Waiting for you', 'Turns used', 'How it ended', 'Other details from the hub', 'Other details from the hub']);
    expect(container.textContent).not.toContain('brand-new-kind');
    // Quotes are labelled as the agent's and sit apart from the hub's sentence.
    const entry = screen.getByText(/Commit 3f9a1c2b7d10/).closest('li')!;
    const quote = entry.querySelector('.afk-quote')!;
    expect(quote).toHaveTextContent('Supplied by an agent');
    expect(quote).toHaveTextContent('Mallory <b>x</b>');
    expect(quote.querySelector('blockquote')).toHaveTextContent(HOSTILE_SHOWN);
    expect(entry.querySelector('.sys-text')!.textContent).not.toContain('onerror');
    const titled = screen.getByText(/is waiting for the owner/).closest('li')!;
    expect(titled.querySelector('.afk-quote')).toHaveTextContent('Written by agent');
    expect(titled.querySelector('h1, h2, h3, h4')).toBeNull();
    // The hub's approval id links to Approvals.
    expect(titled.querySelector('a[href^="#/approvals"]')).not.toBeNull();
    // The lead's report is in its own labelled, untrusted part; its heading stays inside it.
    const lead = container.querySelector('.afk-untrusted')!;
    expect(lead.querySelector('h1')).toHaveTextContent('I am a heading');
    expect(lead).toHaveTextContent('<script>alert(1)</script>');
    expect(screen.getByText(/It is the agent’s account, not checked by the hub/)).toBeInTheDocument();
    // A cancelled turn names the agent apart from the hub's words.
    const cancelled = screen.getByText(/was cancelled by the owner/).closest('li')!;
    expect(cancelled.querySelector('.sys-text')).not.toHaveTextContent('img');
    expect(cancelled.querySelector('.afk-agent-chip')).toHaveTextContent('<img src=x onerror=alert(9)>');
    expect(cancelled.querySelector('img')).toBeNull();
    // An entry that only names the agent.
    expect(screen.getByText('3 turns by:').closest('li')!.querySelector('.afk-agent-chip')).toHaveTextContent('Mock A');
  });

  it('lists waiting approvals with links, and the pushes a standing approval covered', () => {
    const base: Omit<Approval, 'id'> = { roomId: 'r1', agentId: 'mock-a', title: '', details: '', push: null, status: 'pending', note: null, createdAt: '2026-12-24T10:00:00.000Z', decidedAt: null, standing: false, coveredBy: null };
    const standing: Approval = { ...base, id: 'apr_s', title: "AFK session: push this session's team/... branches", status: 'approved', decidedAt: base.createdAt, standing: true };
    const push = { remote: 'r', branch: 'team/afk-h', commit: 'a'.repeat(40), files: ['x.ts'] };
    const covered: Approval = { ...base, id: 'apr_c', title: 'Push', push, status: 'approved', note: 'Pushed.', createdAt: '2026-12-24T10:30:00.000Z', decidedAt: '2026-12-24T10:30:00.500Z', coveredBy: 'apr_s' };
    // An ordinary request with the standing approval's title, even approved at once, is never standing.
    const impostor: Approval = { ...base, id: 'apr_i', title: standing.title, status: 'approved', createdAt: '2026-12-24T10:00:00.000Z', decidedAt: '2026-12-24T10:00:00.000Z' };
    // A note naming the standing approval does not make a push covered; only coveredBy does.
    const forged: Approval = { ...covered, id: 'apr_f', note: 'Approved at once under the standing approval apr_s.', coveredBy: null };
    const s = afkSession({ id: 'afk-t', publish: 'team-branches', startedAt: '2026-12-24T10:00:00.000Z' });
    const all = [impostor, standing, covered, forged];
    expect(standingApproval(s, all)?.id).toBe('apr_s');
    expect(standingApproval(s, [impostor])).toBeNull();
    // Two sessions started 48 seconds apart in one room: each finds its own standing approval
    // (the hub gives it the session's start time), never the earlier session's.
    const s3 = afkSession({ id: 'afk-3', publish: 'team-branches', startedAt: '2026-12-24T11:00:58.479Z' });
    const s4 = afkSession({ id: 'afk-4', publish: 'team-branches', startedAt: '2026-12-24T11:01:46.568Z' });
    const st3: Approval = { ...standing, id: 'apr_s3', createdAt: s3.startedAt, decidedAt: s3.startedAt };
    const st4: Approval = { ...standing, id: 'apr_s4', createdAt: s4.startedAt, decidedAt: s4.startedAt };
    expect(standingApproval(s3, [st3, st4])?.id).toBe('apr_s3');
    expect(standingApproval(s4, [st3, st4])?.id).toBe('apr_s4');
    expect(standingApproval(s4, [st4, st3])?.id).toBe('apr_s4');
    // Without an exact match, the nearest within a minute; nothing further away.
    const near4: Approval = { ...st4, id: 'apr_n4', createdAt: '2026-12-24T11:01:46.900Z' };
    expect(standingApproval(s4, [st3, near4])?.id).toBe('apr_n4');
    expect(standingApproval(s4, [{ ...st3, createdAt: '2026-12-24T10:59:00.000Z' }])).toBeNull();
    expect(coveredPushes(standing, all).map((a) => a.id)).toEqual(['apr_c']);
    const waiting: Approval = { ...base, id: 'apr_w', title: HOSTILE };
    const { container } = render(<AfkReport session={s} agents={{}} waiting={[waiting]} standing={standing} covered={[covered]} approvalsLoaded />);
    expect(screen.getByRole('link', { name: 'Open this request in Approvals' })).toHaveAttribute('href', '#/approvals?id=apr_w');
    expect(container.querySelector('.afk-waiting .afk-quote')).toHaveTextContent(HOSTILE_SHOWN);
    expect(screen.getByRole('link', { name: /Pushed commit aaaaaaaaaaaa/ })).toHaveAttribute('href', '#/approvals?id=apr_c');
    expect(container).toHaveTextContent('covers nothing else');
  });

  it('says pushed only once the hub confirmed; pushing and unconfirmed pushes say so, in the report and the banner', () => {
    const push = { remote: 'r', branch: 'team/afk-h', commit: 'b'.repeat(40), files: ['x.ts'] };
    const mk = (id: string, status: Approval['status']): Approval => ({ id, roomId: 'r1', agentId: 'mock-a', title: 'Push', details: '', push: { ...push, commit: id.padEnd(40, '0') }, status, note: null, createdAt: '2026-12-24T10:30:00.000Z', decidedAt: '2026-12-24T10:30:00.000Z', standing: false, coveredBy: 'apr_s' });
    const standing: Approval = { ...mk('apr_s', 'approved'), push: null, standing: true, coveredBy: null };
    const covered = [mk('aaa', 'pushing'), mk('bbb', 'approved'), mk('ccc', 'failed')];
    const s = afkSession({ id: 'afk-t', publish: 'team-branches', startedAt: '2026-12-24T10:00:00.000Z' });
    const { container } = render(<AfkReport session={s} agents={{}} waiting={[]} standing={standing} covered={covered} approvalsLoaded />);
    expect(screen.getByRole('link', { name: /^Pushing now: commit aaa/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Pushed commit bbb/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Push not confirmed for commit ccc/ })).toBeInTheDocument();
    expect(container.querySelector('.afk-covered-failed')).toHaveTextContent('the hub could not confirm it reached the remote');
    expect(container.querySelector('.afk-covered-pushing')).not.toHaveTextContent('Pushed');
    expect(container.textContent).not.toMatch(/not pushed/i);
    cleanup();
    render(<AfkRunningBanner session={afkSession({ id: 'afk-b', publish: 'team-branches' })} agents={{}} covered={covered} onStop={vi.fn()} onOpen={() => undefined} />);
    expect(screen.getByRole('note')).toHaveTextContent('3 so far. One is pushing now.');
  });

  it('uses neutral words for an unknown status', () => {
    expect(reportHeading('constructor')).toBe('Other details from the hub');
  });
});

describe('lessons and the app-wide list', () => {
  it('lists lessons apart from notes, edits within 2,000 characters and clears all after confirming', async () => {
    const note = (id: string, lesson: boolean, text: string): Note => ({ id, roomId: 'r1', author: { kind: 'agent', id: 'mock-a', name: 'Mock A' }, text, createdAt: '2026-12-24T10:00:00.000Z', updatedAt: null, lesson });
    const hub = newHub({ rooms: [editRoom()], agents });
    const clearLessons = vi.fn(async () => undefined);
    const updateNote = vi.fn(async (id: string, text: string) => ({ ...note(id, true, text) }));
    const notes = [note('n1', false, 'A plain note'), note('l1', true, HOSTILE)];
    await mount(hub, { notes: async () => notes, clearLessons, updateNote });
    if (!screen.queryByRole('heading', { name: /Lessons/ })) await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    const lessons = screen.getByRole('heading', { name: 'Lessons (1)' }).closest('section')!;
    const plain = screen.getByRole('heading', { name: /Notes \(1 of 100\)/ }).closest('section')!;
    expect(lessons).toHaveTextContent(HOSTILE_SHOWN);
    expect(lessons.querySelector('img')).toBeNull();
    expect(plain).not.toHaveTextContent('onerror');
    await userEvent.click(within(lessons).getByRole('button', { name: 'Edit' }));
    const box = within(lessons).getByLabelText('Lesson text');
    fireEvent.change(box, { target: { value: 'x'.repeat(1500) } });
    expect(lessons).toHaveTextContent('1500 / 2000');
    await userEvent.click(within(lessons).getByRole('button', { name: 'Save' }));
    expect(updateNote).toHaveBeenCalledWith('l1', 'x'.repeat(1500));
    await userEvent.click(within(lessons).getByRole('button', { name: 'Clear all lessons' }));
    expect(clearLessons).not.toHaveBeenCalled();
    expect(lessons).toHaveTextContent('cannot be undone');
    await userEvent.click(within(lessons).getByRole('button', { name: 'Delete all' }));
    expect(clearLessons).toHaveBeenCalledWith('r1');
  });

  it('keeps the newest session per room for the sidebar', () => {
    const app = new AppController(fakeApi(newHub()), 'ws://x').store.get();
    const s0 = { ...app, rooms: [room({ id: 'r1' }), room({ id: 'r2' })] };
    const a = afkSession({ id: 'a', startedAt: '2026-12-24T10:00:00.000Z' });
    const old = afkSession({ id: 'old', status: 'finished', startedAt: '2026-12-20T10:00:00.000Z' });
    let s = applyAppEvent(s0, { type: 'afk.updated', session: a });
    s = applyAppEvent(s, { type: 'afk.updated', session: old });
    expect(s.afk.r1.id).toBe('a');
    expect(runningAfk(s).map((x) => x.id)).toEqual(['a']);
    s = applyAppEvent(s, { type: 'afk.updated', session: { ...a, status: 'stopped' } });
    expect(runningAfk(s)).toEqual([]);
    s = applyAppEvent(s, { type: 'room.deleted', roomId: 'r1' });
    expect(s.afk.r1).toBeUndefined();
  });

  it('defaults the lead to the newest session’s, if it can still lead', () => {
    const d = draftFrom('g', [afkSession({ id: 'x', leadId: 'gone' })], agents);
    expect(d.leadId).toBe('mock-a');
    expect(d.publish).toBe('hold');
  });
});
