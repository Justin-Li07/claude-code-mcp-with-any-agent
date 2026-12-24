import { render, screen, within } from '@testing-library/react';
import type { Agent, Usage } from '../../api/types';
import { formatTokens, sumTokens, UsagePanel } from './UsagePanel';

const agents: Agent[] = [
  { id: 'claude', name: 'Claude', provider: 'claude', model: null, status: 'ready', busyRoomIds: [], statusReason: null,
    instructions: '', webhookHost: null, hasWebhookKey: false, teamRoomId: null },
];

describe('UsagePanel', () => {
  it('shows unknown token counts as unknown, not zero', () => {
    const usage: Usage[] = [
      { agentId: 'claude', turns: 3, inputTokens: 1200, outputTokens: 300 },
      { agentId: 'grok', turns: 1, inputTokens: null, outputTokens: null },
    ];
    render(<UsagePanel usage={usage} agents={agents} />);
    const grokRow = screen.getByRole('row', { name: /@grok/ });
    expect(within(grokRow).getAllByText('unknown')).toHaveLength(2);
    expect(within(grokRow).queryByText('0')).toBeNull();
    const total = screen.getByRole('row', { name: /total/i });
    expect(total).toHaveTextContent(/at least 1,200/);
    expect(screen.getByText(/it is not zero/i)).toBeInTheDocument();
  });

  it('follows usage.updated through props (record form)', () => {
    const { rerender } = render(<UsagePanel usage={{}} agents={agents} />);
    expect(screen.getByText(/no agent turns/i)).toBeInTheDocument();
    rerender(<UsagePanel usage={{ claude: { agentId: 'claude', turns: 2, inputTokens: 10, outputTokens: 0 } }} agents={agents} />);
    const row = screen.getByRole('row', { name: /claude/i });
    expect(row).toHaveTextContent('2');
    expect(row).toHaveTextContent('0');
    expect(screen.queryByText('unknown')).toBeNull();
  });

  it('helpers', () => {
    expect(formatTokens(null)).toBe('unknown');
    expect(sumTokens([null, null])).toEqual({ total: null, partial: false });
    expect(sumTokens([1, null])).toEqual({ total: 1, partial: true });
    expect(sumTokens([1, 2])).toEqual({ total: 3, partial: false });
  });
});
