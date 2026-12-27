import { useId, useState } from 'react';
import type { AfkSession, Agent, Approval } from '../../api/types';
import { routeHash } from '../../state/hooks';
import { afkErrorText, elapsedOf, formatElapsed, formatWhen, statusLabel, statusMeaning } from '../../state/afk';
import { agentName, useNow } from './parts';
import { Safe, SafeName } from '../../lib/safeText';

interface RunningProps {
  session: AfkSession;
  agents: Record<string, Agent>;
  /** The standing approval's covered pushes, when publishing is team-branches. */
  covered: Approval[];
  onStop: (id: string) => Promise<unknown>;
  onOpen: (id: string) => void;
}

/**
 * A running session: hard to miss, with Stop always in its first row. It shows time and turns used,
 * never anything "left": a session has no time or turn limit.
 */
export function AfkRunningBanner({ session: s, agents, covered, onStop, onOpen }: RunningProps) {
  const now = useNow();
  const pushingNow = covered.filter((a) => a.status === 'pushing').length;
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const id = useId();

  const stop = async () => {
    setStopping(true);
    setError(null);
    try {
      await onStop(s.id);
      setConfirming(false);
    } catch (err) {
      setError(afkErrorText(err));
    } finally {
      setStopping(false);
    }
  };

  return (
    <section className="afk-banner" aria-labelledby={`${id}-h`}>
      <div className="afk-banner-row">
        <span className="afk-live" aria-hidden="true" />
        <h2 id={`${id}-h`} className="afk-banner-title">
          Away mode is running
        </h2>
        <span className="afk-banner-stat">
          for <strong>{formatElapsed(elapsedOf(s, now))}</strong>
        </span>
        <span className="afk-banner-stat">
          <strong>{s.turnsUsed}</strong> {s.turnsUsed === 1 ? 'turn' : 'turns'} used
        </span>
        {s.restingAgents.length > 0 && (
          <span className="afk-banner-stat afk-resting-count">
            {s.restingAgents.length} resting
          </span>
        )}
        <div className="afk-banner-actions">
          <button type="button" className="btn btn-ghost btn-sm" aria-expanded={open} aria-controls={`${id}-details`} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide details' : 'Details'}
          </button>
          {!confirming ? (
            <button type="button" className="btn btn-stop btn-sm" onClick={() => setConfirming(true)} aria-describedby={`${id}-stop-what`}>
              <span className="stop-square" aria-hidden="true" /> Stop away mode
            </button>
          ) : (
            <span className="afk-stop-confirm" role="group" aria-label="Confirm stop">
              <span>Stop it? It cannot be resumed.</span>
              <button type="button" className="btn btn-danger btn-sm" disabled={stopping} onClick={() => void stop()} autoFocus aria-describedby={`${id}-stop-what`}>
                {stopping ? 'Stopping…' : 'Stop now'}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={stopping} onClick={() => setConfirming(false)}>
                Keep running
              </button>
            </span>
          )}
        </div>
      </div>
      <p className="afk-banner-goal">
        <span className="afk-label">Goal</span> {s.goal}
      </p>
      <p id={`${id}-stop-what`} className={`afk-stop-what ${confirming ? 'afk-stop-what-on' : 'sr-only'}`}>
        Stop cancels the running turn here and every turn in the teams this session started, and those teams stop. Files already changed stay in
        the worktree, and waiting approvals stay waiting and are listed in the report. A Grok Bot already working in the cloud cannot be
        cancelled, but its late reply is refused. A push that is already sending finishes, and the report names it; no new push starts after Stop.
      </p>
      {error && (
        <p className="error-text" role="alert">
          Could not stop: {error}
        </p>
      )}
      {s.publish === 'team-branches' && (
        <p className="afk-standing" role="note">
          <strong>Pushes to this session&rsquo;s team branches happen without asking</strong> until it ends.{' '}
          {covered.length === 0 ? 'None so far.' : `${covered.length} so far.`}{' '}
          {pushingNow > 0 && <span className="afk-pushing-now">{pushingNow === 1 ? 'One is pushing now.' : `${pushingNow} are pushing now.`} </span>}
          <button type="button" className="btn-link" onClick={() => onOpen(s.id)}>
            See which
          </button>
        </p>
      )}
      {open && (
        <div id={`${id}-details`} className="afk-banner-details">
          <AfkFacts session={s} agents={agents} />
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpen(s.id)}>
            Open session
          </button>
        </div>
      )}
    </section>
  );
}

/** Facts from the hub and the owner's own settings: never agent-written text. */
export function AfkFacts({ session: s, agents }: { session: AfkSession; agents: Record<string, Agent> }) {
  const now = useNow();
  const turns = s.turnsByAgent.slice().sort((a, b) => b.turns - a.turns);
  return (
    <dl className="afk-facts">
      <dt>Lead</dt>
      <dd>
        <SafeName text={agentName(agents, s.leadId)} /> <code>@{s.leadId}</code>
      </dd>
      <dt>Branch</dt>
      <dd>
        <code>
          <Safe text={s.branch} />
        </code>
      </dd>
      <dt>Started</dt>
      <dd>
        {formatWhen(s.startedAt)}
        {s.endedAt ? `, ended ${formatWhen(s.endedAt)}` : ''} ({s.endedAt ? 'took' : 'running for'} {formatElapsed(elapsedOf(s, now))})
      </dd>
      <dt>Turns used</dt>
      <dd>
        {s.turnsUsed} in total
        {turns.length > 0 && (
          <ul className="afk-turns">
            {turns.map((t) => (
              <li key={t.agentId}>
                <SafeName text={agentName(agents, t.agentId)} />: {t.turns}
              </li>
            ))}
          </ul>
        )}
      </dd>
      <dt>Resting</dt>
      <dd>
        {s.restingAgents.length === 0 ? (
          'Nobody'
        ) : (
          <ul className="afk-turns">
            {s.restingAgents.map((r) => (
              <li key={r.agentId}>
                <SafeName text={agentName(agents, r.agentId)} />: {r.until ? `back about ${formatWhen(r.until)}` : 'return time unknown; the hub tries again after an hour'}
              </li>
            ))}
          </ul>
        )}
      </dd>
      <dt>Allowed commands</dt>
      <dd>
        {s.allowedCommands.length === 0 ? (
          'None'
        ) : (
          <ul className="afk-cmd-list">
            {s.allowedCommands.map((c) => (
              <li key={c}>
                <code>
                  <Safe text={c} />
                </code>
              </li>
            ))}
          </ul>
        )}
      </dd>
      <dt>Publishing</dt>
      <dd>{s.publish === 'hold' ? 'Everything held for you' : 'This session’s team branches are pushed without asking'}</dd>
    </dl>
  );
}

interface EndedProps {
  session: AfkSession;
  /** Waiting approvals from the session's room and teams. */
  waiting: Approval[];
  onOpen: (id: string) => void;
  onDismiss: (id: string) => void;
}

/** The newest session has ended: what happened, in plain words, until the owner dismisses it. */
export function AfkEndedCard({ session: s, waiting, onOpen, onDismiss }: EndedProps) {
  const id = useId();
  return (
    <section className={`afk-ended afk-ended-${s.status}`} aria-labelledby={`${id}-h`}>
      <div className="afk-banner-row">
        <h2 id={`${id}-h`} className="afk-banner-title">
          Away mode ended: {statusLabel(s.status)}
        </h2>
        <div className="afk-banner-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpen(s.id)}>
            Open the report
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onDismiss(s.id)} aria-label="Dismiss until the next session">
            ✕
          </button>
        </div>
      </div>
      <p className="afk-ended-why">
        {statusMeaning(s.status)}
        {s.endReason && (
          <>
            {' '}
            <span className="afk-label">The hub says</span> {s.endReason}
          </>
        )}
      </p>
      {waiting.length > 0 && (
        <p className="afk-ended-waiting">
          {waiting.length === 1 ? 'One request is' : `${waiting.length} requests are`} waiting for you:{' '}
          {waiting.map((a, i) => (
            <span key={a.id}>
              {i > 0 && ', '}
              <a href={routeHash({ name: 'approvals', focus: a.id })}>open request {i + 1}</a>
            </span>
          ))}
          .
        </p>
      )}
    </section>
  );
}
