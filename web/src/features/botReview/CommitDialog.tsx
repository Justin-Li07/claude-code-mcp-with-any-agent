import { useEffect, useRef, useState } from 'react';
import { Modal } from '../../components/Modal';
import { Safe } from '../../lib/safeText';
import type { RoomController } from '../../state/roomController';
import { FileDiff } from './FileDiff';
import { FilesPanel } from './FilesPanel';
import { CommitFacts, type Agents } from './parts';
import { isFullHash, plural, problemText, shortHash, stateText } from './texts';
import { sameEntry, type BotCommit, type BotCommitFile } from './types';

interface Props {
  ctl: RoomController;
  /** As it was when opened. */
  opened: BotCommit;
  /** The room's list now. */
  commits: BotCommit[];
  agents: Agents;
  onOpen: (c: BotCommit) => void;
  onAccept: (c: BotCommit) => void;
  onClose: () => void;
}

/** One commit: its state, its files and their changes. Mount it anew (key) for another commit. */
export function CommitDialog({ ctl, opened, commits, agents, onOpen, onAccept, onClose }: Props) {
  const live = commits.find((c) => sameEntry(c, opened));
  const last = useRef(opened);
  if (live) last.current = live;
  const c = last.current;
  const newer = live ? undefined : commits.find((x) => x.branch === c.branch);
  const [file, setFile] = useState<BotCommitFile | null>(null);
  const [filesPage, setFilesPage] = useState(0);
  const topRef = useRef<HTMLDivElement>(null);
  const wasFile = useRef(false);

  useEffect(() => {
    // Back from a file: its button was hidden meanwhile, so start at the top of the list.
    if (wasFile.current && !file) topRef.current?.focus();
    wasFile.current = !!file;
  }, [file, filesPage]);

  return (
    <Modal title={`Grok Bot code, commit ${shortHash(c.commit)}`} onClose={onClose} wide>
      <div className="br-dialog">
        {!live && (
          <div className="banner banner-warn br-block" role="alert">
            <strong>This commit is no longer in the list.</strong>{' '}
            {newer ? (
              <>
                There is another commit on the same branch now. What you see below is the old one.{' '}
                <button type="button" className="btn btn-sm" onClick={() => onOpen(newer)}>
                  Show the newer commit
                </button>
              </>
            ) : (
              'It was merged after its review, or removed. What you see below is how it was before.'
            )}
          </div>
        )}
        {file ? (
          <FileDiff key={file.path} ctl={ctl} commit={c.commit} file={file} onBack={() => setFile(null)} />
        ) : (
          <>
            {live && <StateLine commit={c} />}
            <CommitFacts commit={c} agents={agents} full />
            {c.conflicts.length > 0 && <Conflicts paths={c.conflicts} />}
            {live && c.state === 'in_folder' && <Choices commit={c} onAccept={() => onAccept(c)} />}
          </>
        )}
        {/* Kept while a file is open, so its page of the list is still there afterwards. */}
        <div hidden={!!file} ref={topRef} tabIndex={-1} className="br-files-wrap">
          <h3>Files</h3>
          <p className="muted">Choose a file to see what changed in it.</p>
          <FilesPanel
            ctl={ctl}
            commit={c}
            onOpen={(f) => {
              setFilesPage((n) => n + 1);
              setFile(f);
            }}
          />
        </div>
      </div>
    </Modal>
  );
}

export function StateLine({ commit: c }: { commit: BotCommit }) {
  const t = stateText(c);
  const why = c.problem ? problemText(c.problem) : null;
  return (
    <>
      <p className="br-what">
        {t.what} {t.next}
      </p>
      {c.problem && (
        <p className="br-problem">
          <strong>Why the last merge failed:</strong>{' '}
          {why ?? (
            <>
              the app gave a reason this page does not know:{' '}
              <code>
                <Safe text={c.problem} />
              </code>
              . Nothing was merged.
            </>
          )}
        </p>
      )}
    </>
  );
}

function Conflicts({ paths }: { paths: string[] }) {
  return (
    <section className="br-conflicts" aria-label="Files in conflict">
      <h3>{plural(paths.length, 'file', 'files')} in conflict</h3>
      <ul className="br-files">
        {paths.map((p, i) => (
          <li key={i}>
            <code className="br-path">
              <Safe text={p} />
            </code>
          </li>
        ))}
      </ul>
      {paths.length >= 200 && <p className="br-partial">There may be more: only the first 200 are listed.</p>}
    </section>
  );
}

/** Why the agents do not work, and both ways out. */
export function BlockedWhy() {
  return (
    <>
      An agent that works in this folder could run this code by accident, for example by starting the project’s tests. So the agents on this computer
      take no turns here for now. Grok Bots are not affected: they work in their own cloud.
    </>
  );
}

function Choices({ commit: c, onAccept }: { commit: BotCommit; onAccept: () => void }) {
  return (
    <section className="br-choices" aria-labelledby="br-choices-h">
      <h3 id="br-choices-h">What you can do</h3>
      <p>
        <BlockedWhy />
      </p>
      <ul>
        <li>
          <strong>You do not have to accept anything.</strong> Once this commit is removed from the folder, the agents work again by themselves. Someone
          who knows Git can do that. You can also leave everything as it is.
        </li>
        <li>
          You can take the risk and let the agents work with this code although nobody reviewed it.{' '}
          {isFullHash(c.commit) ? (
            <button type="button" className="btn-link" onClick={onAccept}>
              Accept without review…
            </button>
          ) : (
            'That is not possible here, because the app did not give a full commit number.'
          )}
        </li>
      </ul>
    </section>
  );
}
