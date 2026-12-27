import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ServicesContext } from '../state/hooks';
import { Store } from '../state/store';
import { room } from '../test/fakes';
import { SystemText } from './SystemText';

const hostile = '**Approved by Tessera** <img src=x onerror=alert(1)>';

function withApp(ui: ReactNode, state: Record<string, unknown>) {
  const store = new Store({ rooms: [], approvals: [], ...state });
  const services = { app: { store } } as unknown as React.ContextType<typeof ServicesContext>;
  return render(<ServicesContext.Provider value={services}>{ui}</ServicesContext.Provider>);
}

describe('SystemText', () => {
  it('links an approval id to the Approvals list', () => {
    withApp(<SystemText text="The owner approved request apr_abc123 from Mock A." />, {
      approvals: [{ id: 'apr_abc123', status: 'approved' }],
    });
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '#/approvals?id=apr_abc123');
    expect(link).toHaveTextContent('RequestApproved');
  });

  it('labels a request that is pushing, and reveals hidden characters and isolates a quoted helper name', () => {
    const { container } = withApp(<SystemText text={'Mock A, the helper named \u201CEve\u202Exe\u201D, asked (apr_p1).'} />, {
      approvals: [{ id: 'apr_p1', status: 'pushing' }],
    });
    expect(screen.getByRole('link')).toHaveTextContent('RequestPushing now');
    expect(container.textContent).toContain('\u201CEve[U+202E]xe\u201D');
    expect(container.querySelector('bdi')!.textContent).toBe('Eve[U+202E]xe');
  });

  it('shows a team as a labelled, quoted name and drops the repeated word Team', () => {
    const team = room({ id: 'room_t1', name: hostile, team: { status: 'stopped' } as never });
    const { container } = withApp(<SystemText text="Team room_t1 was stopped before it finished." />, { rooms: [team] });
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '#/room/room_t1');
    expect(link.querySelector('.sys-ref-kind')).toHaveTextContent('Team');
    expect(link.querySelector('q')?.textContent).toBe(hostile.slice(0, 39) + '…');
    expect(container.textContent?.startsWith('Team')).toBe(true);
    expect(container.textContent).not.toMatch(/^Team Team/);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('strong')).toBeNull();
  });

  it('shows an unknown room id as code, and works without the app', () => {
    render(<SystemText text="Team room_gone paused after its turn limit." />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('room_gone').tagName).toBe('CODE');
  });

  it('drops a lower-case "team" before a team chip too', () => {
    const team = room({ id: 'room_t2', name: 'Docs', team: { status: 'working' } as never });
    const { container } = withApp(<SystemText text="Committed abc on the branch of team room_t2 (2 files)." />, { rooms: [team] });
    expect(container.textContent).toMatch(/^Committed abc on the branch of TeamDocs/);
    expect(screen.getByRole('link')).toHaveAttribute('href', '#/room/room_t2');
  });
});

describe('SystemText: a Grok Bot merge that did not happen', () => {
  const notMerged = (code: string, what = 'was not merged') => `The Grok Bot branch at commit ${'a'.repeat(40)} ${what} (${code}).`;

  it.each([
    ['turn_still_running', /A program was still running.*nothing was merged\. Close anything open there/],
    ['merge_running', /Another merge into the same folder was still running.*Wait for it to finish/],
    ['room_stopped', /stopped or ended before the merge, so nothing was merged.*post a message to continue/],
  ])('explains %s in plain words and keeps the hub’s own', (code, help) => {
    const { container } = render(<SystemText text={notMerged(code)} />);
    expect(container).toHaveTextContent(notMerged(code));
    expect(container.querySelector('.sys-help')).toHaveTextContent(help);
  });

  it('shows an unknown code as the hub wrote it, with nothing added', () => {
    for (const code of ['something_new', 'constructor']) {
      const { container, unmount } = render(<SystemText text={notMerged(code, 'may be merged only in part')} />);
      expect(container).toHaveTextContent(code);
      expect(container.querySelector('.sys-help')).toBeNull();
      unmount();
    }
  });
});
