import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AfkSession, Agent, Message, Room, Task, Usage } from '../api/types';
import type { RoomController } from '../state/roomController';
import { go, useAppState, useRoomController, useServices, useStore } from '../state/hooks';
import { isRunning, roomAgents, waitingGrokBots } from '../state/roomState';
import { AgentStrip, UnavailableNotice } from './AgentStrip';
import { Composer } from './Composer';
import { ConnectionBanner } from './ConnectionBanner';
import { LogoMark } from './Logo';
import { MessageList } from './MessageList';
import { RoomTasks } from '../features/tasks';
import { RoomUsage } from '../features/usage';
import { RoomLessons, RoomNotes } from '../features/notes';
import { AfkEndedCard, AfkHistory, AfkReportModal, AfkRunningBanner, AfkStartDialog } from '../features/afk';
import { coveredPushes, runningSession, sessionRoomIds, standingApproval } from '../state/afk';
import { Modal } from './Modal';
import { RoomTeams, TeamPanel } from '../features/teams';
import { isTeamEnded } from '../state/teams';
import { NO_REPLY_WITHOUT_WEB } from '../features/rooms/RoomForm';
import { AboveComposer, ComposerButtons, OpenFeatures, useOpenFeatures } from '../features/slots';
import { SafeName } from '../lib/safeText';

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
  const features = useOpenFeatures(ctl);
  /** 'details', the name of a feature with a panel, or null when closed. */
  const [panel, setPanel] = useState<string | null>(() => (typeof window !== 'undefined' && window.innerWidth >= 1100 ? 'details' : null));
  // Phase 3: the start dialog (from /afk or the AFK button) and an open report.
  const [afkDialog, setAfkDialog] = useState<{ goal: string } | null>(null);
  const afkResolve = useRef<((started: boolean) => void) | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const running = s.loaded ? runningSession(s.afk) : null;

  const openAfk = useCallback((goal: string) => {
    afkResolve.current?.(false);
    setAfkDialog({ goal });
    return new Promise<boolean>((resolve) => {
      afkResolve.current = resolve;
    });
  }, []);
  const closeAfk = (started: boolean) => {
    afkResolve.current?.(started);
    afkResolve.current = null;
    setAfkDialog(null);
  };
  useEffect(() => () => afkResolve.current?.(false), []);

  const writing = useMemo(() => {
    const out: Record<string, Message> = {};
    for (const m of s.messages) if (m.status === 'streaming' && m.author.kind === 'agent' && m.author.id) out[m.author.id] = m;
    return out;
  }, [s.messages]);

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
  const busy = isRunning(s);
  const newest = s.afk[0] ?? null;
  const ended = newest && newest.status !== 'running' && !dismissed.includes(newest.id) ? newest : null;
  const dismiss = (id: string) => {
    const next = [id, ...dismissed.filter((x) => x !== id)].slice(0, 50);
    setDismissed(next);
    writeDismissed(next);
  };
  const grokBots = waitingGrokBots(s);
  const offline = s.conn !== 'live';
  const noAgents = room.agentIds.length === 0;
  const teamEnded = !!room.team && isTeamEnded(room.team.status);
  const webOff = room.webAccess === false;
  const silenced = webOff ? agents.filter((a) => NO_REPLY_WITHOUT_WEB.includes(a.provider)) : [];

  const side: SidePanelProps = { room, agents: s.agents, tasks: s.tasks, usage: s.usage, controller: ctl };

  const panels = features.filter((o) => o.feature.panel && (o.feature.panel.show?.(room) ?? true));
  const shownPanel = panels.find((o) => o.feature.name === panel);
  const panelOpen = panel === 'details' || !!shownPanel;
  const panelTitle = shownPanel?.feature.panel?.label ?? 'Room details';
  const PanelBody = shownPanel?.feature.panel?.Component;
  const toggle = (name: string) => setPanel((p) => (p === name ? null : name));

  return (
    <OpenFeatures.Provider value={features}>
    <main className={`room ${panelOpen ? 'with-panel' : ''}`} data-panel={panelOpen ? panel : undefined} aria-labelledby="room-title">
      <header className="room-header">
        <div className="room-title-row">
          <h1 id="room-title" className="room-title">
            {room.team && (
              <span className="team-tag team-tag-title" title="A team room. Its name was written by an agent.">
                Team
              </span>
            )}
            <SafeName text={room.name} />
          </h1>
          <AccessBadge room={room} />
          {webOff && (
            <span className="badge badge-muted" title="Web research is off in this room. Agents still use what they already know.">
              Web research off
            </span>
          )}
          <div className="room-header-actions">
            {running ? (
              <button type="button" className="btn btn-sm afk-header-btn afk-header-on" onClick={() => setReportId(running.id)} title="Away mode is running. Open it.">
                <span className="afk-live" aria-hidden="true" /> AFK on
              </button>
            ) : (
              <button type="button" className="btn btn-ghost btn-sm afk-header-btn" onClick={() => void openAfk('')} title="Let the agents work on a goal while you are away">
                AFK<span className="sr-only">: start away mode</span>
              </button>
            )}
            {panels.map(({ feature: f }) => (
              <button key={f.name} type="button" className="btn btn-ghost btn-sm" aria-expanded={shownPanel?.feature === f} aria-controls="room-panel" onClick={() => toggle(f.name)}>
                {f.panel!.label}
              </button>
            ))}
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={panel === 'details'} aria-controls="room-panel" onClick={() => toggle('details')}>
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
        <AgentStrip agents={agents} roomId={room.id} writing={writing} />
        {room.team && <TeamPanel room={room as typeof room & { team: NonNullable<typeof room.team> }} />}
      </header>

      <div className="room-banners">
        {(running || ended) && <AfkBanners ctl={ctl} running={running} ended={ended} onOpen={setReportId} onDismiss={dismiss} />}
        <ConnectionBanner conn={s.conn} loaded={s.loaded} error={s.syncError} />
        <UnavailableNotice agents={agents} />
        {silenced.length > 0 && (
          <div className="banner banner-warn" role="note">
            Web research is off in this room, so {silenced.map((a, i) => (
              <span key={a.id}>
                {i > 0 && ', '}
                <SafeName text={a.name} />
              </span>
            ))} cannot reply here. Turn it on in Settings, or remove{' '}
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

      {room.paused && !room.team && !running && (
        <div className="banner banner-info paused-banner" role="status">
          <strong>Paused.</strong> Agents took 8 turns in a row. Your next message resumes the room.
        </div>
      )}

      <AboveComposer room={room} agents={s.agents} />
      <Composer
        agents={agents}
        running={busy}
        waitingGrokBots={grokBots}
        disabled={(offline && !s.loaded) || teamEnded}
        disabledReason={teamEnded ? `This team has ${room.team!.status} and cannot be restarted.` : 'Waiting for the connection…'}
        onSend={(t, extras) => void ctl.send(t, undefined, extras)}
        buttons={<ComposerButtons room={room} disabled={(offline && !s.loaded) || teamEnded} />}
        onStop={() => ctl.stop()}
        onAfkCommand={openAfk}
      />

      {panelOpen && (
        <aside id="room-panel" className="room-panel" aria-label={panelTitle}>
          <div className="room-panel-head">
            <h2 className="panel-title">{panelTitle}</h2>
            <button type="button" className="btn btn-ghost btn-sm panel-close" onClick={() => setPanel(null)} aria-label={`Close ${panelTitle.toLowerCase()}`}>
              ✕
            </button>
          </div>
          {shownPanel && PanelBody ? (
            <PanelBody part={shownPanel.part} room={room} agents={s.agents} />
          ) : renderSidePanel ? (
            renderSidePanel(side)
          ) : (
            <div className="room-panel-body">
              {!room.team && <AfkHistory sessions={s.afk} loaded={s.afkLoaded} onOpen={setReportId} />}
              <RoomTeams roomId={room.id} />
              <RoomNotes controller={ctl} />
              <RoomLessons controller={ctl} />
              <RoomTasks controller={ctl} />
              <RoomUsage controller={ctl} />
            </div>
          )}
        </aside>
      )}

      {afkDialog && (
        <Modal title="Start away mode" onClose={() => closeAfk(false)} wide>
          <AfkStartDialog
            // Remount once sessions load, so the settings are filled in from the newest.
            key={s.afkLoaded ? 'loaded' : 'loading'}
            room={room}
            agents={agents}
            sessions={s.afk}
            sessionsLoaded={s.afkLoaded}
            running={running}
            busy={busy}
            initialGoal={afkDialog.goal}
            onStart={(body) => ctl.startAfk(body)}
            onStarted={() => closeAfk(true)}
            onCancel={() => closeAfk(false)}
          />
        </Modal>
      )}
      {reportId && <AfkReportModal controller={ctl} sessionId={reportId} onClose={() => setReportId(null)} />}
    </main>
    </OpenFeatures.Provider>
  );
});

/** The running banner or the ended card. Its own component, as it follows app-wide approvals. */
function AfkBanners({
  ctl,
  running,
  ended,
  onOpen,
  onDismiss,
}: {
  ctl: RoomController;
  running: AfkSession | null;
  ended: AfkSession | null;
  onOpen: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const app = useAppState();
  const { app: appCtl } = useServices();
  const agents = useStore(ctl.store).agents;
  const wantsHistory = running?.publish === 'team-branches';
  useEffect(() => {
    // Pushes covered by the standing approval are approved at once, so only the history has them.
    if (wantsHistory && !app.approvalHistoryLoaded) void appCtl.loadApprovalHistory().catch(() => undefined);
  }, [wantsHistory, app.approvalHistoryLoaded, appCtl]);
  if (running) {
    const standing = standingApproval(running, app.approvals);
    return <AfkRunningBanner session={running} agents={agents} covered={coveredPushes(standing, app.approvals)} onStop={(id) => ctl.stopAfk(id)} onOpen={onOpen} />;
  }
  if (!ended) return null;
  const rooms = sessionRoomIds(ended, app.rooms);
  const waiting = app.approvals.filter((a) => a.status === 'pending' && rooms.includes(a.roomId));
  return <AfkEndedCard session={ended} waiting={waiting} onOpen={onOpen} onDismiss={onDismiss} />;
}

const DISMISSED_KEY = 'tessera.afk.dismissed';

/** Ended sessions the owner has dismissed from the room; only ids, never content. */
function readDismissed(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 50) : [];
  } catch {
    return [];
  }
}

function writeDismissed(ids: string[]) {
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(ids));
  } catch {
    // Storage off: the card comes back next time, which is harmless.
  }
}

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
