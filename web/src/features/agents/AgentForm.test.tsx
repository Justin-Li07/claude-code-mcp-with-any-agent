import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import type { Agent } from '../../api/types';
import { AgentForm, previewAgentId } from './AgentForm';

const SECRET = 'sk-very-secret-webhook-key-123';
const SECRET_URL = 'https://hooks.example.com/routine/abc?token=xyz';

function bot(over: Partial<Agent> = {}): Agent {
  return {
    id: 'reviewer-bot',
    name: 'Reviewer bot',
    provider: 'grokbot',
    model: null,
    status: 'ready',
    busyRoomIds: [],
    statusReason: null,
    instructions: '',
    webhookHost: 'hooks.example.com',
    hasWebhookKey: true,
    teamRoomId: null,
    ...over,
  };
}

function expectSecretGone() {
  const key = screen.getByLabelText(/webhook key/i) as HTMLInputElement;
  const url = screen.getByLabelText(/webhook address/i) as HTMLInputElement;
  expect(key.value).toBe('');
  expect(url.value).toBe('');
  expect(document.body.innerHTML).not.toContain(SECRET);
  expect(document.body.innerHTML).not.toContain('token=xyz');
  for (const s of [localStorage, sessionStorage]) {
    for (let i = 0; i < s.length; i++) expect(s.getItem(s.key(i)!)).not.toContain(SECRET);
  }
}

describe('AgentForm webhook key', () => {
  it('sends the key, then clears it from the form, the page and storage after saving (edit)', async () => {
    const user = userEvent.setup();
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const onSubmit = vi.fn().mockResolvedValue(bot());
    render(<AgentForm mode="edit" agent={bot()} onSubmit={onSubmit} />);

    expect(screen.getByText(/leave blank to keep the current key/i)).toBeInTheDocument();
    const key = screen.getByLabelText(/webhook key/i) as HTMLInputElement;
    expect(key.type).toBe('password');
    await user.type(key, SECRET);
    await user.type(screen.getByLabelText(/webhook address/i), SECRET_URL);
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({ webhookKey: SECRET, webhookUrl: SECRET_URL });
    await screen.findByText('Saved.');
    expectSecretGone();
    for (const spy of logs) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(SECRET);
      spy.mockRestore();
    }
  });

  it('clears the key after creating a Grok Bot', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(bot());
    render(<AgentForm mode="create" onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^name/i), 'Reviewer bot');
    await user.selectOptions(screen.getByLabelText(/provider/i), 'grokbot');
    await user.type(screen.getByLabelText(/webhook address/i), SECRET_URL);
    await user.type(screen.getByLabelText(/webhook key/i), SECRET);
    await user.click(screen.getByRole('button', { name: /add agent/i }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        name: 'Reviewer bot',
        provider: 'grokbot',
        webhookUrl: SECRET_URL,
        webhookKey: SECRET,
      }),
    );
    await screen.findByText('Agent added.');
    expectSecretGone();
  });

  it('leaving the key blank when editing keeps the current key (not sent)', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(bot());
    render(<AgentForm mode="edit" agent={bot()} onSubmit={onSubmit} />);
    const name = screen.getByLabelText(/^name/i);
    await user.clear(name);
    await user.type(name, 'Renamed');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'Renamed' }));
  });

  it('says when no key is stored', () => {
    render(<AgentForm mode="edit" agent={bot({ hasWebhookKey: false })} onSubmit={vi.fn()} />);
    expect(screen.getByText(/no key is stored/i)).toBeInTheDocument();
  });

  it('requires address and key to create a Grok Bot', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<AgentForm mode="create" onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^name/i), 'Bot');
    await user.selectOptions(screen.getByLabelText(/provider/i), 'grokbot');
    await user.click(screen.getByRole('button', { name: /add agent/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/webhook address/i)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText(/webhook key/i)).toHaveAccessibleDescription(/enter the webhook key/i);
  });
});

describe('AgentForm server errors', () => {
  it('shows invalid_webhook next to the address field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(400, 'invalid_webhook', 'bad'));
    render(<AgentForm mode="edit" agent={bot()} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/webhook address/i), 'https://10.0.0.1/hook');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    const url = screen.getByLabelText(/webhook address/i);
    await waitFor(() => expect(url).toHaveAttribute('aria-invalid', 'true'));
    expect(url).toHaveAccessibleDescription(/private or local address/i);
  });

  it('shows credential_store_unavailable next to the key field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(503, 'credential_store_unavailable', 'x'));
    render(<AgentForm mode="edit" agent={bot()} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/webhook key/i), SECRET);
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(screen.getByLabelText(/webhook key/i)).toHaveAccessibleDescription(/credential store/i));
  });

  it('shows invalid_name next to the name field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(400, 'invalid_name', 'x'));
    render(<AgentForm mode="create" onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^name/i), 'Okay');
    await user.click(screen.getByRole('button', { name: /add agent/i }));
    await waitFor(() => expect(screen.getByLabelText(/^name/i)).toHaveAttribute('aria-invalid', 'true'));
  });

  it('shows unknown errors as a form alert with the server message', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(500, 'boom', 'Database is locked'));
    render(<AgentForm mode="create" onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^name/i), 'Okay');
    await user.click(screen.getByRole('button', { name: /add agent/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database is locked');
  });
});

describe('previewAgentId', () => {
  it('follows the contract rules', () => {
    expect(previewAgentId('Café Reviewer!', 'claude')).toBe('cafe-reviewer');
    expect(previewAgentId('***', 'gemini')).toBe('gemini');
    expect(previewAgentId('a'.repeat(50), 'gpt')).toHaveLength(40);
  });

  it('is shown while typing a new agent name', async () => {
    const user = userEvent.setup();
    render(<AgentForm mode="create" onSubmit={vi.fn()} />);
    await user.type(screen.getByLabelText(/^name/i), 'Code Critic');
    expect(screen.getByText('@code-critic')).toBeInTheDocument();
  });
});
