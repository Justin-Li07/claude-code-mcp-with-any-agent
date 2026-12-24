import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { agent } from '../test/fakes';
import { Composer } from './Composer';

const agents = [
  agent({ id: 'claude', name: 'Claude', provider: 'claude' }),
  agent({ id: 'code-reviewer', name: 'Reviewer', provider: 'gpt' }),
  agent({ id: 'scout', name: 'Scout', provider: 'grokbot' }),
];

function setup(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn().mockResolvedValue(undefined);
  render(<Composer agents={agents} running={false} waitingGrokBots={[]} onSend={onSend} onStop={onStop} {...props} />);
  return { onSend, onStop, box: screen.getByRole('combobox', { name: 'Message' }) as HTMLTextAreaElement };
}

describe('Composer mentions', () => {
  it('opens autocomplete on @ and shows each agent id', async () => {
    const { box } = setup();
    await userEvent.type(box, '@');
    const opts = screen.getAllByRole('option');
    expect(opts.map((o) => o.textContent)).toEqual([
      expect.stringContaining('@claude'),
      expect.stringContaining('@code-reviewer'),
      expect.stringContaining('@scout'),
      expect.stringContaining('@all'),
    ]);
    expect(box).toHaveAttribute('aria-expanded', 'true');
  });

  it('inserts the agent id, not the name, with Enter', async () => {
    const { box, onSend } = setup();
    await userEvent.type(box, 'hey @rev');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await userEvent.keyboard('{Enter}');
    expect(box.value).toBe('hey @code-reviewer ');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('moves through options with the arrow keys and picks with Tab', async () => {
    const { box } = setup();
    await userEvent.type(box, '@');
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Tab}');
    expect(box.value).toBe('@scout ');
  });

  it('Escape closes the menu without changing the text', async () => {
    const { box } = setup();
    await userEvent.type(box, '@cl');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box.value).toBe('@cl');
  });

  it('picks with the mouse', async () => {
    const { box } = setup();
    await userEvent.type(box, 'ask @');
    await userEvent.click(screen.getByText('@claude'));
    expect(box.value).toBe('ask @claude ');
  });

  it('does not open inside code', async () => {
    const { box } = setup();
    await userEvent.type(box, '`@');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('Composer sending and stopping', () => {
  it('sends on Enter, keeps Shift+Enter for new lines, and clears', async () => {
    const { box, onSend } = setup();
    await userEvent.type(box, 'line one{Shift>}{Enter}{/Shift}line two');
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('line one\nline two');
    expect(box.value).toBe('');
  });

  it('does not send blank text', async () => {
    const { box, onSend } = setup();
    await userEvent.type(box, '   {Enter}');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it('shows Stop only while running and calls onStop', async () => {
    const { onStop } = setup({ running: true });
    await userEvent.click(screen.getByRole('button', { name: /stop/i }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('has no Stop button when idle', () => {
    setup();
    expect(screen.queryByRole('button', { name: /stop/i })).toBeNull();
  });

  it('warns next to Stop that a Grok Bot cannot be cancelled in the cloud', () => {
    setup({ running: true, waitingGrokBots: [agents[2]] });
    const stop = screen.getByRole('button', { name: /stop/i });
    const note = document.getElementById(stop.getAttribute('aria-describedby')!);
    expect(note?.textContent).toMatch(/discards the reply from Scout/);
    expect(note?.textContent).toMatch(/cannot cancel work already running in Grok/);
  });

  it('shows the reason if Stop fails', async () => {
    setup({ running: true, onStop: vi.fn().mockRejectedValue(new Error('hub down')) });
    await userEvent.click(screen.getByRole('button', { name: /stop/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not stop: hub down');
  });
});
