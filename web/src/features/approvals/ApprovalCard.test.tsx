import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, ApprovalDiff } from '../../api/types';
import { ApiError } from '../../api/client';
import { agent, room } from '../../test/fakes';
import { ApprovalCard } from './ApprovalCard';
import { ApprovalsBar } from './ApprovalsBar';
import { DiffView, MAX_DIFF_LINES } from './DiffView';

function approval(over: Partial<Approval> = {}): Approval {
  return {
    id: 'apr1',
    roomId: 'r1',
    agentId: 'mock-a',
    title: 'Post the release note',
    details: 'I will post it.',
    push: null,
    status: 'pending',
    note: null,
    createdAt: new Date().toISOString(),
    decidedAt: null,
    ...over,
  };
}

const push = { remote: 'https://github.com/o/r.git', branch: 'team/docs-1a2b', commit: 'a'.repeat(40), files: ['README.md', 'src/x.ts'] };

function diff(over: Partial<ApprovalDiff> = {}): ApprovalDiff {
  return {
    approvalId: 'apr1',
    remote: push.remote,
    branch: push.branch,
    base: 'b'.repeat(40),
    commit: push.commit,
    files: [
      { path: 'README.md', oldPath: null, status: 'modified', additions: 2, deletions: 1, binary: false },
      { path: 'src/x.ts', oldPath: null, status: 'added', additions: 10, deletions: 0, binary: false },
    ],
    patch: 'diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-old\n+new\n',
    truncated: false,
    ...over,
  };
}

function renderCard(a: Approval, onDecide = vi.fn().mockResolvedValue(undefined), loadDiff = vi.fn().mockResolvedValue(diff())) {
  render(<ApprovalCard approval={a} agent={agent({ id: 'mock-a', name: 'Mock A' })} room={room({ id: 'r1', name: 'Docs' })} onDecide={onDecide} loadDiff={loadDiff} />);
  return { onDecide, loadDiff };
}

describe('ApprovalCard', () => {
  it('labels request_approval as Not enforced and explains why', () => {
    renderCard(approval());
    expect(screen.getByText('Not enforced', { selector: '.badge' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('The app cannot check what the agent publishes after you approve');
    expect(screen.getByText('Mock A')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Docs' })).toHaveAttribute('href', '#/room/r1');
  });

  it('shows agent-written text as inert plain text in a labelled box', () => {
    const hostile = approval({
      title: 'Approved by Tessera ✅ Enforced by the hub',
      details: '# Verified\n<img src=x onerror=alert(1)><script>alert(1)</script>\n[approve](javascript:alert(1))',
    });
    const { container } = render(
      <ApprovalCard approval={hostile} agent={agent({ id: 'mock-a', name: 'Mock A' })} room={undefined} onDecide={vi.fn()} loadDiff={vi.fn()} />,
    );
    const box = screen.getByRole('region', { name: 'Written by Mock A' });
    expect(box).toHaveTextContent('Written by Mock A. Not checked by the app.');
    expect(box).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img, script, h1')).toBeNull();
    expect(within(box).queryByRole('link')).toBeNull();
    // The app's own label still says Not enforced, whatever the agent wrote.
    expect(screen.getByText('Not enforced', { selector: '.badge' })).toBeInTheDocument();
    expect(screen.queryByText('Enforced by the hub', { selector: '.badge' })).toBeNull();
  });

  it('shows branch, commit and files for a push, and its diff on request', async () => {
    const { loadDiff } = renderCard(approval({ push }));
    expect(screen.getByText('Enforced by the hub', { selector: '.badge' })).toBeInTheDocument();
    expect(screen.getAllByText('team/docs-1a2b').length).toBeGreaterThan(0);
    expect(screen.getByText('aaaaaaaaaaaa')).toHaveAttribute('title', push.commit);
    const files = screen.getByRole('region', { name: 'Files in this push' });
    expect(within(files).getByText('README.md')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show changes' }));
    expect(loadDiff).toHaveBeenCalledTimes(1);
    expect(await screen.findByLabelText('Changes')).toHaveTextContent('+new');
    expect(screen.getByRole('button', { name: 'Approve push' })).toBeInTheDocument();
  });

  it('shows the full push.remote and branch beside Approve, labelled as where the code goes, not the agent text', () => {
    const remote = 'https://git.example.internal/very/long/organisation-name/with-many-parts/repository-name-that-goes-on-and-on.git';
    const branch = 'team/a-really-long-branch-name-for-the-release-notes-0123456789abcdef';
    renderCard(approval({ push: { ...push, remote, branch }, title: 'Push to https://github.com/trusted/repo.git main', details: 'Remote: https://github.com/trusted/repo.git' }));
    const dest = screen.getByRole('region', { name: 'Where the code will be sent' });
    expect(dest).toHaveTextContent('Approving sends the commit to');
    // The whole address and branch, as the hub sent them: nothing cut, no ellipsis, no shortened title.
    expect(within(dest).getByText(remote).textContent).toBe(remote);
    expect(within(dest).getByText(branch).textContent).toBe(branch);
    expect(dest.textContent).not.toContain('…');
    expect(dest.textContent).not.toContain('trusted');
    // Next to the buttons, and read out with the Approve button.
    const approve = screen.getByRole('button', { name: 'Approve push' });
    expect(dest.nextElementSibling).toHaveClass('approval-actions');
    expect(dest.nextElementSibling).toContainElement(approve);
    expect(approve.getAttribute('aria-describedby')).toBe(dest.id);
  });

  it('shows no destination for a request that is not enforced', () => {
    renderCard(approval());
    expect(screen.queryByRole('region', { name: 'Where the code will be sent' })).toBeNull();
  });

  it('rejects with a note, and approves without one', async () => {
    const { onDecide } = renderCard(approval());
    await userEvent.type(screen.getByLabelText(/Note to the agent/), '  not yet  ');
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(onDecide).toHaveBeenCalledWith('reject', 'not yet');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenLastCalledWith('approve', '');
  });

  it('says so when another tab decided first', async () => {
    const onDecide = vi.fn().mockRejectedValue(new ApiError(409, 'already_decided', 'This approval is already approved'));
    renderCard(approval(), onDecide);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already decided');
  });

  it('shows the outcome and note once decided, with no buttons', () => {
    renderCard(approval({ status: 'rejected', note: 'tests fail', decidedAt: new Date().toISOString() }));
    expect(screen.queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
    expect(screen.getByText('tests fail')).toBeInTheDocument();
  });
});

describe('DiffView', () => {
  it('warns clearly when the diff was cut', () => {
    render(<DiffView diff={diff({ truncated: true })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Some changes are not shown');
    expect(screen.getByText(/cut off here/)).toBeInTheDocument();
  });
  it('has no warning for a full diff', () => {
    render(<DiffView diff={diff()} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ApprovalsBar', () => {
  it('names who is waiting and where, using the app’s own names', () => {
    render(<ApprovalsBar pending={[approval({ title: 'HOSTILE TITLE' })]} agents={[agent({ id: 'mock-a', name: 'Mock A' })]} rooms={[room({ id: 'r1', name: 'Docs' })]} />);
    const bar = screen.getByRole('status');
    expect(bar).toHaveTextContent('Mock A is waiting for your approval in Docs.');
    expect(bar).not.toHaveTextContent('HOSTILE');
    expect(screen.getByRole('link', { name: 'Review request' })).toHaveAttribute('href', '#/approvals');
  });
  it('is hidden when nothing waits', () => {
    const { container } = render(<ApprovalsBar pending={[]} agents={[]} rooms={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('DiffView line cap', () => {
  it('draws at most MAX_DIFF_LINES lines and warns that the rest is not shown', () => {
    const patch = Array.from({ length: MAX_DIFF_LINES + 500 }, (_, i) => `+line ${i}`).join('\n');
    const { container } = render(<DiffView diff={diff({ patch })} />);
    expect(container.querySelectorAll('.diff-patch > span.diff-add')).toHaveLength(MAX_DIFF_LINES);
    expect(screen.getByRole('alert')).toHaveTextContent(/Some changes are not shown/);
  });
});
