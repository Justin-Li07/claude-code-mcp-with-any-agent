import { useEffect, useState } from 'react';
import type { Room } from './api/types';
import { Home } from './components/Home';
import { Modal } from './components/Modal';
import { RoomView } from './components/RoomView';
import { Sidebar } from './components/Sidebar';
import { ConnectedAgentsScreen } from './features/agents';
import { RoomForm } from './features/rooms';
import { go, useAppState, useRoute, useServices } from './state/hooks';

type Dialog = { kind: 'new-room' } | { kind: 'room-settings'; room: Room } | null;

export function App() {
  const app = useAppState();
  const { app: ctl } = useServices();
  const route = useRoute();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    const room = route.name === 'room' ? app.rooms.find((r) => r.id === route.roomId) : undefined;
    document.title = room ? `${room.name} · Tessera` : route.name === 'agents' ? 'Agents · Tessera' : 'Tessera';
  }, [route, app.rooms]);

  return (
    <div className={`shell ${navOpen ? 'nav-open' : ''}`}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <button type="button" className="nav-toggle btn btn-ghost btn-sm" aria-expanded={navOpen} aria-controls="sidebar" onClick={() => setNavOpen((o) => !o)}>
        <span aria-hidden="true">☰</span>
        <span className="sr-only">Rooms</span>
      </button>
      <div id="sidebar" className="sidebar-wrap">
        <Sidebar app={app} route={route} onNewRoom={() => setDialog({ kind: 'new-room' })} onNavigate={() => setNavOpen(false)} />
      </div>
      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      <div id="main-content" className="main" tabIndex={-1}>
        {route.name === 'room' ? (
          <RoomView key={route.roomId} roomId={route.roomId} onOpenSettings={(room) => setDialog({ kind: 'room-settings', room })} />
        ) : route.name === 'agents' ? (
          <main className="page page-agents" aria-label="Agents">
            <ConnectedAgentsScreen />
          </main>
        ) : (
          <Home app={app} onNewRoom={() => setDialog({ kind: 'new-room' })} />
        )}
      </div>
      {dialog?.kind === 'new-room' && (
        <Modal title="New room" onClose={() => setDialog(null)} wide>
          <RoomForm
            mode="create"
            agents={app.agents.filter((a) => !a.teamRoomId)}
            onSubmit={(body) => ctl.createRoom(body)}
            onCancel={() => setDialog(null)}
            onSaved={(room) => {
              setDialog(null);
              go({ name: 'room', roomId: (room as Room).id });
            }}
          />
        </Modal>
      )}
      {dialog?.kind === 'room-settings' && (
        <Modal title="Room settings" onClose={() => setDialog(null)} wide>
          <RoomForm
            mode="edit"
            room={app.rooms.find((r) => r.id === dialog.room.id) ?? dialog.room}
            agents={app.agents.filter((a) => !a.teamRoomId)}
            onSubmit={(patch) => ctl.updateRoom(dialog.room.id, patch)}
            onDelete={() => ctl.deleteRoom(dialog.room.id)}
            onCancel={() => setDialog(null)}
            onSaved={() => setDialog(null)}
            onDeleted={() => {
              setDialog(null);
              go({ name: 'home' });
            }}
          />
        </Modal>
      )}
    </div>
  );
}
