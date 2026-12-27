import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import type { Agent, AgentOption, Approval, OptionProvider, Room } from '../../api/types';
import { AgentsScreen } from '../agents';
import { afkSession, agent as mkAgent, iso, room as mkRoom } from '../../test/fakes';
import { AddAgentPanel } from './AddAgentPanel';
import { deleteConsequences } from './deleteText';
import { AgentOptionsController } from './optionsController';

const SETUP: Record<OptionProvider, AgentOption['setup']> = {
  claude: {
    install: { text: 'Install Claude Code from https://code.claude.com/docs', command: null, url: 'https://code.claude.com/docs' },
    signIn: { text: 'Run claude once and sign in with your Claude plan', command: 'claude', url: null },
  },
  gpt: {
    install: { text: 'Install the Codex command-line app', command: 'npm install -g @openai/codex', url: null },
    signIn: { text: 'Sign in with your ChatGPT plan', command: 'codex login', url: null },
  },
  gemini: {
    install: { text: 'Install the Gemini command-line app', command: 'npm install -g @google/gemini-cli', url: 'javascript:alert(1)' },
    signIn: { text: 'Run gemini once and choose Sign in with Google', command: 'gemini', url: null },
  },
};

function opt(provider: OptionProvider, p: Partial<AgentOption> = {}): AgentOption {
  const name = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' }[provider];
  return {
    provider,
    state: 'ready',
    reason: null,
    version: '1.2.3',
    defaults: { id: provider, name, model: null },
    agentIds: [],
    setup: SETUP[provider],
    ...p,
  };
}

function fakeOptions(initial: AgentOption[]) {
  let current = initial;
  let listener: ((o: AgentOption[] | null) => void) | null = null;
  let resolveRefresh: ((o: AgentOption[]) => void) | null = null;
  const d = {
    refreshError: null as unknown,
    loadError: null as unknown,
    push(o: AgentOption[]) {
      current = o;
      act(() => listener?.(o));
    },
    finishRefresh(o: AgentOption[]) {
      current = o;
      act(() => resolveRefresh?.(o));
    },
    deps: {
      get: vi.fn(async () => {
        if (d.loadError) throw d.loadError;
        return current;
      }),
      refresh: vi.fn(async () => {
        if (d.refreshError) throw d.refreshError;
        return new Promise<AgentOption[]>((r) => (resolveRefresh = r));
      }),
      subscribe: (cb: (o: AgentOption[] | null) => void) => {
        listener = cb;
        return () => (listener = null);
      },
    },
  };
  return d;
}

function setup(options: AgentOption[], agents: Agent[] = [], over: Partial<Parameters<typeof AddAgentPanel>[0]> = {}) {
  const d = fakeOptions(options);
  const ctl = new AgentOptionsController(d.deps);
  const onQuickAdd = vi.fn().mockResolvedValue(undefined);
  const onCreate = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  const utils = render(
    <AddAgentPanel options={ctl} agents={agents} onQuickAdd={onQuickAdd} onCreate={onCreate} grokConnect={<div>CONNECT PART</div>} {...over} />,
  );
  return { d, ctl, onQuickAdd, onCreate, user, ...utils };
}

const row = (name: string) => screen.getByRole('listitem', { name });
const three = () => [opt('claude'), opt('gpt'), opt('gemini')];

describe('Add agent: options', () => {
  it('shows Claude, GPT and Gemini with whether each is found, and one Add button', async () => {
    setup([opt('claude', { version: '2.1.0' }), opt('gpt', { state: 'not_signed_in', reason: 'installed, but not signed in' }), opt('gemini', { state: 'not_installed', reason: 'not installed on this computer' })]);
    await screen.findByRole('listitem', { name: 'Claude' });
    expect(row('Claude')).toHaveTextContent('Found on this computer · version 2.1.0');
    expect(within(row('Claude')).getByRole('button', { name: 'Add Claude' })).toBeEnabled();
    expect(row('GPT')).toHaveTextContent('Not signed in');
    expect(within(row('GPT')).getByRole('button', { name: 'Add GPT' })).toBeDisabled();
    expect(row('Gemini')).toHaveTextContent('Not installed');
    expect(screen.getAllByRole('listitem').map((li) => li.querySelector('h4')?.textContent)).toEqual(['Claude', 'GPT', 'Gemini']);
  });

  it('a double click sends one request', async () => {
    const pending: (() => void)[] = [];
    const onQuickAdd = vi.fn(() => new Promise<void>((r) => pending.push(r)));
    const { user } = setup(three(), [], { onQuickAdd });
    const btn = await screen.findByRole('button', { name: 'Add GPT' });
    await user.dblClick(btn);
    expect(onQuickAdd).toHaveBeenCalledTimes(1);
    expect(onQuickAdd).toHaveBeenCalledWith({ provider: 'gpt' });
    await act(async () => pending.forEach((r) => r()));
    expect(await screen.findByText('GPT added.', { selector: '.aa-done' })).toBeInTheDocument();
  });

  it('shows Added for a provider already added, and Add another as a separate smaller action', async () => {
    const { user, onQuickAdd } = setup(three(), [mkAgent({ id: 'claude', provider: 'claude' })]);
    await screen.findByRole('listitem', { name: 'Claude' });
    expect(row('Claude')).toHaveTextContent('✓ Added as @claude');
    expect(within(row('Claude')).queryByRole('button', { name: 'Add Claude' })).toBeNull();
    await user.click(within(row('Claude')).getByRole('button', { name: 'Add another Claude' }));
    expect(onQuickAdd).toHaveBeenCalledWith({ provider: 'claude', another: true });
    expect(await screen.findByText('Another Claude added.', { selector: '.aa-done' })).toBeInTheDocument();
  });

  it('a team helper does not count as added', async () => {
    setup(three(), [mkAgent({ id: 'helper', provider: 'claude', teamRoomId: 't1' })]);
    expect(await screen.findByRole('button', { name: 'Add Claude' })).toBeEnabled();
  });

  it('says clearly when adding failed', async () => {
    const { user } = setup(three(), [], { onQuickAdd: vi.fn().mockRejectedValue(new ApiError(0, 'network', 'x')) });
    await user.click(await screen.findByRole('button', { name: 'Add Claude' }));
    expect(await within(row('Claude')).findByRole('alert')).toHaveTextContent('Cannot reach the hub. Is the server running?');
  });
});

describe('Add agent: setup steps and Check again', () => {
  it('shows the install step exactly as given, with Copy for the command', async () => {
    const { user } = setup([opt('claude'), opt('gpt', { state: 'not_installed', reason: 'not installed on this computer' }), opt('gemini')]);
    const gpt = await screen.findByRole('listitem', { name: 'GPT' });
    expect(gpt).toHaveTextContent('To use GPT, install it first:');
    expect(gpt).toHaveTextContent('Install the Codex command-line app');
    expect(within(gpt).getByText('npm install -g @openai/codex')).toBeInTheDocument();
    await user.click(within(gpt).getByRole('button', { name: 'Copy the command for GPT' }));
    expect(await navigator.clipboard.readText()).toBe('npm install -g @openai/codex');
    expect(await within(gpt).findByText('Copied.')).toBeInTheDocument();
  });

  it('shows the sign-in step for not signed in', async () => {
    setup([opt('claude', { state: 'not_signed_in', reason: 'installed, but not signed in' }), opt('gpt'), opt('gemini')]);
    const c = await screen.findByRole('listitem', { name: 'Claude' });
    expect(c).toHaveTextContent('To use Claude, sign it in first:');
    expect(c).toHaveTextContent('Run claude once and sign in with your Claude plan');
    expect(within(c).getByText('claude', { selector: 'code' })).toBeInTheDocument();
  });

  it('links only https pages, in a new tab without referrer', async () => {
    setup([opt('claude', { state: 'not_installed' }), opt('gpt'), opt('gemini', { state: 'not_installed' })]);
    const link = await within(await screen.findByRole('listitem', { name: 'Claude' })).findByRole('link', { name: /open the install page/i });
    expect(link).toHaveAttribute('href', 'https://code.claude.com/docs');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(row('Gemini')).queryByRole('link')).toBeNull();
  });

  it('an error state shows the hub’s reason as text', async () => {
    setup([opt('claude', { state: 'error', reason: '<b>signed in with an API key</b>\u202e' }), opt('gpt'), opt('gemini')]);
    const c = await screen.findByRole('listitem', { name: 'Claude' });
    expect(c).toHaveTextContent('Needs a fix');
    expect(c).toHaveTextContent('<b>signed in with an API key</b>');
    expect(c.querySelector('b')).toBeNull();
  });

  it('Check again shows Checking while it runs, then the new state', async () => {
    const { user, d } = setup([opt('claude'), opt('gpt', { state: 'not_installed' }), opt('gemini')]);
    await user.click(within(await screen.findByRole('listitem', { name: 'GPT' })).getByRole('button', { name: 'Check again' }));
    expect(d.deps.refresh).toHaveBeenCalledTimes(1);
    expect(row('GPT')).toHaveTextContent('Checking…');
    expect(row('Claude')).toHaveTextContent('Checking…');
    expect(within(row('GPT')).getByRole('button', { name: 'Checking…' })).toBeDisabled();
    d.finishRefresh(three());
    await waitFor(() => expect(row('GPT')).toHaveTextContent('Found on this computer'));
    expect(within(row('GPT')).getByRole('button', { name: 'Add GPT' })).toBeEnabled();
  });

  it('says when checking again failed', async () => {
    const { user, d } = setup([opt('claude'), opt('gpt', { state: 'not_installed' }), opt('gemini')]);
    d.refreshError = new ApiError(500, 'internal', 'x');
    await user.click(within(await screen.findByRole('listitem', { name: 'GPT' })).getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/Checking again did not work/)).toBeInTheDocument();
  });

  it('live updates replace the options', async () => {
    const { d } = setup([opt('claude'), opt('gpt', { state: 'not_installed' }), opt('gemini')]);
    await screen.findByRole('listitem', { name: 'GPT' });
    d.push(three());
    await waitFor(() => expect(row('GPT')).toHaveTextContent('Found on this computer'));
  });

  it('a list that cannot load says so and offers Try again', async () => {
    const d = fakeOptions(three());
    d.loadError = new ApiError(0, 'network', 'x');
    const ctl = new AgentOptionsController(d.deps);
    const user = userEvent.setup();
    render(<AddAgentPanel options={ctl} agents={[]} onQuickAdd={vi.fn()} onCreate={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    d.loadError = null;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('listitem', { name: 'Claude' })).toBeInTheDocument();
  });
});

describe('Add agent: Customize and Grok Bot', () => {
  it('Customize holds name, model and instructions, filled with the defaults', async () => {
    const { user, onCreate } = setup(three());
    await user.click(within(await screen.findByRole('listitem', { name: 'Claude' })).getByRole('button', { name: 'Customize' }));
    const form = screen.getByRole('form', { name: 'Customize Claude' });
    expect(within(form).getByLabelText('Name')).toHaveValue('Claude');
    await user.clear(within(form).getByLabelText('Name'));
    await user.type(within(form).getByLabelText('Name'), 'Reviewer');
    await user.type(within(form).getByLabelText('Model'), 'claude-sonnet-5-6');
    await user.type(within(form).getByLabelText('Instructions'), 'Review code.');
    await user.click(within(form).getByRole('button', { name: 'Add Claude like this' }));
    expect(onCreate).toHaveBeenCalledWith({ provider: 'claude', name: 'Reviewer', model: 'claude-sonnet-5-6', instructions: 'Review code.' });
  });

  it('Add Grok Bot leads into the connect part, with Set up by hand behind its link', async () => {
    const { user } = setup(three());
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    expect(screen.getByText('CONNECT PART')).toBeInTheDocument();
    expect(screen.queryByLabelText(/webhook address/i)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Set up by hand' }));
    expect(screen.getByLabelText(/webhook address/i)).toBeVisible();
    expect(screen.getByLabelText(/provider/i)).toHaveValue('grokbot');
  });
});

describe('Delete: what happens', () => {
  const rooms: Room[] = [
    mkRoom({ id: 'r1', name: 'Website', agentIds: ['claude', 'gpt'] }),
    mkRoom({ id: 'r2', name: 'Docs', agentIds: ['gpt'] }),
    mkRoom({ id: 't1', name: 'Search team', agentIds: ['claude'], team: { parentRoomId: 'r1', goal: 'g', startedBy: { id: 'claude', name: 'Claude' }, leadId: 'claude', branch: null, turnLimit: 8, status: 'working', summary: null } }),
    mkRoom({ id: 't2', name: 'Old team', agentIds: ['gpt'], team: { parentRoomId: 'r1', goal: 'g', startedBy: { id: 'gpt', name: 'GPT' }, leadId: 'gpt', branch: null, turnLimit: 8, status: 'finished', summary: null } }),
  ];
  const approval = (agentId: string, status: Approval['status']): Approval => ({
    id: `a-${agentId}-${status}`, roomId: 'r1', agentId, title: 't', details: '', push: null, status, note: null, createdAt: '2026-12-24T10:00:00Z', decidedAt: null, standing: false, coveredBy: null,
  });

  it('says only what applies: running turn, rooms, team it leads, waiting approvals', () => {
    const a = mkAgent({ id: 'claude', provider: 'claude', status: 'busy', busyRoomIds: ['r1'] });
    const d = deleteConsequences(a, { rooms, agents: [a], approvals: [approval('claude', 'pending'), approval('claude', 'approved'), approval('gpt', 'pending')] });
    expect(d.items).toEqual([
      'Its turn that is running now in “⁨Website⁩” is cancelled. The reply so far stays, marked as stopped.',
      'It leaves the room “⁨Website⁩”.',
      'It leads the team “⁨Search team⁩”, so that team stops, because no one else can finish it. The team’s work so far is kept.',
      'Its waiting approval request expires.',
      'Its past messages stay, with its name, and any files it changed stay as they are.',
    ]);
    expect(d.grokbot).toBeNull();
  });

  it('an idle agent in two rooms and a finished team it led', () => {
    const a = mkAgent({ id: 'gpt', provider: 'gpt' });
    const d = deleteConsequences(a, { rooms, agents: [a], approvals: [] });
    expect(d.items).toEqual([
      'It leaves 2 rooms: “⁨Website⁩” and “⁨Docs⁩”.',
      'It leaves the team “⁨Old team⁩”.',
      'Its past messages stay, with its name, and any files it changed stay as they are.',
    ]);
  });

  describe('which agent leads (contract v1.27 leadId)', () => {
    type Team = NonNullable<Room['team']>;
    const team = (leadId: string | null, startedBy: string | null, status: Team['status'] = 'working') =>
      mkRoom({
        id: 't9', name: 'Crew', agentIds: ['lead', 'member'],
        team: { parentRoomId: 'r1', goal: 'g', startedBy: { id: startedBy, name: startedBy ?? 'MCP client' }, leadId, branch: null, turnLimit: 8, status, summary: null },
      });
    const items = (id: string, room: Room) => {
      const a = mkAgent({ id, provider: 'claude' });
      return deleteConsequences(a, { rooms: [room], agents: [a], approvals: [] }).items.join('\n');
    };
    const STOPS = /so that team stops/;
    const UNKNOWN = /Tessera does not know who leads the team “\u2068Crew\u2069”/;

    it('a lead who did not start the team is told it stops', () => {
      expect(items('lead', team('lead', 'starter'))).toMatch(STOPS);
      expect(items('lead', team('lead', 'starter', 'waiting'))).toMatch(STOPS);
      expect(items('lead', team('lead', 'starter', 'paused'))).toMatch(STOPS);
    });

    it('a starter who does not lead is not told the team stops', () => {
      expect(items('member', team('lead', 'member'))).not.toMatch(STOPS);
      expect(items('starter', team('lead', 'starter'))).not.toMatch(/team/);
    });

    it('startedBy null still warns the lead only', () => {
      expect(items('lead', team('lead', null))).toMatch(STOPS);
      expect(items('member', team('lead', null))).not.toMatch(STOPS);
    });

    it.each(['finished', 'stopped'] as const)('a %s team: no stop and no unknown-lead line', (status) => {
      expect(items('lead', team('lead', 'starter', status))).not.toMatch(STOPS);
      expect(items('member', team(null, 'member', status))).not.toMatch(UNKNOWN);
    });

    it('leadId null: an unfinished team\u2019s member is told the lead is not known, and no one else is', () => {
      const d = items('member', team(null, 'member'));
      expect(d).toMatch(UNKNOWN);
      expect(d).toMatch(/It leaves the team “\u2068Crew\u2069”/);
      expect(d).not.toMatch(STOPS);
      expect(items('starter', team(null, 'starter'))).not.toMatch(/team/);
    });

    describe('away mode leads', () => {
      const parent = mkRoom({ id: 'r1', name: 'Main', agentIds: ['lead', 'member'] });
      const running = afkSession({ id: 'afk-1', roomId: 'r1', leadId: 'lead', status: 'running' });
      const AWAY = /It leads away mode in “\u2068Main\u2069”, so that session stops as if you had pressed Stop/;
      const withAfk = (id: string, rooms: Room[], afk = [running]) => {
        const a = mkAgent({ id, provider: 'claude' });
        return deleteConsequences(a, { rooms, agents: [a], approvals: [], afk }).items.join('\n');
      };

      it('the lead of a running session is told it stops; a member and a finished session are not', () => {
        expect(withAfk('lead', [parent])).toMatch(AWAY);
        expect(withAfk('member', [parent])).not.toMatch(/away mode/);
        expect(withAfk('lead', [parent], [{ ...running, status: 'finished' }])).not.toMatch(/away mode/);
        expect(withAfk('lead', [parent], [])).not.toMatch(/away mode/);
      });

      it('an agent that leads a team and a session hears both, once each', () => {
        const d = withAfk('lead', [parent, team('lead', 'starter')]);
        expect(d).toMatch(AWAY);
        expect(d).toMatch(STOPS);
        expect(d.match(/away mode/g)).toHaveLength(1);
        expect(d.match(/so that team stops/g)).toHaveLength(1);
      });

      it('the team lead who does not lead the session hears only about the team', () => {
        const d = withAfk('member', [parent, team('member', 'lead')]);
        expect(d).toMatch(STOPS);
        expect(d).not.toMatch(/away mode/);
      });
    });
  });

  it('a Grok Bot: webhook key, still in Grok, and whether other bots remain', () => {
    const a = mkAgent({ id: 'bot', provider: 'grokbot' });
    const b = mkAgent({ id: 'bot2', provider: 'grokbot' });
    expect(deleteConsequences(a, { rooms: [], agents: [a, b], approvals: [] }).grokbot).toEqual({ otherBots: true });
    expect(deleteConsequences(a, { rooms: [], agents: [a], approvals: [] }).grokbot).toEqual({ otherBots: false });
    expect(deleteConsequences(a, { rooms: [], agents: [a], approvals: [] }).items[0]).toMatch(/webhook key is deleted/);
  });

  it('the Grok Bot confirmation explains shared lookups and links to New password', async () => {
    const user = userEvent.setup();
    const bots = [mkAgent({ id: 'bot', name: 'Bot', provider: 'grokbot' }), mkAgent({ id: 'bot2', name: 'Bot 2', provider: 'grokbot' })];
    render(
      <>
        <AgentsScreen agents={bots} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />
        <button id="grokbot-new-password" type="button">New password (connection part)</button>
      </>,
    );
    await user.click(screen.getByRole('button', { name: `Delete ${iso('Bot')}` }));
    const dialog = screen.getByRole('alertdialog', { name: `Delete ${iso('Bot')}?` });
    expect(dialog).toHaveTextContent('still exists in Grok');
    expect(dialog).toHaveTextContent(/while another Grok Bot is still connected, this bot could still look up shared chats that contain a Grok Bot/);
    await user.click(within(dialog).getByRole('button', { name: 'New password' }));
    expect(screen.getByRole('button', { name: 'New password (connection part)' })).toHaveFocus();
  });

  it('Delete is on every agent but the built-in ones, and Customize replaces Edit', () => {
    const list = [mkAgent({ id: 'claude', name: 'Claude', provider: 'claude' }), mkAgent({ id: 'bot', name: 'Bot', provider: 'grokbot' }), mkAgent({ id: 'mock-a', name: 'mock-a', provider: 'mock' })];
    render(<AgentsScreen agents={list} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByRole('button', { name: `Delete ${iso('Claude')}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Delete ${iso('Bot')}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Customize ${iso('Claude')}` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `Delete ${iso('mock-a')}` })).toBeNull();
  });
});

describe('Agents screen with the one-button Add agent', () => {
  it('Add agent opens the one-button screen; adding shows Added when the agent arrives', async () => {
    const d = fakeOptions(three());
    const ctl = new AgentOptionsController(d.deps);
    const user = userEvent.setup();
    const onQuickAdd = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<AgentsScreen agents={[]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} options={ctl} onQuickAdd={onQuickAdd} />);
    await user.click(screen.getByRole('button', { name: 'Add agent' }));
    expect(screen.getByRole('region', { name: 'Add an agent' })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Add Claude' }));
    expect(onQuickAdd).toHaveBeenCalledWith({ provider: 'claude' });
    rerender(<AgentsScreen agents={[mkAgent({ id: 'claude', name: 'Claude', provider: 'claude' })]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} options={ctl} onQuickAdd={onQuickAdd} />);
    const panel = screen.getByRole('region', { name: 'Add an agent' });
    expect(within(within(panel).getByRole('listitem', { name: 'Claude' })).getByText(/Added/)).toBeInTheDocument();
  });
});
