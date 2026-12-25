import type { ApprovalDiff } from '../../api/types';
import { Safe } from '../../lib/safeText';

const STATUS: Record<ApprovalDiff['files'][number]['status'], string> = {
  added: 'added',
  modified: 'changed',
  deleted: 'deleted',
  renamed: 'renamed',
};

function lineClass(l: string): string {
  if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ')) return 'diff-meta';
  if (l.startsWith('@@')) return 'diff-hunk';
  if (l.startsWith('+')) return 'diff-add';
  if (l.startsWith('-')) return 'diff-del';
  return '';
}

/** The hub's own diff for a push. File contents are untrusted and shown only as text. */
/** Lines drawn at most; a longer patch is cut on screen, with the same warning as a cut from the hub. */
export const MAX_DIFF_LINES = 5000;

export function DiffView({ diff }: { diff: ApprovalDiff }) {
  const all = diff.patch ? diff.patch.replace(/\n$/, '').split('\n') : [];
  const cutHere = all.length > MAX_DIFF_LINES;
  const lines = cutHere ? all.slice(0, MAX_DIFF_LINES) : all;
  const cut = diff.truncated || cutHere;
  const totalAdd = diff.files.reduce((n, f) => n + f.additions, 0);
  const totalDel = diff.files.reduce((n, f) => n + f.deletions, 0);
  return (
    <div className="diff">
      <p className="diff-summary muted">
        {diff.base ? (
          <>
            Compared with <code title={diff.base}>{diff.base.slice(0, 12)}</code>, already on {diff.remote}.
          </>
        ) : (
          <>The branch is not on {diff.remote} yet, so every file is new there.</>
        )}{' '}
        {diff.files.length} {diff.files.length === 1 ? 'file' : 'files'}, <span className="diff-add-n">+{totalAdd}</span>{' '}
        <span className="diff-del-n">−{totalDel}</span>.
      </p>
      {cut && (
        <div className="banner banner-danger diff-truncated" role="alert">
          <strong>Some changes are not shown.</strong> The diff was too long and was cut off below
          {cutHere && !diff.truncated ? ` (this page shows the first ${MAX_DIFF_LINES.toLocaleString()} lines)` : ''}. The file
          list is complete, but you have not seen every change. Review the branch in full before approving.
        </div>
      )}
      <table className="diff-files">
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col">Change</th>
            <th scope="col" className="num">
              Lines
            </th>
          </tr>
        </thead>
        <tbody>
          {diff.files.map((f) => (
            <tr key={f.path}>
              <td>
                <code>
                  {f.oldPath && f.oldPath !== f.path ? (
                    <>
                      <Safe text={f.oldPath} /> → <Safe text={f.path} />
                    </>
                  ) : (
                    <Safe text={f.path} />
                  )}
                </code>
              </td>
              <td>{STATUS[f.status]}</td>
              <td className="num">
                {f.binary ? (
                  <span className="muted">binary</span>
                ) : (
                  <>
                    <span className="diff-add-n">+{f.additions}</span> <span className="diff-del-n">−{f.deletions}</span>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {lines.length > 0 && (
        <pre className="diff-patch" tabIndex={0} aria-label="Changes">
          {lines.map((l, i) => (
            <span key={i} className={lineClass(l)}>
              {/* v1.25: hidden and direction characters in file contents are shown as [U+XXXX]. */}
              <Safe text={l + '\n'} multiline />
            </span>
          ))}
          {cut && <span className="diff-cut">… cut off here: the rest of the changes are not shown …</span>}
        </pre>
      )}
    </div>
  );
}
