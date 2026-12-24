import { useMemo, useState } from 'react';
import type { Room } from '../api/types';
import { buildRoomGroups, type RoomNode } from '../lib/roomTree';
import { pendingApprovals, type AppState } from '../state/appController';
import { NoticesButton } from '../features/notices';
import { go, type Route } from '../state/hooks';
import { Wordmark } from './Logo';

interface Props {
  app: AppState;
  route: Route;
  onNewRoom: () => void;
  onNavigate?: () => void;
}

export function Sidebar({ app, route, onNewRoom, onNavigate }: Props) {
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => buildRoomGroups(app.rooms, search), [app.rooms, search]);
  const activeId = route.name === 'room' ? route.roomId : null;
  const pending = pendingApprovals(app).length;
  const busyRooms = useMemo(() => new Set(app.agents.flatMap((a) => a.busyRoomIds ?? [])), [app.agents]);

  const open = (r: Room) => {
    go({ name: 'room', roomId: r.id });
    onNavigate?.();
  };

  const renderNode = (n: RoomNode, depth: number) => (
    <li key={n.room.id}>
      <a
        href={`#/room/${encodeURIComponent(n.room.id)}`}
        className={`room-link ${activeId === n.room.id ? 'active' : ''}`}
        aria-current={activeId === n.room.id ? 'page' : undefined}
        style={depth ? { paddingLeft: 12 + depth * 14 } : undefined}
        onClick={(e) => {
          e.preventDefault();
          open(n.room);
        }}
      >
        <span className="room-link-name">{n.room.name}</span>
        {n.room.paused && <span className="room-flag" title="Paused">paused</span>}
        {busyRooms.has(n.room.id) && <span className="room-busy" title="Agents working" aria-label="agents working" />}
      </a>
      {n.children.length > 0 && <ul className="room-children">{n.children.map((c) => renderNode(c, depth + 1))}</ul>}
    </li>
  );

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
              {!isCollapsed && <ul className="room-items">{g.rooms.map((n) => renderNode(n, 0))}</ul>}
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
        <span className={`conn conn-${app.conn}`} role="status">
          <span className="conn-dot" aria-hidden="true" />
          {app.conn === 'live' ? 'Connected' : app.conn === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}
        </span>
      </div>
    </nav>
  );
}
