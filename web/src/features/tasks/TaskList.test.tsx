import { iso } from '../../test/fakes';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import type { Agent, Task } from '../../api/types';
import { TaskList } from './TaskList';

const agents: Record<string, Agent> = {
  claude: {
    id: 'claude', name: 'Claude', provider: 'claude', model: null, status: 'ready', busyRoomIds: [],
    statusReason: null, instructions: '', webhookHost: null, hasWebhookKey: false, teamRoomId: null,
  },
};
const task = (over: Partial<Task>): Task => ({
  id: 't1', roomId: 'r1', title: 'Write tests', assigneeId: null, status: 'todo', createdAt: '2026-12-01T00:00:00Z', ...over,
});

describe('TaskList', () => {
  it('groups tasks by status and names removed assignees', () => {
    render(
      <TaskList
        tasks={[task({}), task({ id: 't2', title: 'Ship', status: 'done', assigneeId: 'gone' })]}
        agents={agents}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );
    expect(within(screen.getByRole('list', { name: 'To do' })).getByText('Write tests')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Done' })).getByText('Ship')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /assignee of “ship”/i })).toHaveDisplayValue('@gone (removed)');
  });

  it('follows live updates from props', () => {
    const props = { agents, onCreate: vi.fn(), onUpdate: vi.fn() };
    const { rerender } = render(<TaskList tasks={[task({})]} {...props} />);
    rerender(<TaskList tasks={[task({ status: 'doing', assigneeId: 'claude' })]} {...props} />);
    expect(within(screen.getByRole('list', { name: 'Doing' })).getByText('Write tests')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /assignee of/i })).toHaveDisplayValue(iso('Claude'));
  });

  it('changes status and unassigns with null', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(<TaskList tasks={[task({ assigneeId: 'claude' })]} agents={agents} onCreate={vi.fn()} onUpdate={onUpdate} />);
    await user.selectOptions(screen.getByRole('combobox', { name: /status of/i }), 'done');
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('t1', { status: 'done' }));
    await user.selectOptions(screen.getByRole('combobox', { name: /assignee of/i }), '');
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('t1', { assigneeId: null }));
  });

  it('shows an update error on the task', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn().mockRejectedValue(new ApiError(0, 'network', 'x'));
    render(<TaskList tasks={[task({})]} agents={agents} onCreate={vi.fn()} onUpdate={onUpdate} />);
    await user.selectOptions(screen.getByRole('combobox', { name: /status of/i }), 'doing');
    expect(await screen.findByRole('alert')).toHaveTextContent(/cannot reach the hub/i);
  });

  it('adds a task with an assignee and clears the input', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(<TaskList tasks={[]} agents={agents} assignableIds={['claude']} onCreate={onCreate} onUpdate={vi.fn()} />);
    const input = screen.getByLabelText('New task');
    await user.type(input, 'Review PR');
    await user.selectOptions(screen.getByRole('combobox', { name: /assign new task/i }), 'claude');
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('Review PR', 'claude'));
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('asks for a title', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    render(<TaskList tasks={[]} agents={agents} onCreate={onCreate} onUpdate={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByLabelText('New task')).toHaveAccessibleDescription(/what needs doing/i);
  });
});
