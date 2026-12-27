import { useMemo, useState } from 'react';
import type { Room } from '../api/types';
import { buildRoomGroups, type RoomNode } from '../lib/roomTree';
import { pendingApprovals, runningAfk, type AppState } from '../state/appController';
import { elapsedOf, formatElapsed } from '../state/afk';
import { useNow } from '../features/afk/parts';
import { NoticesButton } from '../features/notices';
import { isTeamActive, isTeamEnded, TEAM_STATUS_LABEL, TEAM_STATUS_SHORT } from '../state/teams';
import { go, type Route } from '../state/hooks';
import { Wordmark } from './Logo';
import { SidebarMarks } from '../features/slots';
import { SafeName } from '../lib/safeText';

interface Props {
  app: AppState;
  route: Route;
  onNewRoom: () => void;
  onNavigate?: () => void;
  onSignOut?: () => Promise<void>;
}

export function Sidebar({ app, route, onNewRoom, onNavigate, onSignOut }: Props) {
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [teamsOpen, setTeamsOpen] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => buildRoomGroups(app.rooms, search), [app.rooms, search]);
  const activeId = route.name === 'room' ? route.roomId : null;
  const pending = pendingApprovals(app).length;
  const busyRooms = useMemo(() => new Set(app.agents.flatMap((a) => a.busyRoomIds ?? [])), [app.agents]);

  const open = (r: Room) => {
    go({ name: 'room', roomId: r.id });
    onNavigate?.();
  };

  const renderTeam = (t: Room) => {
    const status = t.team!.status;
    return (
      <li key={t.id}>
        <a
          href={`#/room/${encodeURIComponent(t.id)}`}
          className={`room-link team-link ${activeId === t.id ? 'active' : ''} ${isTeamEnded(status) ? 'team-ended' : ''}`}
          aria-current={activeId === t.id ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            open(t);
          }}
        >
          <span className="team-tag" aria-hidden="true">
            Team
          </span>
          <span className="room-link-name">
            <span className="sr-only">Team named </span>
            <SafeName text={t.name} />
          </span>
          <span className={`team-status team-status-${status}`} title={TEAM_STATUS_LABEL[status]}>
            {TEAM_STATUS_SHORT[status]}
          </span>
          <SidebarMarks room={t} />
          {busyRooms.has(t.id) && <span className="room-busy" title="Agents working" aria-label="agents working" />}
        </a>
      </li>
    );
  };

  const renderNode = (n: RoomNode) => {
    const teams = n.children.map((c) => c.room);
    const active = teams.filter((t) => isTeamActive(t.team!.status)).length;
    const count = (st: string) => teams.filter((t) => t.team!.status === st).length;
    const working = count('working');
    const waiting = count('waiting');
    const paused = count('paused');
    const needsYou = paused > 0;
    const containsActive = teams.some((t) => t.id === activeId);
    // Open by default while a team still runs or is the open room; ended teams stay folded away.
    const teamsShown = search ? true : (teamsOpen[n.room.id] ?? (active > 0 || containsActive));
    return (
      <li key={n.room.id}>
        <a
          href={`#/room/${encodeURIComponent(n.room.id)}`}
          className={`room-link ${activeId === n.room.id ? 'active' : ''}`}
          aria-current={activeId === n.room.id ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            open(n.room);
          }}
        >
          <span className="room-link-name">
            <SafeName text={n.room.name} />
          </span>
          {app.afk[n.room.id]?.status === 'running' && (
            <span className="room-flag room-flag-afk" title="Away mode is running here">
              AFK
            </span>
          )}
          {n.room.paused && <span className="room-flag" title="Paused">paused</span>}
          <SidebarMarks room={n.room} />
          {busyRooms.has(n.room.id) && <span className="room-busy" title="Agents working" aria-label="agents working" />}
        </a>
        {teams.length > 0 && (
          <>
            <button
              type="button"
              className={`teams-toggle ${needsYou ? 'teams-toggle-alert' : ''}`}
              aria-expanded={teamsShown}
              onClick={() => setTeamsOpen((o) => ({ ...o, [n.room.id]: !teamsShown }))}
            >
              <span className="chev" aria-hidden="true">
                {teamsShown ? '▾' : '▸'}
              </span>
              {teams.length} {teams.length === 1 ? 'team' : 'teams'}
              {working > 0 && <span className="muted"> · {working} working</span>}
              {waiting > 0 && <span className="muted"> · {waiting} waiting</span>}
              {paused > 0 && <span> · {paused} paused</span>}
            </button>
            {teamsShown && <ul className="room-children">{teams.map(renderTeam)}</ul>}
          </>
        )}
      </li>
    );
  };

  return (
    <nav className="sidebar" aria-label="Rooms">
      <div className="sidebar-top">
        <a
          href="#/"
          className="brand"
          onClick={(e) => {
            e.preventDefault();
            go({ name: 'home' });
            onNavigate?.();
          }}
        >
          <Wordmark />
        </a>
        <button type="button" className="btn btn-primary btn-block" onClick={onNewRoom}>
          + New room
        </button>
        <label className="sr-only" htmlFor="room-search">
          Search rooms
        </label>
        <input
          id="room-search"
          className="input input-search"
          type="search"
          placeholder="Search rooms and folders"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <AfkRunningList app={app} activeId={activeId} onOpen={open} />

      <div className="sidebar-scroll">
        {!app.loaded && app.conn !== 'reconnecting' && <p className="muted sidebar-msg">Loading rooms…</p>}
        {!app.loaded && app.conn === 'reconnecting' && (
          <p className="sidebar-msg error-text" role="alert">
            Can&rsquo;t reach the hub. {app.error ?? ''} Retrying…
          </p>
        )}
        {app.loaded && app.rooms.length === 0 && <p className="muted sidebar-msg">No rooms yet. Create one to start.</p>}
        {app.loaded && app.rooms.length > 0 && groups.length === 0 && <p className="muted sidebar-msg">No rooms match “{search}”.</p>}
        {groups.map((g) => {
          const isCollapsed = collapsed[g.key] && !search;
          return (
            <section key={g.key || '(none)'} className="room-group">
              <h2 className="room-group-head">
                <button
                  type="button"
                  className="room-group-toggle"
                  aria-expanded={!isCollapsed}
                  title={g.path ?? undefined}
                  onClick={() => setCollapsed((c) => ({ ...c, [g.key]: !c[g.key] }))}
                >
                  <span className="chev" aria-hidden="true">
                    {isCollapsed ? '▸' : '▾'}
                  </span>
                  <span className="room-group-label">{g.label}</span>
                  <span className="room-group-count">{g.rooms.length}</span>
                </button>
              </h2>
              {!isCollapsed && <ul className="room-items">{g.rooms.map((n) => renderNode(n))}</ul>}
            </section>
          );
        })}
      </div>

      <div className="sidebar-bottom">
        <a
          href="#/approvals"
          className={`nav-link ${route.name === 'approvals' ? 'active' : ''} ${pending ? 'nav-link-alert' : ''}`}
          aria-current={route.name === 'approvals' ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            go({ name: 'approvals' });
            onNavigate?.();
          }}
        >
          Approvals{' '}
          {pending > 0 ? (
            <span className="count-badge" aria-label={`${pending} waiting`}>
              {pending}
            </span>
          ) : (
            <span className="room-group-count">0</span>
          )}
        </a>
        <NoticesButton notices={app.notices} />
        <a
          href="#/agents"
          className={`nav-link ${route.name === 'agents' ? 'active' : ''}`}
          aria-current={route.name === 'agents' ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            go({ name: 'agents' });
            onNavigate?.();
          }}
        >
          Agents <span className="room-group-count">{app.agents.filter((a) => !a.teamRoomId).length}</span>
        </a>
        <div className="sidebar-foot">
          <span className={`conn conn-${app.conn}`} role="status">
            <span className="conn-dot" aria-hidden="true" />
            {app.conn === 'live' ? 'Connected' : app.conn === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}
          </span>
          {onSignOut && <SignOutButton onSignOut={onSignOut} />}
        </div>
      </div>
    </nav>
  );
}

function SignOutButton({ onSignOut }: { onSignOut: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm sign-out"
      disabled={busy}
      title="Sign this browser out. Other tabs are signed out too."
      onClick={() => {
        setBusy(true);
        void onSignOut().finally(() => setBusy(false));
      }}
    >
      {busy ? 'Signing out…' : 'Sign out'}
    </button>
  );
}

/** Every running away mode session, from any project, above the room list so it is never folded away. */
function AfkRunningList({ app, activeId, onOpen }: { app: AppState; activeId: string | null; onOpen: (r: Room) => void }) {
  const now = useNow();
  const list = runningAfk(app);
  if (list.length === 0) return null;
  return (
    <section className="sidebar-afk" aria-labelledby="sidebar-afk-h">
      <h2 id="sidebar-afk-h" className="sidebar-afk-head">
        <span className="afk-live" aria-hidden="true" /> Away mode running
      </h2>
      <ul className="room-items">
        {list.map((s) => {
          const room = app.rooms.find((r) => r.id === s.roomId)!;
          return (
            <li key={s.id}>
              <a
                href={`#/room/${encodeURIComponent(room.id)}`}
                className={`room-link sidebar-afk-link ${activeId === room.id ? 'active' : ''}`}
                aria-current={activeId === room.id ? 'page' : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  onOpen(room);
                }}
              >
                <span className="room-link-name">
                  <SafeName text={room.name} />
                </span>
                <span className="sidebar-afk-meta">
                  {formatElapsed(elapsedOf(s, now))}
                  {s.restingAgents.length > 0 && ` · ${s.restingAgents.length} resting`}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
