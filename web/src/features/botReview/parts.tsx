import { useId, type ReactNode } from 'react';
import type { Agent } from '../../api/types';
import { formatWhen } from '../../state/afk';
import { Safe, SafeName } from '../../lib/safeText';
import type { BotCommit, BotCommitFile } from './types';
import { fileStatusText, plural, reviewKind, shortHash } from './texts';

export type Agents = Record<string, Agent>;

/** An agent by the app's own records; its id if the app does not have it any more. */
export function Who({ agents, id, none }: { agents: Agents; id: string | null; none: string }) {
  if (id === null) return <>{none}</>;
  const a = agents[id];
  return (
    <>
      {a && (
        <>
          <SafeName text={a.name} />{' '}
        </>
      )}
      <code>
        @<Safe text={id} />
      </code>
    </>
  );
}

const NO_REVIEWER: Record<string, string> = { waiting: 'nobody yet', conflict: 'nobody: no review starts', in_folder: 'nobody' };

/** Who and what, from the app's records. The branch is the bot's own text, so it stands alone in its box. */
export function CommitFacts({ commit: c, agents, full }: { commit: BotCommit; agents: Agents; full?: boolean }) {
  return (
    <dl className="br-facts">
      <dt>Grok Bot</dt>
      <dd>
        <Who agents={agents} id={c.botId} none="the branch names none of your Grok Bots" />
      </dd>
      <dt>Branch</dt>
      <dd>
        <code>
          <Safe text={c.branch} />
        </code>
      </dd>
      {full && (
        <>
          <dt>Commit</dt>
          <dd>
            <code>
              <Safe text={shortHash(c.commit)} />
            </code>
            , in full:{' '}
            <code data-testid="br-full-hash">
              <Safe text={c.commit} />
            </code>
          </dd>
        </>
      )}
      <dt>Asked by</dt>
      <dd>
        <Who agents={agents} id={c.requestedBy} none="not known" />
        {full && c.createdAt && <span className="muted">, {formatWhen(c.createdAt)}</span>}
      </dd>
      <dt>{c.state === 'reviewed' ? 'Reviewed by' : 'Reviewer'}</dt>
      <dd>
        <Who agents={agents} id={c.reviewerId} none={Object.hasOwn(NO_REVIEWER, c.state) ? NO_REVIEWER[c.state] : 'not known'} />
      </dd>
    </dl>
  );
}

/** "12 files, 3 to look at first". */
export function filesText(c: BotCommit): string {
  if (c.totalFiles === 0 && c.files.length === 0) return c.state === 'in_folder' ? 'Git cannot tell which files' : 'no changed files';
  const first = c.files.filter((f) => f.review !== null).length;
  return plural(Math.max(c.totalFiles, c.files.length), 'file', 'files') + (first ? `, ${first.toLocaleString('en-US')} to look at first` : '');
}

/** Files under a heading for each reason, those to look at first on top. With `onOpen` each file is a button. */
export function FileGroups({ files, onOpen }: { files: BotCommitFile[]; onOpen?: (f: BotCommitFile) => void }) {
  const id = useId();
  const groups = new Map<string | null, BotCommitFile[]>();
  for (const f of files) if (f.review !== null) groups.set(f.review, [...(groups.get(f.review) ?? []), f]);
  const others = files.filter((f) => f.review === null);
  if (others.length) groups.set(null, others);
  return (
    <div className="br-groups">
      {[...groups].map(([review, list], g) => {
        const kind = reviewKind(review);
        return (
          <section key={g} className={review === null ? 'br-group' : 'br-group br-group-first'} aria-labelledby={`${id}-${g}`}>
            <h4 id={`${id}-${g}`}>
              {kind.label} <span className="muted">({list.length})</span>
            </h4>
            <p className="br-why">
              {kind.why}
              {!kind.known && review !== null && (
                <>
                  {' '}
                  <code>
                    <Safe text={review} />
                  </code>
                </>
              )}
            </p>
            <ul className="br-files">
              {list.map((f, i) => (
                <li key={i}>
                  <FileLine file={f} onOpen={onOpen} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function FileLine({ file: f, onOpen }: { file: BotCommitFile; onOpen?: (f: BotCommitFile) => void }) {
  const inner: ReactNode = (
    <>
      <code className="br-path">
        <Safe text={f.path} />
      </code>{' '}
      <span className={`br-status br-status-${Object.hasOwn({ added: 1, modified: 1, deleted: 1, type_changed: 1 }, f.status) ? f.status : 'other'}`}>{fileStatusText(f.status)}</span>
    </>
  );
  if (!onOpen) return <div className="br-file">{inner}</div>;
  return (
    <button type="button" className="br-file br-file-btn" onClick={() => onOpen(f)}>
      {inner}
    </button>
  );
}

export function Pager({ page, pages, busy, what, onPage }: { page: number; pages: number; busy: boolean; what: string; onPage: (n: number) => void }) {
  if (pages <= 1) return null;
  return (
    <nav className="br-pager" aria-label={`Pages of ${what}`}>
      <button type="button" className="btn btn-sm" disabled={busy || page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span role="status">
        Page {page.toLocaleString('en-US')} of {pages.toLocaleString('en-US')}
      </span>
      <button type="button" className="btn btn-sm" disabled={busy || page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </nav>
  );
}
