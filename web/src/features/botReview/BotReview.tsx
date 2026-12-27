import { memo, useEffect, useId, useRef, useState } from 'react';
import { useServices, useStore } from '../../state/hooks';
import type { RoomController } from '../../state/roomController';
import { Safe } from '../../lib/safeText';
import { AcceptDialog, type AcceptResult } from './AcceptDialog';
import { BlockedWhy, CommitDialog, StateLine } from './CommitDialog';
import { CommitFacts, filesText, type Agents } from './parts';
import { plural, shortHash, stateText } from './texts';
import type { BotCommit } from './types';

/** Grok Bot code of the open room that is not merged yet, or is in its folder unreviewed. Nothing if there is none. */
export function BotReview({ ctl }: { ctl: RoomController }) {
  const s = useStore(ctl.store);
  const { app } = useServices();
  useEffect(() => app.subscribeEvents((e) => ctl.takeAppEvent(e)), [app, ctl]);
  if (!s.loaded) return null;
  return <BotReviewSection ctl={ctl} commits={s.botCommits} failed={s.botCommitsFailed} agents={s.agents} />;
}

const RESULT_TEXT: Record<Exclude<AcceptResult, 'cancelled'>, string> = {
  accepted: 'You accepted this commit without a review. Agents may now run its code, in every room.',
  changed: 'Nothing was accepted. The code or its state changed while you were being asked. Look at it again before you decide.',
  gone: 'Nothing was accepted. This commit is no longer waiting for that choice; the list below is up to date.',
  unknown: 'The app did not answer, so it is not known whether the commit was accepted. If it is still listed as in the folder without review, it was not.',
};

type Open = { kind: 'commit' | 'accept'; commit: BotCommit };

const BotReviewSection = memo(function BotReviewSection({ ctl, commits, failed, agents }: { ctl: RoomController; commits: BotCommit[]; failed: boolean; agents: Agents }) {
  const [open, setOpen] = useState<Open | null>(null);
  const [note, setNote] = useState<{ result: Exclude<AcceptResult, 'cancelled'>; commit: string } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const noteRef = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (note) noteRef.current?.focus();
  }, [note]);

  const inFolder = commits.filter((c) => c.state === 'in_folder');
  // The code that stops the agents comes first; otherwise the app's order, oldest first.
  const list = [...inFolder, ...commits.filter((c) => c.state !== 'in_folder')];

  return (
    <>
      {note && (
        <div className={`banner br-note ${note.result === 'accepted' ? 'banner-info' : 'banner-warn'}`} role="status" tabIndex={-1} ref={noteRef}>
          <span>
            {RESULT_TEXT[note.result]} Commit{' '}
            <code>
              <Safe text={shortHash(note.commit)} />
            </code>
            .
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNote(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}
      {failed && (
        <div className="banner banner-warn br-block" role="status">
          The list of Grok Bot code in this room could not be loaded, so what you see may be out of date.{' '}
          <button
            type="button"
            className="btn-link"
            disabled={retrying}
            onClick={() => {
              setRetrying(true);
              void ctl.refreshBotCommits().finally(() => setRetrying(false));
            }}
          >
            Try again
          </button>
        </div>
      )}
      {list.length > 0 && (
        <section className={`br ${inFolder.length ? 'br-blocked' : ''}`} aria-labelledby={`${id}-h`} data-testid="bot-review">
          <h2 id={`${id}-h`} className="br-title">
            {inFolder.length ? 'Agents cannot work here: unreviewed Grok Bot code in the folder' : 'Code from Grok Bots'}
          </h2>
          <p className="sr-only" role="status">
            {plural(commits.length, 'commit', 'commits')} from Grok Bots{inFolder.length ? `, ${inFolder.length} in the folder without review` : ''}.
          </p>
          {inFolder.length > 0 && (
            <p className="br-what">
              <BlockedWhy /> You do not have to accept anything: removing the commit from the folder solves it too.
            </p>
          )}
          <ul className="br-list">
            {list.map((c) => (
              <CommitRow key={`${c.commit} ${c.branch}`} commit={c} agents={agents} onOpen={() => setOpen({ kind: 'commit', commit: c })} />
            ))}
          </ul>
        </section>
      )}
      {open?.kind === 'commit' && (
        <CommitDialog
          key={`${open.commit.commit} ${open.commit.branch}`}
          ctl={ctl}
          opened={open.commit}
          commits={commits}
          agents={agents}
          onOpen={(c) => setOpen({ kind: 'commit', commit: c })}
          onAccept={(c) => {
            setNote(null);
            setOpen({ kind: 'accept', commit: c });
          }}
          onClose={() => setOpen(null)}
        />
      )}
      {open?.kind === 'accept' && (
        <AcceptDialog
          key={`${open.commit.commit} ${open.commit.branch}`}
          ctl={ctl}
          commit={open.commit}
          agents={agents}
          onDone={(result) => {
            setOpen(null);
            if (result !== 'cancelled') setNote({ result, commit: open.commit.commit });
          }}
        />
      )}
    </>
  );
});

function CommitRow({ commit: c, agents, onOpen }: { commit: BotCommit; agents: Agents; onOpen: () => void }) {
  const t = stateText(c);
  return (
    <li className={`br-item br-tone-${t.tone}`}>
      <div className="br-top">
        <span className={`badge br-badge-${t.tone}`}>{t.label}</span>
        <span className="br-id">
          <code>
            <Safe text={shortHash(c.commit)} />
          </code>{' '}
          · {filesText(c)}
        </span>
        <button type="button" className="btn btn-sm" onClick={onOpen}>
          See the files<span className="sr-only"> of commit {shortHash(c.commit)}</span>
        </button>
      </div>
      <StateLine commit={c} />
      <CommitFacts commit={c} agents={agents} />
    </li>
  );
}
