import type { PatchKind, PatchLine } from '../../components/PatchText';

/**
 * Where one page of a diff stopped, so the next one continues with the right colours. Pages may be
 * cut anywhere, even inside a line. Counting the hunk's lines (not looking only at the first
 * characters) keeps an added line such as "++ x" from passing for the diff's own "+++ x" header.
 */
export interface PatchCursor {
  /** Lines of the open hunk still to come. */
  oldLeft: number;
  newLeft: number;
  /** The start of a last line that has no end yet; null if the page ended with a whole line. */
  tail: string | null;
}

export const PATCH_START: PatchCursor = { oldLeft: 0, newLeft: 0, tail: null };

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
/** Enough of an unfinished line to read a hunk header from. */
const TAIL_MAX = 200;

function step(line: string, c: PatchCursor): { kind: PatchKind; next: PatchCursor } {
  const { oldLeft, newLeft } = c;
  const to = (kind: PatchKind, o: number, n: number) => ({ kind, next: { oldLeft: Math.max(0, o), newLeft: Math.max(0, n), tail: null } });
  if (oldLeft > 0 || newLeft > 0) {
    if (line.startsWith('+')) return to('diff-add', oldLeft, newLeft - 1);
    if (line.startsWith('-')) return to('diff-del', oldLeft - 1, newLeft);
    if (line.startsWith('\\')) return to('diff-meta', oldLeft, newLeft);
    return to('', oldLeft - 1, newLeft - 1);
  }
  const m = HUNK.exec(line);
  if (m) return to('diff-hunk', Number(m[1] ?? 1), Number(m[2] ?? 1));
  // Outside a hunk only the diff's own lines are expected. An added or removed line still looks like one.
  if (/^\+(?!\+\+ )/.test(line)) return to('diff-add', 0, 0);
  if (/^-(?!-- )/.test(line)) return to('diff-del', 0, 0);
  return to('diff-meta', 0, 0);
}

/** The lines of one page, and where it stopped. `continues`: its first line began on the page before. */
export function readPatchPage(text: string, from: PatchCursor = PATCH_START): { lines: PatchLine[]; end: PatchCursor; continues: boolean } {
  const continues = from.tail !== null;
  if (!text) return { lines: [], end: from, continues: false };
  const raw = text.split('\n');
  const complete = raw[raw.length - 1] === '';
  if (complete) raw.pop();
  const lines: PatchLine[] = [];
  let c = from;
  raw.forEach((line, i) => {
    const whole = i === 0 && from.tail !== null ? from.tail + line : line;
    const { kind, next } = step(whole, c);
    lines.push({ text: line, kind });
    c = i === raw.length - 1 && !complete ? { oldLeft: c.oldLeft, newLeft: c.newLeft, tail: whole.slice(0, TAIL_MAX) } : next;
  });
  return { lines, end: c, continues };
}
