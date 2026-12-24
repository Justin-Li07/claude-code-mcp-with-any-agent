import { memo, useState, type ReactNode } from 'react';
import type { Agent, Room, Task, Usage } from '../api/types';
import type { RoomController } from '../state/roomController';
import { go, useRoomController, useStore } from '../state/hooks';
import { isRunning, roomAgents, waitingGrokBots } from '../state/roomState';
import { AgentStrip, UnavailableNotice } from './AgentStrip';
import { Composer } from './Composer';
import { ConnectionBanner } from './ConnectionBanner';
import { LogoMark } from './Logo';
import { MessageList } from './MessageList';
import { RoomTasks } from '../features/tasks';
import { RoomUsage } from '../features/usage';
import { RoomNotes } from '../features/notes';
import { RoomTeams, TeamPanel } from '../features/teams';
import { isTeamEnded } from '../state/teams';
import { NO_REPLY_WITHOUT_WEB } from '../features/rooms/RoomForm';

export interface SidePanelProps {
  room: Room;
  agents: Record<string, Agent>;
  tasks: Task[];
  usage: Record<string, Usage>;
  controller: RoomController;
}

interface Props {
  roomId: string;
  onOpenSettings?: (room: Room) => void;
  /** Replace the default task and usage panel. */
  renderSidePanel?: (p: SidePanelProps) => ReactNode;
}

/** Memoised: it has its own store, so app-wide updates (sidebar, approvals) need not re-render it. */
export const RoomView = memo(function RoomView({ roomId, onOpenSettings, renderSidePanel }: Props) {
  const ctl = useRoomController(roomId);
  const s = useStore(ctl.store);
  const [panelOpen, setPanelOpen] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1100);

  if (s.deleted) {
    return (
      <main className="room room-state" aria-labelledby="room-gone-title">
        <div className="state-card">
          <LogoMark size={40} />
          <h1 id="room-gone-title">This room is gone</h1>
          <p className="muted">It was deleted, or it never existed. Nothing more will arrive here.</p>
          <button type="button" className="btn btn-primary" onClick={() => go({ name: 'home' })}>
            Back to rooms
          </button>
        </div>
      </main>
    );
  }

  if (!s.loaded || !s.room) {
    const failing = s.conn === 'reconnecting';
    return (
      <main className="room room-state" aria-busy={!failing}>
        <div className="state-card" role="status">
          {failing ? (
            <>
              <h1>Can&rsquo;t reach the hub</h1>
              <p className="muted">{s.syncError ?? 'The connection dropped.'} Retrying automatically.</p>
              <span className="spinner" aria-hidden="true" />
            </>
          ) : (
            <>
              <span className="spinner" aria-hidden="true" />
              <p className="muted">Opening room…</p>
            </>
          )}
        </div>
      </main>
    );
  }

  const room = s.room;
  const agents = roomAgents(s);
  const running = isRunning(s);
  const grokBots = waitingGrokBots(s);
  const offline = s.conn !== 'live';
  const noAgents = room.agentIds.length === 0;
  const teamEnded = !!room.team && isTeamEnded(room.team.status);
  const webOff = room.webAccess === false;
  const silenced = webOff ? agents.filter((a) => NO_REPLY_WITHOUT_WEB.includes(a.provider)) : [];

  const side: SidePanelProps = { room, agents: s.agents, tasks: s.tasks, usage: s.usage, controller: ctl };

  return (
    <main className={`room ${panelOpen ? 'with-panel' : ''}`} aria-labelledby="room-title">
      <header className="room-header">
        <div className="room-title-row">
          <h1 id="room-title" className="room-title">
            {room.team && (
              <span className="team-tag team-tag-title" title="A team room. Its name was written by an agent.">
                Team
              </span>
            )}
            {room.name}
          </h1>
          <AccessBadge room={room} />
          {webOff && (
            <span className="badge badge-muted" title="Web research is off in this room. Agents still use what they already know.">
              Web research off
            </span>
          )}
          <div className="room-header-actions">
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={panelOpen} aria-controls="room-panel" onClick={() => setPanelOpen((o) => !o)}>
              Details
            </button>
            {onOpenSettings && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenSettings(room)}>
                Settings
              </button>
            )}
          </div>
        </div>
        <p className="room-path" title={room.projectPath ?? undefined}>
          {room.projectPath ?? 'No project folder: agents work in a separate empty folder made for this room.'}
        </p>
        <AgentStrip agents={agents} roomId={room.id} />
        {room.team && <TeamPanel room={room as typeof room & { team: NonNullable<typeof room.team> }} />}
      </header>

      <div className="room-banners">
        <ConnectionBanner conn={s.conn} loaded={s.loaded} error={s.syncError} />
        <UnavailableNotice agents={agents} />
        {silenced.length > 0 && (
          <div className="banner banner-warn" role="note">
            Web research is off in this room, so {silenced.map((a) => a.name).join(', ')} cannot reply here. Turn it on in Settings, or remove{' '}
            {silenced.length === 1 ? 'that agent' : 'those agents'}.
          </div>
        )}
        {noAgents && (
          <div className="banner banner-warn" role="note">
            This room has no agents. Add one in {onOpenSettings ? 'Settings' : 'room settings'} so someone can reply.
          </div>
        )}
      </div>

      <MessageList
        messages={s.messages}
        pending={s.pending}
        agents={s.agents}
        hasMore={s.hasMore}
        loadingOlder={s.loadingOlder}
        onLoadOlder={() => void ctl.loadOlder().catch(() => undefined)}
        onRetry={(id) => void ctl.retry(id)}
        onDiscard={(id) => ctl.discard(id)}
        empty={
          <div className="state-card">
            <LogoMark size={36} />
            <h2>Start the conversation</h2>
            <p className="muted">
              {agents.length > 0 ? (
                <>
                  Messages go to <code>@{agents[0].id}</code> unless you mention someone else. Use <code>@all</code> to ask
                  everyone.
                </>
              ) : (
                'Add an agent to this room first.'
              )}
            </p>
          </div>
        }
      />

      {room.paused && !room.team && (
        <div className="banner banner-info paused-banner" role="status">
          <strong>Paused.</strong> Agents took 8 turns in a row. Your next message resumes the room.
        </div>
      )}

      <Composer
        agents={agents}
        running={running}
        waitingGrokBots={grokBots}
        disabled={(offline && !s.loaded) || teamEnded}
        disabledReason={teamEnded ? `This team has ${room.team!.status} and cannot be restarted.` : 'Waiting for the connection…'}
        onSend={(t) => void ctl.send(t)}
        onStop={() => ctl.stop()}
      />

      {panelOpen && (
        <aside id="room-panel" className="room-panel" aria-label="Room details">
          <div className="room-panel-head">
            <h2 className="panel-title">Room details</h2>
            <button type="button" className="btn btn-ghost btn-sm panel-close" onClick={() => setPanelOpen(false)} aria-label="Close room details">
              ✕
            </button>
          </div>
          {renderSidePanel ? (
            renderSidePanel(side)
          ) : (
            <div className="room-panel-body">
              <RoomTeams roomId={room.id} />
              <RoomNotes controller={ctl} />
              <RoomTasks controller={ctl} />
              <RoomUsage controller={ctl} />
            </div>
          )}
        </aside>
      )}
    </main>
  );
});

/**
 * What agents can really do with files here. Without a project folder they always edit the
 * empty folder the hub made for the room, whatever `access` says (PROTOCOL.md, rooms).
 */
export function AccessBadge({ room }: { room: Room }) {
  if (!room.projectPath) {
    return (
      <span className="badge badge-warn" title="No project folder: agents can always edit the separate empty folder made for this room. They can read other files on this computer.">
        Can edit its own folder
      </span>
    );
  }
  const edit = room.access === 'edit';
  return (
    <span
      className={`badge ${edit ? 'badge-warn' : 'badge-muted'}`}
      title={edit ? 'Agents can change files in this folder, and are set to keep changes inside it. They can read other files on this computer.' : 'Agents can look but are set not to change anything. They can read other files on this computer.'}
    >
      {edit ? 'Can edit files' : 'Read only'}
    </span>
  );
}
