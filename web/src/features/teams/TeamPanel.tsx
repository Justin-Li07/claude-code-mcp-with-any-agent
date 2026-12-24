import { useState } from 'react';
import type { Room, Team } from '../../api/types';
import { routeHash, useAppState, useServices } from '../../state/hooks';
import { isTeamActive, TEAM_STATUS_LABEL, teamsOf } from '../../state/teams';
import './teams.css';
import { Safe, SafeName, isolateName } from '../../lib/safeText';

/** Where the team's status leaves the owner, in plain words. */
function statusHelp(t: Team): string | null {
  switch (t.status) {
    case 'waiting':
      return 'Waiting for a free slot: only a few teams run at once. It starts by itself when another team finishes, pauses or stops.';
    case 'paused':
      return `Paused after ${t.turnLimit} agent turns, the team's limit. Post a message below to continue it.`;
    case 'finished':
      return 'This team has finished. It cannot be restarted, but you can read it.';
    case 'stopped':
      return 'This team was stopped before it finished. It cannot be restarted, but you can read it.';
    default:
      return null;
  }
}

/** Details of a team, shown at the top of its room. Goal and summary are agent-written. */
export function TeamPanel({ room }: { room: Room & { team: Team } }) {
  const app = useAppState();
  const { api } = useServices();
  const t = room.team;
  const parent = app.rooms.find((r) => r.id === t.parentRoomId);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const help = statusHelp(t);

  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.stop(room.id);
      setConfirm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The team could not be stopped.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="team-panel" aria-label="Team">
      <div className="team-panel-row">
        <span className="team-tag">Team</span>
        <span className={`team-status team-status-${t.status}`}>{TEAM_STATUS_LABEL[t.status]}</span>
        <span className="muted team-meta">
          started from{' '}
          {parent ? (
            <a href={routeHash({ name: 'room', roomId: parent.id })}>
              <SafeName text={parent.name} />
            </a>
          ) : (
            'a deleted room'
          )}{' '}
          by <SafeName text={t.startedBy.name} />
          {t.branch && (
            <>
              {' '}
              · branch{' '}
              <code>
                <Safe text={t.branch} />
              </code>
            </>
          )}{' '}
          · limit {t.turnLimit} turns
        </span>
        {isTeamActive(t.status) && (
          <span className="team-actions">
            {confirm ? (
              <>
                <span>Stop this team for good?</span>
                <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void stop()}>
                  {busy ? 'Stopping…' : 'Stop team'}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirm(false)}>
                  Keep it
                </button>
              </>
            ) : (
              <button type="button" className="btn btn-sm" onClick={() => setConfirm(true)}>
                Stop team…
              </button>
            )}
          </span>
        )}
      </div>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {help && <p className={`team-help ${t.status === 'paused' ? 'team-help-alert' : ''}`}>{help}</p>}
      <details className="team-goal">
        <summary>
          Goal, written by <SafeName text={t.startedBy.name} />
        </summary>
        <AgentText label={`Written by ${isolateName(t.startedBy.name)}. Not checked by the app.`} text={t.goal} />
      </details>
      {t.summary && (
        <div className="team-summary">
          <h3>Summary</h3>
          <AgentText label="Written by the team's lead. Not checked by the app." text={t.summary} />
        </div>
      )}
    </section>
  );
}

export function AgentText({ label, text }: { label: string; text: string }) {
  return (
    <div className="agent-text">
      <p className="agent-text-label">{label}</p>
      <div className="agent-text-body agent-text-plain">
        <Safe text={text} multiline />
      </div>
    </div>
  );
}

/** The teams a room started, for its side panel. */
export function RoomTeams({ roomId }: { roomId: string }) {
  const app = useAppState();
  const teams = teamsOf(app.rooms, roomId);
  if (teams.length === 0) return null;
  return (
    <section className="room-teams" aria-labelledby="room-teams-h">
      <h3 id="room-teams-h" className="panel-section-title">
        Teams ({teams.length})
      </h3>
      <ul>
        {teams.map((t) => (
          <li key={t.id}>
            <a href={routeHash({ name: 'room', roomId: t.id })} className="room-team-link">
              <span className="team-tag">Team</span>
              <span className="room-team-name">
                <SafeName text={t.name} />
              </span>
              <span className={`team-status team-status-${t.team.status}`}>{TEAM_STATUS_LABEL[t.team.status].split(':')[0]}</span>
            </a>
          </li>
        ))}
      </ul>
      <p className="muted panel-hint">Team names and goals are written by agents.</p>
    </section>
  );
}
