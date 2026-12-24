import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SignedOutScreen } from './SignedOut';

describe('SignedOutScreen', () => {
  it('explains how to open a new link', () => {
    render(<SignedOutScreen failed={null} onCheckAgain={vi.fn().mockResolvedValue(undefined)} />);
    expect(screen.getByRole('heading', { name: 'You are signed out' })).toBeInTheDocument();
    expect(screen.getByText('Start app.cmd')).toBeInTheDocument();
    expect(screen.getByText(/already running, it keeps running and opens this page again. The window that opens offers a new sign-in link: type the word it shows there/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says a used or expired link did not work, without saying which', () => {
    render(<SignedOutScreen failed="invalid_code" onCheckAgain={vi.fn().mockResolvedValue(undefined)} />);
    expect(screen.getByRole('alert')).toHaveTextContent('used already or be too old');
  });

  it('checks again on request and when the tab gets focus', async () => {
    const check = vi.fn().mockResolvedValue(undefined);
    render(<SignedOutScreen failed={null} onCheckAgain={check} />);
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(check).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Still signed out.')).toBeInTheDocument();
    window.dispatchEvent(new Event('focus'));
    expect(check).toHaveBeenCalledTimes(2);
  });
});
