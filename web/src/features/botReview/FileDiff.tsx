import { useCallback, useEffect, useRef, useState } from 'react';
import { PatchText, type PatchLine } from '../../components/PatchText';
import { Safe } from '../../lib/safeText';
import type { RoomController } from '../../state/roomController';
import { Pager } from './parts';
import { PATCH_START, readPatchPage, type PatchCursor } from './patch';
import { fileStatusText, pageErrorText, reviewKind } from './texts';
import type { BotCommitFile } from './types';

/** Lines put on the page at once. A page of a diff can hold 24,000 empty lines, which would stall the browser. */
export const LINES_AT_ONCE = 2000;

interface Loaded {
  lines: PatchLine[];
  end: PatchCursor;
  continues: boolean;
  binary: boolean;
  truncated: boolean;
}

/** One file's changes, a page at a time. Mount it anew (key) for another file or commit. */
export function FileDiff({ ctl, commit, file, onBack }: { ctl: RoomController; commit: string; file: BotCommitFile; onBack: () => void }) {
  // Pages seen so far. A commit never changes, so a page is fetched once; Next goes one page at a
  // time, so the page before is always here to continue from.
  const seen = useRef(new Map<number, Loaded>());
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [shown, setShown] = useState(LINES_AT_ONCE);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{ text: string; page: number } | null>(null);
  const asked = useRef(0);
  const backRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(
    async (n: number) => {
      const mine = ++asked.current;
      setError(null);
      if (!seen.current.has(n)) {
        setBusy(true);
        try {
          const r = await ctl.botCommitPage(commit, { file: file.path, page: n });
          if (mine !== asked.current) return;
          const text = typeof r.diff === 'string' ? r.diff : '';
          seen.current.set(n, { ...readPatchPage(text, n === 1 ? PATCH_START : seen.current.get(n - 1)?.end), binary: r.binary === true, truncated: r.truncated === true });
          setPages(Math.max(n, r.pages));
        } catch (err) {
          if (mine === asked.current) {
            setError({ text: pageErrorText(err), page: n });
            setBusy(false);
          }
          return;
        }
      }
      setBusy(false);
      setShown(LINES_AT_ONCE);
      setPage(n);
    },
    [commit, ctl, file.path],
  );

  useEffect(() => {
    backRef.current?.focus();
    void load(1);
    return () => void asked.current++;
  }, [load]);

  const kind = reviewKind(file.review);
  const p = seen.current.get(page);
  const pager = <Pager page={page || 1} pages={pages} busy={busy} what="the changes in this file" onPage={(n) => void load(n)} />;
  const left = p ? p.lines.length - shown : 0;
  return (
    <div className="br-diff" aria-busy={busy}>
      <button type="button" className="btn btn-sm" onClick={onBack} ref={backRef}>
        ← All files
      </button>
      <h3 className="br-diff-file">
        <code>
          <Safe text={file.path} />
        </code>{' '}
        <span className="br-status">{fileStatusText(file.status)}</span>
      </h3>
      {file.review !== null && (
        <p className="br-why">
          <strong>{kind.label}.</strong> {kind.why}
          {!kind.known && (
            <>
              {' '}
              <code>
                <Safe text={file.review} />
              </code>
            </>
          )}
        </p>
      )}
      {busy && !p && <p role="status">Loading the changes…</p>}
      {error && (
        <p className="error-text" role="alert">
          {error.text}{' '}
          <button type="button" className="btn-link" onClick={() => void load(error.page)}>
            Try again
          </button>
        </p>
      )}
      {p && (
        <>
          {p.truncated && (
            <div className="banner banner-danger diff-truncated" role="alert">
              <strong>Some changes are not shown.</strong> This file is longer than the app shows, so you cannot see all of it here.
            </div>
          )}
          {p.binary && (
            <div className="banner banner-warn br-block" role="note">
              This file is not plain text (for example a picture or a program). What it does cannot be judged from what is shown here.
            </div>
          )}
          {pager}
          {p.continues && <p className="br-partial">The first line continues the last line of the page before.</p>}
          {p.lines.length > 0 ? (
            <PatchText label="Changes in this file" lines={left > 0 ? p.lines.slice(0, shown) : p.lines} wrap>
              {p.truncated && page >= pages && <span className="diff-cut">… cut off here: the rest of the changes are not shown …</span>}
            </PatchText>
          ) : (
            <p className="br-none">There are no changed lines to show. The file may be empty, not text, or only changed in kind.</p>
          )}
          {left > 0 && (
            <p className="br-more">
              Lines 1 to {shown.toLocaleString('en-US')} of {p.lines.length.toLocaleString('en-US')} on this page are shown.{' '}
              <button type="button" className="btn btn-sm" onClick={() => setShown((x) => x + LINES_AT_ONCE)}>
                Show more lines
              </button>
            </p>
          )}
          {p.lines.length > 20 && pager}
        </>
      )}
    </div>
  );
}
