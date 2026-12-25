import { iso } from '../../test/fakes';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import type { Agent } from '../../api/types';
import { AgentsScreen } from './AgentsScreen';

function agent(over: Partial<Agent>): Agent {
  return {
    id: 'claude',
    name: 'Claude',
    provider: 'claude',
    model: null,
    status: 'ready',
    busyRoomIds: [],
    statusReason: null,
    instructions: '',
    webhookHost: null,
    hasWebhookKey: false,
    teamRoomId: null,
    ...over,
  };
}

const agents = [
  agent({ id: 'claude', name: 'Claude', status: 'busy', busyRoomIds: ['r1'] }),
  agent({ id: 'gemini', name: 'Gemini', provider: 'gemini', status: 'unavailable', statusReason: 'Gemini CLI is not installed' }),
  agent({ id: 'grok-helper', name: 'Grok helper', provider: 'grokbot', webhookHost: 'hooks.example.com', hasWebhookKey: true }),
  agent({ id: 'mock-a', name: 'mock-a', provider: 'mock' }),
];

const agentsWithModel = agents.map((a) => (a.id === 'gemini' ? { ...a, model: 'gemini-2.5-pro' } : a));

function setup(over: Partial<Parameters<typeof AgentsScreen>[0]> = {}) {
  const props = {
    agents,
    roomNames: { r1: 'Website' },
    onCreate: vi.fn().mockResolvedValue(undefined),
    onUpdate: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
  render(<AgentsScreen {...props} />);
  return props;
}

function card(name: string) {
  return screen.getByRole('listitem', { name });
}

describe('AgentsScreen', () => {
  it('shows ids, status, reasons and Grok Bot connection details without secrets', () => {
    setup();
    expect(within(card('Claude')).getByText('@claude')).toBeInTheDocument();
    expect(within(card('Claude')).getByText('Busy')).toBeInTheDocument();
    expect(within(card('Claude')).getByText(/working in: \u2068website\u2069/i)).toBeInTheDocument();
    expect(within(card('Gemini')).getByText('Unavailable')).toBeInTheDocument();
    expect(within(card('Gemini')).getByText('Gemini CLI is not installed')).toBeInTheDocument();
    const bot = card('Grok helper');
    expect(within(bot).getByText('hooks.example.com')).toBeInTheDocument();
    expect(within(bot).getByText('Stored')).toBeInTheDocument();
  });

  it('does not offer edit or delete for built-in mock agents', () => {
    setup();
    const mock = card('mock-a');
    expect(within(mock).queryByRole('button')).toBeNull();
    expect(within(mock).getByText(/cannot be edited or deleted/i)).toBeInTheDocument();
  });

  it('confirms before deleting, and Escape cancels', async () => {
    const user = userEvent.setup();
    const p = setup();
    await user.click(screen.getByRole('button', { name: `Delete ${iso('Claude')}` }));
    const dialog = screen.getByRole('alertdialog', { name: /delete \u2068claude\u2069/i });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(dialog).toHaveTextContent(/turn that is running now in “\u2068Website\u2069” is cancelled/i);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(p.onDelete).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: `Delete ${iso('Claude')}` })).toHaveFocus());

    await user.click(screen.getByRole('button', { name: `Delete ${iso('Claude')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(p.onDelete).toHaveBeenCalledWith('claude'));
  });

  it('says a Grok Bot still exists in Grok', async () => {
    const user = userEvent.setup();
    const p = setup();
    await user.click(screen.getByRole('button', { name: `Delete ${iso('Grok helper')}` }));
    const dialog = screen.getByRole('alertdialog', { name: /delete \u2068grok helper\u2069/i });
    expect(dialog).toHaveTextContent(/still exists in grok/i);
    expect(dialog).toHaveTextContent(/last Grok Bot here/i);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(p.onDelete).toHaveBeenCalledWith('grok-helper'));
  });

  it('shows a delete error inside the confirmation', async () => {
    const user = userEvent.setup();
    setup({ onDelete: vi.fn().mockRejectedValue(new ApiError(409, 'builtin_agent', 'x')) });
    await user.click(screen.getByRole('button', { name: `Delete ${iso('Claude')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(await within(screen.getByRole('alertdialog')).findByText(/cannot be edited or deleted/i)).toBeInTheDocument();
  });

  it('edits an agent and passes only changed fields', async () => {
    const user = userEvent.setup();
    const p = setup();
    await user.click(screen.getByRole('button', { name: `Customize ${iso('Gemini')}` }));
    const model = screen.getByLabelText(/^model/i);
    await user.type(model, 'gemini-2.5-pro');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(p.onUpdate).toHaveBeenCalledWith('gemini', { model: 'gemini-2.5-pro' }));
  });

  it('sends model: null when the model is cleared, to use the provider default', async () => {
    const user = userEvent.setup();
    const p = setup({ agents: agentsWithModel });
    await user.click(screen.getByRole('button', { name: `Customize ${iso('Gemini')}` }));
    await user.clear(screen.getByLabelText(/^model/i));
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(p.onUpdate).toHaveBeenCalledWith('gemini', { model: null }));
  });

  it('leaves model out of the patch when it did not change', async () => {
    const user = userEvent.setup();
    const p = setup({ agents: agentsWithModel });
    await user.click(screen.getByRole('button', { name: `Customize ${iso('Gemini')}` }));
    await user.clear(screen.getByLabelText(/^name/i));
    await user.type(screen.getByLabelText(/^name/i), 'Gemini Pro');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(p.onUpdate).toHaveBeenCalledWith('gemini', { name: 'Gemini Pro' }));
  });

  it('adds an agent', async () => {
    const user = userEvent.setup();
    const p = setup();
    await user.click(screen.getByRole('button', { name: 'Add agent' }));
    await user.type(screen.getByLabelText(/^name/i), 'Security reviewer');
    await user.type(screen.getByLabelText(/^instructions/i), 'Look for security problems.');
    await user.click(within(screen.getByRole('form', { name: /add an agent/i })).getByRole('button', { name: 'Add agent' }));
    await waitFor(() =>
      expect(p.onCreate).toHaveBeenCalledWith({
        name: 'Security reviewer',
        provider: 'claude',
        instructions: 'Look for security problems.',
      }),
    );
  });

  it('updates live when new agent props arrive', () => {
    const { rerender } = render(<AgentsScreen agents={[]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByText(/no agents yet/i)).toBeInTheDocument();
    rerender(<AgentsScreen agents={agents} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByText('@gemini')).toBeInTheDocument();
  });
});
