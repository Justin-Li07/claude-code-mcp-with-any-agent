import { useCallback, useEffect, useState } from 'react';
import type { Room } from './api/types';
import { Home } from './components/Home';
import { Modal } from './components/Modal';
import { RoomView } from './components/RoomView';
import { Sidebar } from './components/Sidebar';
import { ConnectedAgentsScreen } from './features/agents';
import { RoomForm } from './features/rooms';
import { ApprovalsBar, ApprovalsScreen } from './features/approvals';
import { NoticeToasts } from './features/notices';
import { useDesktopNotifications } from './features/notifications';
import { SignedOutScreen, SigningInScreen, signInFailedText } from './features/signin';
import { pendingApprovals } from './state/appController';
import { go, useAppState, useRoute, useServices } from './state/hooks';
import { isolateName } from './lib/safeText';

type Dialog = { kind: 'new-room' } | { kind: 'room-settings'; room: Room } | null;

export function App() {
  const app = useAppState();
  const { app: ctl } = useServices();
  const route = useRoute();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [navOpen, setNavOpen] = useState(false);

  useDesktopNotifications();

  const pending = pendingApprovals(app);
  // Stable, so the memoised room view does not re-render for every app-wide change.
  const openRoomSettings = useCallback((room: Room) => setDialog({ kind: 'room-settings', room }), []);

  useEffect(() => {
    const room = route.name === 'room' ? app.rooms.find((r) => r.id === route.roomId) : undefined;
    const page = room ? `${isolateName(room.name)} · Tessera` : route.name === 'agents' ? 'Agents · Tessera' : route.name === 'approvals' ? 'Approvals · Tessera' : 'Tessera';
    // The count in the tab title makes a waiting approval visible even from another tab.
    document.title = (pending.length ? `(${pending.length}) Approval needed · ` : '') + page;
  }, [route, app.rooms, pending.length]);

  if (app.auth === 'signedOut') return <SignedOutScreen failed={app.signInFailed} onCheckAgain={() => ctl.recheck()} />;
  if (app.auth === 'signingIn') return <SigningInScreen />;
  const failedLink = signInFailedText(app.signInFailed);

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
        <Sidebar app={app} route={route} onNewRoom={() => setDialog({ kind: 'new-room' })} onNavigate={() => setNavOpen(false)} onSignOut={() => ctl.signOut()} />
      </div>
      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      <div id="main-content" className="main" tabIndex={-1}>
        {route.name !== 'approvals' && (
          <ApprovalsBar pending={pending} agents={app.agents} rooms={app.rooms} roomId={route.name === 'room' ? route.roomId : undefined} />
        )}
        {failedLink && (
          <div className="banner banner-warn app-banner" role="alert">
            <span>{failedLink} This browser was already signed in, so nothing changed.</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => ctl.dismissSignInFailed()} aria-label="Dismiss">
              ✕
            </button>
          </div>
        )}
        {route.name === 'room' ? (
          <RoomView key={route.roomId} roomId={route.roomId} onOpenSettings={openRoomSettings} />
        ) : route.name === 'approvals' ? (
          <ApprovalsScreen focus={route.focus} />
        ) : route.name === 'agents' ? (
          <main className="page page-agents" aria-label="Agents">
            <ConnectedAgentsScreen />
          </main>
        ) : (
          <Home app={app} onNewRoom={() => setDialog({ kind: 'new-room' })} />
        )}
      </div>
      <NoticeToasts notices={app.notices} ready={app.auth === 'signedIn'} />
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
            teamCount={app.rooms.filter((r) => r.team?.parentRoomId === dialog.room.id).length}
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
