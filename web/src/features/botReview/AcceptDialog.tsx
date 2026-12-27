import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import { ApiError } from '../../api/client';
import { Modal } from '../../components/Modal';
import { reveal } from '../../lib/reveal';
import { useStore } from '../../state/hooks';
import type { RoomController } from '../../state/roomController';
import { FilesPanel } from './FilesPanel';
import { CommitFacts, type Agents } from './parts';
import { isFullHash } from './texts';
import { ACCEPT_PHRASE, sameEntry, type BotCommit } from './types';

/** The accept button ignores presses this soon after it becomes usable. */
export const ACCEPT_ARM_MS = 600;

export type AcceptResult = 'cancelled' | 'accepted' | 'changed' | 'gone' | 'unknown';

interface Props {
  ctl: RoomController;
  /** Exactly what the owner is asked about. Any change to it ends the question. */
  commit: BotCommit;
  agents: Agents;
  onDone: (r: AcceptResult) => void;
}

/** Everything the owner was shown, so that a change to any of it can be seen. */
const signature = (c: BotCommit) => JSON.stringify(c);

/**
 * The owner's own decision to let agents run code nobody reviewed. The only place that sends it.
 * It takes a tick, then a press of a button that is off until then and for a moment after. Enter,
 * Escape, a double click and a click outside never accept; the safe button has the focus.
 */
export function AcceptDialog({ ctl, commit, agents, onDone }: Props) {
  const s = useStore(ctl.store);
  const asked = useRef(signature(commit));
  const held = s.botCommits.find((c) => sameEntry(c, commit));
  const same = commit.state === 'in_folder' && isFullHash(commit.commit) && !!held && signature(held) === asked.current;
  // Only while the list is known to be up to date.
  const live = s.conn === 'live' && !s.botCommitsFailed;
  const [ticked, setTicked] = useState(false);
  const [armed, setArmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set before the request leaves: from then on, a change in the list may be our own doing. */
  const sent = useRef(false);
  const tickedAt = useRef(0);
  const done = useRef(onDone);
  done.current = onDone;
  const id = useId();

  useEffect(() => {
    if (!same && !sent.current) done.current('changed');
  }, [same]);

  useEffect(() => {
    setArmed(false);
    if (!ticked) return;
    const t = setTimeout(() => setArmed(true), ACCEPT_ARM_MS);
    return () => clearTimeout(t);
  }, [ticked]);

  const accept = async (e: MouseEvent<HTMLButtonElement>) => {
    if (e.detail > 1 || sent.current || !ticked || !armed || Date.now() - tickedAt.current < ACCEPT_ARM_MS) return;
    // Look at the list as it is this moment, not as it was last drawn.
    const now = ctl.state;
    if (now.conn !== 'live' || now.botCommitsFailed) return;
    const c = now.botCommits.find((x) => sameEntry(x, commit));
    if (!c || c.state !== 'in_folder' || !isFullHash(c.commit) || signature(c) !== asked.current) {
      done.current('changed');
      return;
    }
    sent.current = true;
    setSending(true);
    setError(null);
    try {
      await ctl.acceptBotCommit(c.commit, ACCEPT_PHRASE);
      void ctl.refreshBotCommits();
      done.current('accepted');
    } catch (err) {
      void ctl.refreshBotCommits();
      if (err instanceof ApiError && (err.code === 'not_in_folder' || err.status === 404)) return done.current('gone');
      if (!(err instanceof ApiError) || err.status === 0) return done.current('unknown');
      // Refused: ask from the start again.
      sent.current = false;
      setSending(false);
      setTicked(false);
      setError(
        err.code === 'confirmation_needed'
          ? 'The app did not take this as your confirmation, so nothing was accepted. Read it again before you decide.'
          : `Nothing was accepted: ${reveal(err.message)}`,
      );
      const after = ctl.state.botCommits.find((x) => sameEntry(x, commit));
      if (!after || signature(after) !== asked.current) done.current('changed');
    }
  };

  // While the request is on its way there is nothing left to cancel; its answer closes the dialog.
  const cancel = () => {
    if (!sent.current) done.current('cancelled');
  };

  if (!same && !sent.current) return null;
  return (
    <Modal title="Accept code that nobody reviewed?" onClose={cancel} wide>
      <div className="br-dialog br-accept">
        <div className="banner banner-danger br-block">
          <p>
            <strong>No agent has reviewed this code.</strong> If you accept it, agents may run it on this computer, with access to your files.
          </p>
          <p>
            <strong>This counts for every room</strong>, not only this one, and there is no button to take it back.
          </p>
        </div>
        <p>If you are not sure, do not accept. Nothing is lost: the agents here wait, and work again once the commit is removed from the folder.</p>
        <CommitFacts commit={commit} agents={agents} full />
        <h3>Files in this commit</h3>
        <div className="br-accept-files" tabIndex={0} role="group" aria-label="Files in this commit">
          <FilesPanel ctl={ctl} commit={commit} />
        </div>
        <label className="br-tick">
          <input
            type="checkbox"
            checked={ticked}
            disabled={sending}
            onChange={(e) => {
              tickedAt.current = Date.now();
              setTicked(e.target.checked);
            }}
          />
          <span>I understand that nobody reviewed this code and that agents may run it on this computer.</span>
        </label>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        {!live && (
          <p className="error-text" role="status">
            The app cannot check right now whether this is still up to date, so it cannot be accepted. Wait for the connection, or close this and try again.
          </p>
        )}
        <div className="br-accept-actions">
          <button type="button" className="btn btn-primary" data-autofocus onClick={cancel} disabled={sending}>
            Do not accept
          </button>
          <button
            type="button"
            className="btn br-accept-btn"
            disabled={!ticked || sending || !live}
            aria-disabled={!armed || undefined}
            aria-describedby={`${id}-key`}
            onKeyDown={(e) => {
              // Enter is pressed by habit; only the space bar or a click may accept.
              if (e.key === 'Enter') e.preventDefault();
            }}
            onClick={(e) => void accept(e)}
          >
            {sending ? 'Accepting…' : 'Accept unreviewed code'}
          </button>
          <p id={`${id}-key`} className="br-key muted">
            Tick the box first. On the keyboard, the space bar presses this button; Enter does not.
          </p>
        </div>
      </div>
    </Modal>
  );
}
