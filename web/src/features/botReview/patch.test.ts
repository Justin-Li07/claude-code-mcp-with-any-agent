import { describe, expect, it } from 'vitest';
import { PATCH_START, readPatchPage } from './patch';

const FULL = [
  'diff --git a/x b/x',
  '--- a/x',
  '+++ b/x',
  '@@ -1,3 +1,4 @@',
  ' same',
  '-- old header look-alike',
  '-gone',
  '+++ new header look-alike',
  '+@@ -1 +1 @@',
  '+last',
  '\\ No newline at end of file',
  '@@ -9 +10 @@ fn()',
  '-a',
  '+b',
  '',
].join('\n');
const KINDS = ['diff-meta', 'diff-meta', 'diff-meta', 'diff-hunk', '', 'diff-del', 'diff-del', 'diff-add', 'diff-add', 'diff-add', 'diff-meta', 'diff-hunk', 'diff-del', 'diff-add'];

describe('readPatchPage', () => {
  it('counts the hunk, so an added or removed line cannot pass for a header', () => {
    const r = readPatchPage(FULL);
    expect(r.lines.map((l) => l.kind)).toEqual(KINDS);
    expect(r.end).toEqual(PATCH_START);
  });

  it('gives the same colours wherever the pages are cut, and loses no character', () => {
    for (let at = 1; at < FULL.length; at++) {
      const a = readPatchPage(FULL.slice(0, at));
      const b = readPatchPage(FULL.slice(at), a.end);
      const cutInLine = FULL[at - 1] !== '\n';
      expect(b.continues).toBe(cutInLine);
      const kinds = [...a.lines.slice(0, cutInLine ? -1 : undefined), ...b.lines].map((l) => l.kind);
      expect(kinds, `cut at ${at}`).toEqual(KINDS);
      const text = a.lines.map((l) => l.text).join('\n') + (cutInLine ? '' : '\n') + b.lines.map((l) => l.text).join('\n') + '\n';
      expect(text).toBe(FULL);
    }
  });

  it('an empty diff has no lines', () => {
    expect(readPatchPage('').lines).toEqual([]);
  });
});
