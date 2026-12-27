import { useCallback, useEffect, useRef, useState } from 'react';
import type { RoomController } from '../../state/roomController';
import { FileGroups, Pager } from './parts';
import { pageErrorText, plural } from './texts';
import { FILES_PER_PAGE, readFiles, type BotCommit, type BotCommitFile } from './types';

/** The commit's files. The first 200 come with the commit; the rest are fetched a page at a time. */
export function FilesPanel({ ctl, commit: c, onOpen }: { ctl: RoomController; commit: BotCommit; onOpen?: (f: BotCommitFile) => void }) {
  const total = Math.max(c.totalFiles, c.files.length);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(Math.max(1, Math.ceil(total / FILES_PER_PAGE)));
  const [files, setFiles] = useState<BotCommitFile[]>(c.files);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; page: number } | null>(null);
  const asked = useRef(0);
  useEffect(() => () => void asked.current++, []);

  const load = useCallback(
    async (n: number) => {
      const mine = ++asked.current;
      setError(null);
      if (n === 1) {
        setBusy(false);
        setPage(1);
        setFiles(c.files);
        return;
      }
      setBusy(true);
      try {
        const r = await ctl.botCommitPage(c.commit, { page: n });
        if (mine !== asked.current) return;
        setFiles(readFiles(r.files));
        setPage(n);
        setPages(Math.max(n, r.pages));
      } catch (err) {
        if (mine === asked.current) setError({ text: pageErrorText(err), page: n });
      } finally {
        if (mine === asked.current) setBusy(false);
      }
    },
    [c, ctl],
  );

  if (total === 0)
    return (
      <p className="br-none">
        {c.state === 'in_folder' ? 'Git cannot tell which files belong to this commit, so they cannot be listed here.' : 'This commit changes no files.'}
      </p>
    );
  const pager = <Pager page={page} pages={pages} busy={busy} what="the file list" onPage={(n) => void load(n)} />;
  return (
    <div className="br-files-panel" aria-busy={busy}>
      {pages > 1 && (
        <p className="br-partial">
          {page === 1 ? `Only the first ${c.files.length.toLocaleString('en-US')} of ${plural(total, 'file', 'files')} are shown here.` : `${plural(total, 'file', 'files')} in all.`}{' '}
          The rest are on the other pages.
        </p>
      )}
      {pager}
      {error && (
        <p className="error-text" role="alert">
          {error.text}{' '}
          <button type="button" className="btn-link" onClick={() => void load(error.page)}>
            Try again
          </button>
        </p>
      )}
      <FileGroups files={files} onOpen={onOpen} />
      {files.length > 20 && pager}
    </div>
  );
}
