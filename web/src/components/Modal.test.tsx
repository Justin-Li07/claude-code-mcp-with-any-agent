import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { Room } from '../api/types';
import { RoomForm } from '../features/rooms/RoomForm';
import { room } from '../test/fakes';
import { Modal } from './Modal';

function changeRoute(hash: string) {
  act(() => {
    window.location.hash = hash;
    // jsdom fires hashchange later; send it now so the test does not wait.
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

/** Room settings as the app opens them: a dialog over the room, closed by its own state. */
function SettingsHarness({ r, onSubmit }: { r: Room; onSubmit: (patch: unknown) => Promise<Room> }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <Modal title="Room settings" onClose={() => setOpen(false)} wide>
      <RoomForm mode="edit" room={r} agents={[]} onSubmit={onSubmit} onCancel={() => setOpen(false)} onSaved={() => setOpen(false)} />
    </Modal>
  ) : (
    <p>closed</p>
  );
}

describe('Modal and navigation', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('closes when the route changes, and unsaved edits in room settings are not saved', async () => {
    window.location.hash = '#/room/r1';
    const onSubmit = vi.fn().mockResolvedValue(room({ id: 'r1' }));
    render(<SettingsHarness r={room({ id: 'r1', name: 'Docs' })} onSubmit={onSubmit} />);
    const name = screen.getByRole('textbox', { name: /name/i });
    await userEvent.clear(name);
    await userEvent.type(name, 'Renamed but not saved');
    changeRoute('#/agents');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('closed')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('closes any dialog on a route change, such as Back to another room', () => {
    const onClose = vi.fn();
    render(
      <Modal title="Notices" onClose={onClose}>
        <a href="#/room/r2">Other room</a>
      </Modal>,
    );
    changeRoute('#/room/r2');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stops listening once closed', () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <Modal title="Notices" onClose={onClose}>
        <p>x</p>
      </Modal>,
    );
    unmount();
    changeRoute('#/approvals');
    expect(onClose).not.toHaveBeenCalled();
  });
});
