import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import { ApiError } from '../../api/client';
import type { Agent, Approval, ApprovalDiff, Room } from '../../api/types';
import { isEnforced } from '../../api/types';
import { isCoveredPush, isStandingApproval } from '../../state/afk';
import { Avatar, PROVIDER_LABEL } from '../../components/AgentAvatar';
import { routeHash } from '../../state/hooks';
import { DiffView } from './DiffView';
import { Safe, SafeName, isolateName } from '../../lib/safeText';

export interface ApprovalCardProps {
  approval: Approval;
  agent: Agent | undefined;
  room: Room | undefined;
  onDecide: (decision: 'approve' | 'reject', note: string) => Promise<unknown>;
  /** Push approvals only: the hub's own diff. */
  loadDiff: () => Promise<ApprovalDiff>;
  /** Called after a decision failed, so the list can be refreshed (e.g. another tab decided first). */
  onDecideFailed?: () => void;
  /** Opened from a link: highlighted. */
  focused?: boolean;
}

export const NOTE_MAX = 2000;

export const STATUS_LABEL: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  pushing: 'Pushing now',
  approved: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
  failed: 'Push not confirmed',
};

/**
 * What happened to the commit, true for each status. `approved` means the hub confirmed the push. A
 * failed push may have stopped part way or even landed, so it never says the commit was not pushed.
 */
export const COMMIT_NOTE: Record<Approval['status'], string> = {
  pending: 'only this commit is pushed if you approve',
  pushing: 'the hub is pushing only this commit now',
  approved: 'only this commit was pushed',
  rejected: 'not pushed: you rejected it',
  expired: 'not pushed: the request expired before a decision',
  failed: 'approved, but the hub could not confirm the push reached the remote; check the branch there',
};

/** Where the hub's reason starts in a failed push's note (after the owner's or the hub's earlier note). */
const FAILURE_LABEL = /(^|\n\n)(Push not confirmed|Push failed|Not pushed): /;

/** A failed push's note split into the earlier note and the hub's reason. */
export function splitFailure(note: string): { before: string; reason: string; notPushed: boolean } | null {
  const m = FAILURE_LABEL.exec(note);
  if (!m) return null;
  // v1.25: "Not pushed" is the hub's own statement (a push stopped by Stop before it began). The app
  // shows it as the hub's words; it never decides by itself that something was not pushed.
  return { before: note.slice(0, m.index), reason: note.slice(m.index + m[1].length + m[2].length + 2), notPushed: m[2] === 'Not pushed' };
}

/** The confirm button ignores presses this soon after it appears, so a double click or a held key cannot approve. */
export const CONFIRM_ARM_MS = 600;

export function formatWhen(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function shortHash(h: string) {
  return h.slice(0, 12);
}

/**
 * One approval. Facts the app supplies (who, where, when, the push target and files, the diff)
 * sit in the plain card. The agent's own title and details are shown as plain text in a separate,
 * labelled box, so nothing an agent writes can look like part of the app.
 */
export function ApprovalCard({ approval: a, agent, room, onDecide, loadDiff, onDecideFailed, focused }: ApprovalCardProps) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<null | 'approve' | 'reject'>(null);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ state: 'idle' | 'loading' | 'ready' | 'error'; data?: ApprovalDiff; error?: string }>({ state: 'idle' });
  const noteId = useId();
  const destId = useId();
  const headId = useId();
  const enforced = isEnforced(a);
  // Phase 3: the standing approval of a team-branches session, and the pushes it covered.
  const standing = isStandingApproval(a);
  const covered = isCoveredPush(a);
  const pending = a.status === 'pending';
  const agentName = agent?.name ?? a.agentId;
  const failure = a.status === 'failed' && a.note ? splitFailure(a.note) : null;
  const earlierNote = failure ? failure.before : a.note;
  const hubSaysNotPushed = !!failure?.notPushed;
  const statusLabel = hubSaysNotPushed ? 'Not pushed, says the hub' : STATUS_LABEL[a.status];
  const confirmId = useId();
  // A push asks again before it is approved. The confirmation belongs to the request exactly as it
  // was when opened: if anything about it changes, or it is settled elsewhere, the confirmation is gone.
  const signature = JSON.stringify(a);
  const [confirmFor, setConfirmFor] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  const openedAt = useRef(0);
  const approveRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const confirming = enforced && pending && confirmFor === signature;

  useEffect(() => {
    if (confirmFor === null || confirmFor === signature) return;
    setConfirmFor(null);
    approveRef.current?.focus();
  }, [confirmFor, signature]);

  useEffect(() => {
    if (!confirming) return;
    setArmed(false);
    confirmRef.current?.focus();
    const t = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(t);
  }, [confirming]);

  const openConfirm = () => {
    openedAt.current = Date.now();
    setConfirmFor(signature);
  };
  const closeConfirm = () => {
    setConfirmFor(null);
    approveRef.current?.focus();
  };
  const confirmPush = (e: MouseEvent<HTMLButtonElement>) => {
    // The second click of a double click, or a press before the button was ready, does nothing.
    if (e.detail > 1 || !armed || Date.now() - openedAt.current < CONFIRM_ARM_MS || confirmFor !== signature) return;
    setConfirmFor(null);
    void decide('approve');
  };

  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(decision);
    setError(null);
    try {
      await onDecide(decision, note.trim());
      setNote('');
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'already_decided'
          ? 'This request was already decided, perhaps in another tab. The list has been refreshed.'
          : err instanceof Error
            ? err.message
            : 'The decision could not be sent.',
      );
      onDecideFailed?.();
    } finally {
      setBusy(null);
    }
  };

  const showDiff = async () => {
    if (diff.state === 'ready') {
      setDiff({ state: 'idle' });
      return;
    }
    setDiff({ state: 'loading' });
    try {
      setDiff({ state: 'ready', data: await loadDiff() });
    } catch (err) {
      setDiff({ state: 'error', error: err instanceof Error ? err.message : 'The changes could not be loaded.' });
    }
  };

  return (
    <article id={`approval-${a.id}`} className={`approval approval-${a.status} ${focused ? 'approval-focused' : ''}`} aria-labelledby={headId} data-testid="approval-card">
      <header className="approval-head">
        <h3 id={headId} className="approval-kind">
          {standing ? 'Away mode: team branch pushes approved in advance' : enforced ? 'Push to GitHub' : 'Publish something'}
          <span className="sr-only"> requested by {isolateName(agentName)}</span>
        </h3>
        {standing ? (
          <span className="badge badge-warn" title="Recorded by the hub when you started away mode with team-branches.">
            Standing approval
          </span>
        ) : covered ? (
          <span className="badge badge-warn" title="Pushed without asking, under the standing approval of an away mode session.">
            Approved in advance
          </span>
        ) : null}
        {standing ? null : enforced ? (
          <span className="badge badge-ok" title="The hub pushes exactly the commit shown, and nothing else.">
            Enforced by the hub
          </span>
        ) : (
          <span className="badge badge-danger" title="The app cannot check what the agent then publishes.">
            Not enforced
          </span>
        )}
        <span className={`approval-status status-${a.status}`}>{statusLabel}</span>
      </header>

      <dl className="approval-facts">
        <div>
          <dt>Asked by</dt>
          <dd className="approval-who">
            <Avatar name={agentName} provider={agent?.provider} size={22} />
            <span>
              <SafeName text={agentName} /> <code>@{a.agentId}</code>
              {agent && <span className="muted"> · {PROVIDER_LABEL[agent.provider]}</span>}
              {agent?.teamRoomId && <span className="muted"> · team helper</span>}
              {!agent && <span className="muted"> · agent no longer exists</span>}
            </span>
          </dd>
        </div>
        <div>
          <dt>Room</dt>
          <dd>
            {room ? (
              <a href={routeHash({ name: 'room', roomId: room.id })} className={room.team ? 'sys-ref' : undefined}>
                {room.team ? (
                  <>
                    <span className="sys-ref-kind">Team</span>
                    <q className="sys-ref-name">
                      <SafeName text={room.name} />
                    </q>
                  </>
                ) : (
                  <SafeName text={room.name} />
                )}
              </a>
            ) : (
              <span className="muted">Deleted room</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Asked at</dt>
          <dd>
            <time dateTime={a.createdAt}>{formatWhen(a.createdAt)}</time>
          </dd>
        </div>
        {enforced && (
          <>
            <div>
              <dt>Branch</dt>
              <dd>
                <code className="approval-branch">
                  <Safe text={a.push.branch} />
                </code>
              </dd>
            </div>
            <div>
              <dt>Remote</dt>
              <dd>
                <code>
                  <Safe text={a.push.remote} />
                </code>
              </dd>
            </div>
            <div>
              <dt>Commit</dt>
              <dd>
                <code title={a.push.commit}>
                  <Safe text={shortHash(a.push.commit)} />
                </code>
                <span className="muted"> · {hubSaysNotPushed ? 'the hub says it was not pushed; its reason is below' : COMMIT_NOTE[a.status]}</span>
              </dd>
            </div>
          </>
        )}
      </dl>

      {enforced && (
        <section className="approval-files" aria-label="Files in this push">
          <h4>
            Files ({a.push.files.length}) <span className="muted">· listed by the hub</span>
          </h4>
          {a.push.files.length === 0 ? (
            <p className="muted">No files.</p>
          ) : (
            <ul>
              {a.push.files.map((f) => (
                <li key={f}>
                  <code>
                    <Safe text={f} />
                  </code>
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="btn btn-sm" aria-expanded={diff.state === 'ready'} onClick={() => void showDiff()} disabled={diff.state === 'loading'}>
            {diff.state === 'ready' ? 'Hide changes' : diff.state === 'loading' ? 'Loading changes…' : 'Show changes'}
          </button>
          {diff.state === 'error' && (
            <p className="error-text" role="alert">
              {diff.error}
            </p>
          )}
          {diff.state === 'ready' && diff.data && <DiffView diff={diff.data} />}
        </section>
      )}

      <section className="agent-text" aria-label={`Written by ${isolateName(agentName)}`}>
        <p className="agent-text-label">
          Written by <SafeName text={agentName} />. Not checked by the app.
        </p>
        <p className="agent-text-title">
          <Safe text={a.title} />
        </p>
        {a.details && (
          <div className="agent-text-body">
            <Safe text={a.details} multiline />
          </div>
        )}
      </section>

      {!enforced && (
        <p className="approval-warning" role="note">
          <strong>Not enforced.</strong> The app cannot check what the agent publishes after you approve. Approving only
          tells the agent it may go ahead; it does not limit what it does. Approve only if you trust this agent with it.
        </p>
      )}

      {pending ? (
        <div
          className="approval-decide"
          onKeyDown={(e) => {
            // Escape anywhere in the decision area (the confirm box, Approve push, the note) cancels.
            if (e.key === 'Escape' && confirming) {
              e.stopPropagation();
              closeConfirm();
            }
          }}
        >
          <label htmlFor={noteId} className="approval-note-label">
            Note to the agent <span className="muted">(optional; sent with your decision)</span>
          </label>
          <textarea
            id={noteId}
            className="textarea"
            rows={2}
            maxLength={NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="For example: not yet, the tests are failing"
          />
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          {enforced && (
            <section id={destId} className="approval-destination" aria-label="Where the code will be sent">
              <p className="approval-destination-label">Approving sends the commit to</p>
              <dl>
                <div>
                  <dt>Remote</dt>
                  <dd>
                    <code>
                      <Safe text={a.push.remote} />
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>Branch</dt>
                  <dd>
                    <code>
                      <Safe text={a.push.branch} />
                    </code>
                  </dd>
                </div>
              </dl>
            </section>
          )}
          <div className="approval-actions">
            <button
              ref={approveRef}
              type="button"
              className="btn btn-primary"
              disabled={busy !== null}
              aria-describedby={enforced ? destId : undefined}
              aria-expanded={enforced ? confirming : undefined}
              aria-controls={enforced && confirming ? confirmId : undefined}
              onClick={(e) => {
                if (!enforced) return void decide('approve');
                // The second click of a double click neither confirms nor closes what the first opened.
                if (e.detail > 1) return;
                if (confirming) closeConfirm();
                else openConfirm();
              }}
            >
              {busy === 'approve' ? 'Approving…' : enforced ? 'Approve push' : 'Approve'}
            </button>
            <button type="button" className="btn btn-danger" disabled={busy !== null} onClick={() => void decide('reject')}>
              {busy === 'reject' ? 'Rejecting…' : 'Reject'}
            </button>
          </div>
          {enforced && confirming && (
            <section
              id={confirmId}
              className="approval-confirm"
              role="group"
              aria-label="Confirm the push"
            >
              <p className="approval-confirm-text">
                Push commit{' '}
                <code title={a.push.commit}>
                  <Safe text={shortHash(a.push.commit)} />
                </code>{' '}
                to
              </p>
              <dl>
                <div>
                  <dt>Remote</dt>
                  <dd>
                    <code>
                      <Safe text={a.push.remote} />
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>Branch</dt>
                  <dd>
                    <code>
                      <Safe text={a.push.branch} />
                    </code>
                  </dd>
                </div>
              </dl>
              <div className="approval-actions">
                <button ref={confirmRef} type="button" className="btn btn-primary" aria-disabled={!armed} onClick={confirmPush}>
                  Yes, push it
                </button>
                <button type="button" className="btn btn-ghost" onClick={closeConfirm}>
                  Cancel
                </button>
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="approval-outcome">
          {a.status === 'pushing' && (
            <p className="approval-pushing" role="status">
              <span className="approval-pushing-dot" aria-hidden="true" />
              <strong>Pushing now.</strong> You approved{covered ? ' in advance' : ''}; the hub is sending the commit to the remote. This says
              Approved once the hub has confirmed the commit is there.
            </p>
          )}
          {a.status === 'failed' && !hubSaysNotPushed && (
            <p className="approval-warning" role="note">
              <strong>The hub could not confirm the push.</strong> Part of it, or all of it, may have reached the remote: check the branch there
              before asking for the push again.
            </p>
          )}
          <p>
            {/* Pushing and failed pushes were approved: the status says what happened after. */}
            <strong>{a.status === 'pushing' || a.status === 'failed' ? 'Approved' : STATUS_LABEL[a.status]}</strong>
            {a.decidedAt && (
              <>
                {' '}
                at <time dateTime={a.decidedAt}>{formatWhen(a.decidedAt)}</time>
              </>
            )}
            {a.status === 'pushing' ? '; pushing now.' : a.status === 'failed' ? (hubSaysNotPushed ? '; not pushed, says the hub.' : '; push not confirmed.') : '.'}
          </p>
          {standing && (
            <p className="approval-warning" role="note">
              While its away mode session runs, pushes to that session&rsquo;s own team branches happen without asking. It covers nothing else, and it
              ends with the session.
            </p>
          )}
          {earlierNote && (
            <p className="approval-outcome-note">
              <span className="muted">{covered ? 'From the hub: ' : a.status === 'expired' ? 'Reason: ' : a.status === 'failed' && !failure ? 'Details: ' : 'Your note: '}</span>
              <Safe text={earlierNote} multiline />
            </p>
          )}
          {failure && (
            <p className="approval-outcome-note">
              <span className="muted">Reason from the hub: </span>
              <Safe text={failure.reason} multiline />
            </p>
          )}
        </div>
      )}
    </article>
  );
}
