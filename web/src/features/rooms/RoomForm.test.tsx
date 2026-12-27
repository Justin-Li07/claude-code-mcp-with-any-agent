import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import type { Agent, Room } from '../../api/types';
import { isAbsolutePath, RoomForm } from './RoomForm';

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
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
  agent('claude'),
  agent('grokbot', { name: 'Grok Bot', provider: 'grokbot', webhookHost: 'hooks.example.com', hasWebhookKey: true }),
  agent('gemini', { provider: 'gemini', status: 'unavailable', statusReason: 'Gemini CLI is not installed' }),
  agent('helper', { teamRoomId: 'team-1' }),
];

function room(over: Partial<Room> = {}): Room {
  return {
    id: 'r1',
    name: 'Website',
    projectPath: 'C:\\code\\site',
    agentIds: ['claude'],
    paused: false,
    createdAt: '2026-12-01T00:00:00Z',
    access: 'read',
    recall: true,
    shareToGitHub: false,
    team: null,
    ...over,
  };
}

describe('RoomForm create', () => {
  it('defaults to read only and explains edit before it is chosen', async () => {
    const user = userEvent.setup();
    render(<RoomForm mode="create" agents={agents} onSubmit={vi.fn()} />);
    const read = screen.getByRole('radio', { name: /read only/i });
    const edit = screen.getByRole('radio', { name: /read and edit/i });
    expect(read).toBeChecked();
    expect(edit).toBeDisabled();
    await user.type(screen.getByLabelText(/project folder/i), 'C:\\code\\site');
    expect(edit).toBeEnabled();
    expect(read).toBeChecked();
    // Agreed wording: no promise the backend cannot keep.
    expect(screen.queryByText(/nothing outside the folder/i)).toBeNull();
    expect(screen.getAllByText(/Agents can look but are set not to change anything\. They can read other files on this computer\./)).toHaveLength(2);
    expect(
      screen.getAllByText(/Agents can change files in this folder, and are set to keep changes inside it\. They can read other files on this computer\./),
    ).toHaveLength(2);
    expect(screen.getByText(/version control/i)).toBeInTheDocument();
  });

  it('hides team helpers, shows unavailable reasons and sends the chosen agents in order', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    expect(screen.queryByLabelText(/helper/i)).toBeNull();
    expect(screen.getByText(/gemini cli is not installed/i)).toBeInTheDocument();
    await user.type(screen.getByLabelText(/room name/i), 'Website');
    await user.type(screen.getByLabelText(/project folder/i), 'C:\\code\\site');
    await user.click(screen.getByRole('checkbox', { name: /gemini/i }));
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    await user.click(screen.getByRole('radio', { name: /read and edit/i }));
    expect(screen.getByRole('note')).toHaveTextContent(/change and delete files/i);
    await user.click(screen.getByRole('button', { name: /create room/i }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        name: 'Website',
        projectPath: 'C:\\code\\site',
        agentIds: ['gemini', 'claude'],
        access: 'edit',
      }),
    );
  });

  it('needs at least one agent', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Empty');
    await user.click(screen.getByRole('button', { name: /create room/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: /^agents/i })).toHaveAccessibleDescription(/at least one agent/i);
  });

  it('sends read access without a folder', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Scratch');
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    await user.click(screen.getByRole('button', { name: /create room/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'Scratch', agentIds: ['claude'], access: 'read' }));
  });

  it('shows invalid_project_path next to the folder field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(400, 'invalid_project_path', 'x'));
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Site');
    await user.type(screen.getByLabelText(/project folder/i), 'C:\\');
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    await user.click(screen.getByRole('button', { name: /create room/i }));
    const path = screen.getByLabelText(/project folder/i);
    await waitFor(() => expect(path).toHaveAttribute('aria-invalid', 'true'));
    expect(path).toHaveAccessibleDescription(/drive root/i);
  });

  it('rejects a relative folder before sending', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Site');
    await user.type(screen.getByLabelText(/project folder/i), 'code\\site');
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    await user.click(screen.getByRole('button', { name: /create room/i }));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('RoomForm edit', () => {
  it('sends only changed fields and cannot change the folder', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="edit" room={room()} agents={agents} onSubmit={onSubmit} />);
    expect(screen.queryByRole('textbox', { name: /project folder/i })).toBeNull();
    expect(screen.getAllByText('C:\\code\\site').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('radio', { name: /read and edit/i }));
    expect(screen.getByRole('note')).toHaveTextContent(/next turn/i);
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ access: 'edit' }));
  });

  it('allows saving a room left with no agents without choosing any', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="edit" room={room({ agentIds: [] })} agents={agents} onSubmit={onSubmit} />);
    expect(screen.getByText(/this room has no agents/i)).toBeInTheDocument();
    const name = screen.getByLabelText(/room name/i);
    await user.clear(name);
    await user.type(name, 'Renamed');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'Renamed' }));
  });

  it('does not let the last agent be removed', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<RoomForm mode="edit" room={room()} agents={agents} onSubmit={onSubmit} />);
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('confirms deletion', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onDeleted = vi.fn();
    render(<RoomForm mode="edit" room={room()} agents={agents} onSubmit={vi.fn()} onDelete={onDelete} onDeleted={onDeleted} />);
    await user.click(screen.getByRole('button', { name: 'Delete room' }));
    const dialog = screen.getByRole('alertdialog', { name: /delete \u2068website\u2069/i });
    expect(dialog).toHaveTextContent(/files in the project folder are not deleted/i);
    expect(onDelete).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Delete room' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('shows uncommitted_changes in the confirmation', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn().mockRejectedValue(new ApiError(409, 'uncommitted_changes', 'x'));
    render(<RoomForm mode="edit" room={room()} agents={agents} onSubmit={vi.fn()} onDelete={onDelete} />);
    await user.click(screen.getByRole('button', { name: 'Delete room' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete room' }));
    expect(await screen.findByText(/nothing was deleted, because a team copy of the project has changes that are not committed/i)).toBeInTheDocument();
  });

  it('says a team room takes its copy of the project, ignored files included, and keeps the branch', async () => {
    const user = userEvent.setup();
    const team = room({
      team: { parentRoomId: 'p1', goal: 'g', startedBy: { id: 'mock-a', name: 'Mock A' }, leadId: 'mock-a', branch: 'team/x', turnLimit: 8, status: 'finished', summary: null },
    });
    render(<RoomForm mode="edit" room={team} agents={agents} onSubmit={vi.fn()} onDelete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Delete room' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(/team.s own copy of the project is deleted too, including the files Git ignores in that copy, such as \.env or node_modules/);
    expect(dialog).toHaveTextContent(/Your project folder is not touched/);
    expect(dialog).toHaveTextContent(/team branch and the work committed on it are kept/);
  });

  it('says the teams started in a room are deleted with it', async () => {
    const user = userEvent.setup();
    render(<RoomForm mode="edit" room={room()} agents={agents} onSubmit={vi.fn()} onDelete={vi.fn()} teamCount={2} />);
    await user.click(screen.getByRole('button', { name: 'Delete room' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/The 2 teams started here are deleted too, with their own copies of the project, including the files Git ignores/);
  });
});

describe('isAbsolutePath', () => {
  it('accepts Windows, UNC and POSIX absolute paths', () => {
    expect(isAbsolutePath('C:\\code')).toBe(true);
    expect(isAbsolutePath('d:/code')).toBe(true);
    expect(isAbsolutePath('\\\\server\\share\\x')).toBe(true);
    expect(isAbsolutePath('/home/me')).toBe(true);
    expect(isAbsolutePath('code')).toBe(false);
  });
});

describe('RoomForm recall', () => {
  const recallBox = () => screen.queryByRole('checkbox', { name: /let grok bots look this room up/i });

  it('is hidden without a Grok Bot', async () => {
    const user = userEvent.setup();
    render(<RoomForm mode="create" agents={agents} onSubmit={vi.fn()} />);
    expect(recallBox()).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    expect(recallBox()).toBeNull();
  });

  it('appears on, with the warning, as soon as a Grok Bot is chosen, and is not sent without one', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Review');
    await user.click(screen.getByRole('checkbox', { name: /^grok bot/i }));
    const box = recallBox()!;
    expect(box).toBeChecked();
    expect(box).toHaveAccessibleDescription(/any grok bot on your grok account could read this room/i);
    await user.click(screen.getByRole('button', { name: /create room/i }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ name: 'Review', agentIds: ['grokbot'], access: 'read', recall: true }),
    );
  });

  it('saves recall off when creating', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Review');
    await user.click(screen.getByRole('checkbox', { name: /^grok bot/i }));
    await user.click(recallBox()!);
    await user.click(screen.getByRole('button', { name: /create room/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ recall: false })));
  });

  it('omits recall when creating a room without a Grok Bot', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="create" agents={agents} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/room name/i), 'Plain');
    await user.click(screen.getByRole('checkbox', { name: /claude/i }));
    await user.click(screen.getByRole('button', { name: /create room/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('recall');
  });

  it('shows the saved value when a Grok Bot is added to an existing room, and saves a change', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(<RoomForm mode="edit" room={room({ recall: true })} agents={agents} onSubmit={onSubmit} />);
    expect(recallBox()).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: /^grok bot/i }));
    expect(recallBox()).toBeChecked();
    expect(screen.getByText(/any grok bot on your grok account could read/i)).toBeVisible();
    await user.click(recallBox()!);
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ agentIds: ['claude', 'grokbot'], recall: false }));
  });

  it('removing the last Grok Bot hides recall, drops the "still on" note and leaves the saved value alone', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(room());
    render(
      <RoomForm mode="edit" room={room({ agentIds: ['claude', 'grokbot'], recall: true })} agents={agents} onSubmit={onSubmit} />,
    );
    expect(recallBox()).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: /^grok bot/i }));
    expect(recallBox()).toBeNull();
    expect(screen.queryByText(/still look up this room/i)).toBeNull();
    expect(screen.getByText(/no grok bot can look this room up/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ agentIds: ['claude'] }));
  });

  it('shows the saved value (off), not a fresh default, when a Grok Bot is added back', async () => {
    const user = userEvent.setup();
    render(<RoomForm mode="edit" room={room({ agentIds: ['claude'], recall: false })} agents={agents} onSubmit={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: /^grok bot/i }));
    expect(recallBox()).not.toBeChecked();
  });
});
