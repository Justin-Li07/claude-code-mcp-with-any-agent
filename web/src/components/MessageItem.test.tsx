import { act, render, screen } from '@testing-library/react';
import { agent, msg } from '../test/fakes';
import { MessageItem } from './MessageItem';

const wrap = (ui: React.ReactElement) => render(<ul>{ui}</ul>);

describe('MessageItem', () => {
  it('shows the reason for a failed message from error', () => {
    wrap(<MessageItem message={msg({ status: 'failed', error: 'Gemini CLI is not installed' })} agent={agent({ id: 'mock-a' })} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Gemini CLI is not installed');
  });

  it('shows a fallback when a failed message has no error', () => {
    wrap(<MessageItem message={msg({ status: 'failed', error: null })} />);
    expect(screen.getByRole('note')).toHaveTextContent(/unknown reason/);
  });

  it('marks stopped messages and keeps partial text', () => {
    wrap(<MessageItem message={msg({ status: 'stopped', text: 'half an ans' })} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('half an ans')).toBeInTheDocument();
  });

  it('a turn the hub ended for a merge (contract v1.30) reads as stopped, not failed', () => {
    const { container } = wrap(<MessageItem message={msg({ status: 'stopped', text: '' })} agent={agent({ id: 'mock-a' })} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('Stopped before replying.')).toBeInTheDocument();
    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
    expect(container.querySelector('[data-status="failed"]')).toBeNull();
  });

  it('shows the author id people type after @', () => {
    wrap(<MessageItem message={msg({ author: { kind: 'agent', id: 'code-reviewer', name: 'Reviewer' }, text: 'ok' })} />);
    expect(screen.getByText('@code-reviewer')).toBeInTheDocument();
  });

  it('shows a thinking indicator while a normal agent streams with no text', () => {
    wrap(<MessageItem message={msg({ status: 'streaming', text: '' })} agent={agent({ id: 'mock-a', name: 'Mock A' })} />);
    expect(screen.getByRole('status', { name: /thinking/ })).toBeInTheDocument();
  });

  describe('Grok Bot waiting state', () => {
    afterEach(() => vi.useRealTimers());
    it('shows a clear, ticking wait that does not time out early', () => {
      vi.useFakeTimers();
      const start = new Date('2026-12-24T10:00:00.000Z');
      vi.setSystemTime(start);
      const bot = agent({ id: 'scout', name: 'Scout', provider: 'grokbot' });
      const m = msg({ status: 'streaming', text: '', author: { kind: 'agent', id: 'scout', name: 'Scout' }, createdAt: start.toISOString() });
      const { rerender } = wrap(<MessageItem message={m} agent={bot} />);
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent(/Working in Grok.s cloud/);
      expect(status).toHaveTextContent(/arrives all at once/);
      expect(status).toHaveTextContent('Waiting 0s');
      act(() => vi.advanceTimersByTime(9 * 60 * 1000 + 30_000));
      expect(screen.getByRole('status')).toHaveTextContent('Waiting 9m 30s');
      expect(screen.queryByText('Failed')).toBeNull();
      // The reply arrives all at once.
      rerender(
        <ul>
          <MessageItem message={{ ...m, status: 'complete', text: 'Here is my review.' }} agent={bot} />
        </ul>,
      );
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getByText('Here is my review.')).toBeInTheDocument();
    });

    it('shows the failure reason when the hub gives up after 10 minutes', () => {
      const bot = agent({ id: 'scout', provider: 'grokbot' });
      wrap(<MessageItem message={msg({ status: 'failed', error: 'No reply within 10 minutes', author: { kind: 'agent', id: 'scout', name: 'Scout' } })} agent={bot} />);
      expect(screen.getByRole('note')).toHaveTextContent('No reply within 10 minutes');
    });
  });

  it('renders system messages without an avatar', () => {
    wrap(<MessageItem message={msg({ author: { kind: 'system', id: null, name: 'System' }, text: 'Paused after 8 turns' })} />);
    expect(screen.getByText('Paused after 8 turns')).toBeInTheDocument();
  });
});
