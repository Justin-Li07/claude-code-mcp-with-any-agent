import { useEffect, useState } from 'react';
import type { Room } from './api/types';
import { Home } from './components/Home';
import { Modal } from './components/Modal';
import { RoomView } from './components/RoomView';
import { Sidebar } from './components/Sidebar';
import { useAppState, useRoute } from './state/hooks';

type Dialog = { kind: 'new-room' } | { kind: 'room-settings'; room: Room } | null;

export function App() {
  const app = useAppState();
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
          <main className="page">
            <h1>Agents</h1>
            <p className="muted">The agents screen is wired in from src/features/agents.</p>
          </main>
        ) : (
          <Home app={app} onNewRoom={() => setDialog({ kind: 'new-room' })} />
        )}
      </div>
      {dialog?.kind === 'new-room' && (
        <Modal title="New room" onClose={() => setDialog(null)}>
          <p className="muted">The room form is wired in from src/features/rooms.</p>
        </Modal>
      )}
      {dialog?.kind === 'room-settings' && (
        <Modal title={`${dialog.room.name} settings`} onClose={() => setDialog(null)}>
          <p className="muted">The room settings form is wired in from src/features/rooms.</p>
        </Modal>
      )}
    </div>
  );
}
