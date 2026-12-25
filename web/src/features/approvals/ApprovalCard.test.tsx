import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, ApprovalDiff } from '../../api/types';
import { ApiError } from '../../api/client';
import { agent, iso, room } from '../../test/fakes';
import { ApprovalCard, CONFIRM_ARM_MS } from './ApprovalCard';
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
    standing: false,
    coveredBy: null,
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
  it('never shows an ordinary request as standing, even with the standing title (phase 3)', () => {
    const title = "AFK session: push this session's team/... branches";
    const now = new Date().toISOString();
    renderCard(approval({ title, status: 'approved', createdAt: now, decidedAt: now, note: 'Approved at once under the standing approval apr0.' }));
    expect(screen.queryByText('Standing approval')).toBeNull();
    expect(screen.queryByText('Approved in advance')).toBeNull();
    expect(screen.getByRole('heading', { name: /Publish something/ })).toBeInTheDocument();
    expect(screen.getByText('Not enforced', { selector: '.badge' })).toBeInTheDocument();
    expect(screen.getByText(/Your note:/)).toBeInTheDocument();
  });

  it('labels the hub’s standing approval and a push it covered', () => {
    renderCard(approval({ title: 'anything', status: 'approved', standing: true, decidedAt: new Date().toISOString() }));
    expect(screen.getByText('Standing approval')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /team branch pushes approved in advance/ })).toBeInTheDocument();
  });

  it('labels request_approval as Not enforced and explains why', () => {
    renderCard(approval());
    expect(screen.getByText('Not enforced', { selector: '.badge' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('The app cannot check what the agent publishes after you approve');
    expect(screen.getAllByText('Mock A').length).toBeGreaterThan(0);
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
    const box = screen.getByRole('region', { name: `Written by ${iso('Mock A')}` });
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
    expect(screen.getByText('aaaaaaaaaaaa').closest('code')).toHaveAttribute('title', push.commit);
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

describe('ApprovalCard commit line in the history', () => {
  const decided = new Date().toISOString();
  it.each([
    ['pending', 'only this commit is pushed if you approve'],
    ['approved', 'only this commit was pushed'],
    ['rejected', 'not pushed: you rejected it'],
    ['expired', 'not pushed: the request expired before a decision'],
    ['pushing', 'the hub is pushing only this commit now'],
    ['failed', 'approved, but the hub could not confirm the push reached the remote; check the branch there'],
  ] as const)('%s says what happened to the commit', (status, text) => {
    renderCard(approval({ push, status, decidedAt: status === 'pending' ? null : decided }));
    const commit = screen.getByText('aaaaaaaaaaaa').closest('dd')!;
    expect(commit).toHaveTextContent(text);
    if (status !== 'approved') expect(commit).not.toHaveTextContent(/is pushed$|was pushed$/);
    // A failed push makes no claim that nothing was sent: the contract does not promise that.
    if (status === 'failed') expect(commit.textContent).not.toMatch(/not pushed|nothing/i);
  });
});

describe('ApprovalCard push confirmation', () => {
  const remote = 'https://git.example.internal/org/a-long-repository-name.git';
  const branch = 'team/release-notes-0123456789';
  const pushApproval = (over: Partial<Approval> = {}) => approval({ push: { ...push, remote, branch }, ...over });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  it('asks again in the page, repeating the full address and branch, before approving', async () => {
    const u = user();
    const { onDecide } = renderCard(pushApproval());
    await u.click(screen.getByRole('button', { name: 'Approve push' }));
    expect(onDecide).not.toHaveBeenCalled();
    const confirm = screen.getByRole('group', { name: 'Confirm the push' });
    expect(within(confirm).getByText(remote).textContent).toBe(remote);
    expect(within(confirm).getByText(branch).textContent).toBe(branch);
    expect(confirm).toHaveTextContent('aaaaaaaaaaaa');
    expect(screen.getByRole('button', { name: 'Approve push' })).toHaveAttribute('aria-expanded', 'true');
    await wait(CONFIRM_ARM_MS + 50);
    await u.click(within(confirm).getByRole('button', { name: 'Yes, push it' }));
    expect(onDecide).toHaveBeenCalledWith('approve', '');
  });

  it('is quick with the keyboard: Enter opens, focus is on the confirm button, Enter approves; Escape cancels', async () => {
    const u = user();
    const { onDecide } = renderCard(pushApproval());
    screen.getByRole('button', { name: 'Approve push' }).focus();
    await u.keyboard('{Enter}');
    const yes = screen.getByRole('button', { name: 'Yes, push it' });
    expect(yes).toHaveFocus();
    await u.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Confirm the push' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve push' })).toHaveFocus();
    await u.keyboard('{Enter}');
    await wait(CONFIRM_ARM_MS + 50);
    await u.keyboard('{Enter}');
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith('approve', '');
  });

  it('a double click, or a held key, cannot approve', async () => {
    const u = user();
    const { onDecide } = renderCard(pushApproval());
    await u.dblClick(screen.getByRole('button', { name: 'Approve push' }));
    // Still open: the second click neither approved nor closed it.
    const yes = screen.getByRole('button', { name: 'Yes, push it' });
    expect(yes).toHaveAttribute('aria-disabled', 'true');
    // Escape cancels even when focus went back to Approve push with the second click.
    screen.getByRole('button', { name: 'Approve push' }).focus();
    await u.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Confirm the push' })).toBeNull();
    await u.click(screen.getByRole('button', { name: 'Approve push' }));
    // Presses that land right after it opens do nothing, by mouse or key.
    await u.click(screen.getByRole('button', { name: 'Yes, push it' }));
    await u.keyboard('{Enter}');
    expect(onDecide).not.toHaveBeenCalled();
    // The second click of a double click on the confirm button is ignored too.
    await wait(CONFIRM_ARM_MS + 50);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, push it' }), { detail: 2 });
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('closes if the request changes or is settled elsewhere while it is open', async () => {
    const u = user();
    const onDecide = vi.fn().mockResolvedValue(undefined);
    const props = { agent: agent({ id: 'mock-a', name: 'Mock A' }), room: room({ id: 'r1', name: 'Docs' }), onDecide, loadDiff: vi.fn() };
    const { rerender } = render(<ApprovalCard approval={pushApproval()} {...props} />);
    await u.click(screen.getByRole('button', { name: 'Approve push' }));
    expect(screen.getByRole('group', { name: 'Confirm the push' })).toBeInTheDocument();
    // The hub sends the same request with a different branch: the old confirmation must not stand.
    rerender(<ApprovalCard approval={pushApproval({ push: { ...push, remote, branch: 'team/other' } })} {...props} />);
    expect(screen.queryByRole('group', { name: 'Confirm the push' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve push' })).toHaveAttribute('aria-expanded', 'false');
    // Opened again, then rejected in another tab.
    await u.click(screen.getByRole('button', { name: 'Approve push' }));
    expect(screen.getByRole('group', { name: 'Confirm the push' })).toBeInTheDocument();
    rerender(<ApprovalCard approval={pushApproval({ push: { ...push, remote, branch: 'team/other' }, status: 'rejected', decidedAt: new Date().toISOString() })} {...props} />);
    expect(screen.queryByRole('group', { name: 'Confirm the push' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Yes, push it|Approve/ })).toBeNull();
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('a request that is not enforced still approves in one step', async () => {
    const u = user();
    const { onDecide } = renderCard(approval());
    await u.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenCalledWith('approve', '');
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
    expect(bar).toHaveTextContent(`${iso('Mock A')} is waiting for your approval in ${iso('Docs')}.`);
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

describe('ApprovalCard pushing and unconfirmed pushes (v1.21)', () => {
  const decidedAt = new Date().toISOString();

  it('pushing: says Pushing now, has no Approve or Reject, and does not say pushed', () => {
    renderCard(approval({ push, status: 'pushing', decidedAt }));
    expect(screen.getByText('Pushing now', { selector: '.approval-status' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Pushing now.');
    expect(screen.queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.body.textContent).not.toMatch(/was pushed/);
  });

  it('a covered push that is pushing says it was approved in advance', () => {
    renderCard(approval({ push, status: 'pushing', decidedAt, coveredBy: 'apr_s', note: "Approved in advance by the AFK session's standing approval apr_s" }));
    expect(screen.getByRole('status')).toHaveTextContent('You approved in advance');
    expect(screen.getByText('Approved in advance', { selector: '.badge' })).toBeInTheDocument();
  });

  it('failed: says the hub could not confirm the push, shows the reason apart from the note, never says not pushed', () => {
    renderCard(approval({ push, status: 'failed', decidedAt, note: 'go ahead\n\nPush not confirmed: the remote did not answer' }));
    expect(screen.getByText('Push not confirmed', { selector: '.approval-status' })).toBeInTheDocument();
    expect(screen.getByText('The hub could not confirm the push.')).toBeInTheDocument();
    const reason = screen.getByText('Reason from the hub:', { exact: false }).closest('p')!;
    expect(reason).toHaveTextContent('Reason from the hub: the remote did not answer');
    expect(screen.getByText('Your note:', { exact: false }).closest('p')).toHaveTextContent('Your note: go ahead');
    expect(document.body.textContent).not.toMatch(/not pushed|was not pushed|nothing was/i);
  });

  it('failed with only the hub reason, as for a standing push the hub could not confirm', () => {
    renderCard(approval({ push, status: 'failed', decidedAt, coveredBy: 'apr_s', note: "Approved in advance by the AFK session's standing approval apr_s\n\nPush failed: rejected by the remote" }));
    expect(screen.getByText(/^From the hub:/).closest('p')).toHaveTextContent('standing approval apr_s');
    expect(screen.getByText('Reason from the hub:', { exact: false }).closest('p')).toHaveTextContent('rejected by the remote');
  });
});

describe('ApprovalCard hostile hub-passed text', () => {
  const RLO = '\u202E';
  it('shows control, direction and zero-width characters as tokens in titles, branches, paths, names and notes', () => {
    const hostilePush = { remote: 'https://github.com/o/r.git', branch: `team/x${RLO}gpj.exe`, commit: 'c'.repeat(40), files: [`src/${RLO}txt.sh`, 'a\u200Bb.ts', 'line\nbreak.ts'] };
    render(
      <ApprovalCard
        approval={approval({ push: hostilePush, title: `Push${RLO} now\u2066`, details: 'line one\nline two\u2067', status: 'failed', decidedAt: new Date().toISOString(), note: `ok\n\nPush failed: ${RLO}reason` })}
        agent={agent({ id: 'mock-a', name: `Eve${RLO}` })}
        room={room({ id: 'r1', name: `Room\u200F` })}
        onDecide={vi.fn()}
        loadDiff={vi.fn()}
      />,
    );
    // The app's own isolation (FSI … PDI, in plain strings) is the only direction control left.
    const text = document.body.textContent!.replace(/\u2068([^\u2066-\u2069]*)\u2069/g, '$1');
    expect(text).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/);
    expect(text).toContain('team/x[U+202E]gpj.exe');
    expect(text).toContain('src/[U+202E]txt.sh');
    expect(text).toContain('a[U+200B]b.ts');
    expect(text).toContain('line[U+000A]break.ts');
    expect(text).toContain('Push[U+202E] now[U+2066]');
    expect(text).toContain('line one\nline two[U+2067]');
    expect(text).toContain('Eve[U+202E]');
    expect(text).toContain('Room[U+200F]');
    expect(text).toContain('[U+202E]reason');
    // Each piece is isolated.
    for (const s of ['team/x[U+202E]gpj.exe', 'Eve[U+202E]', 'Push[U+202E] now[U+2066]']) {
      expect(screen.getAllByText((_, el) => el?.tagName === 'BDI' && el.textContent === s).length).toBeGreaterThan(0);
    }
    // Attributes are isolated and revealed too.
    expect(screen.getByRole('region', { name: `Written by ${'\u2068'}Eve[U+202E]${'\u2069'}` })).toBeInTheDocument();
  });

  it('sends the decision note exactly as typed', async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    renderCard(approval(), onDecide);
    const note = `fine${'\u202E'} by me`;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: note } });
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenCalledWith('approve', note);
  });
});

describe('v1.25 additions', () => {
  it('a push stopped by Stop shows the hub’s own Not pushed reason, without the could-not-confirm warning', () => {
    renderCard(approval({ push, status: 'failed', decidedAt: new Date().toISOString(), coveredBy: 'apr_s', note: "Approved in advance by the AFK session's standing approval apr_s\n\nNot pushed: the AFK session ended before the push started, so its standing approval no longer covered it. Nothing was sent." }));
    expect(screen.getByText('Not pushed, says the hub', { selector: '.approval-status' })).toBeInTheDocument();
    expect(screen.queryByText('The hub could not confirm the push.')).toBeNull();
    expect(screen.getByText('Reason from the hub:', { exact: false }).closest('p')).toHaveTextContent('Nothing was sent.');
  });

  it('the diff shows hidden characters in paths and file contents', () => {
    render(<DiffView diff={diff({ files: [{ path: 'a\u202Eb.ts', oldPath: null, status: 'added', additions: 1, deletions: 0, binary: false }], patch: '+const ok = "x\u200By";\n+\tindented\n' })} />);
    const text = document.body.textContent!;
    expect(text).toContain('a[U+202E]b.ts');
    expect(text).toContain('+const ok = "x[U+200B]y";');
    expect(text).toContain('+\tindented');
  });
});
