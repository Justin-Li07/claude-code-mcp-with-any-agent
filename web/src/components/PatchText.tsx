import { memo, type ReactNode } from 'react';
import { Safe } from '../lib/safeText';
import './patchText.css';

/** How a line of a diff is coloured. The line itself always keeps its own first character. */
export type PatchKind = '' | 'diff-meta' | 'diff-hunk' | 'diff-add' | 'diff-del';

export interface PatchLine {
  text: string;
  kind: PatchKind;
}

/**
 * The lines of a unified diff, shared by the approvals diff and the Grok Bot code review. File
 * contents are untrusted: each line is plain text in its own isolated element, with hidden and
 * direction characters shown as [U+XXXX] (contract v1.25). `wrap` breaks long lines instead of
 * scrolling sideways, so nothing can hide far to the right.
 */
export const PatchText = memo(function PatchText({ lines, label, wrap, children }: { lines: PatchLine[]; label: string; wrap?: boolean; children?: ReactNode }) {
  return (
    <pre className={wrap ? 'diff-patch diff-patch-wrap' : 'diff-patch'} tabIndex={0} aria-label={label}>
      {lines.map((l, i) => (
        <span key={i} className={l.kind}>
          <Safe text={l.text + '\n'} multiline />
        </span>
      ))}
      {children}
    </pre>
  );
});
