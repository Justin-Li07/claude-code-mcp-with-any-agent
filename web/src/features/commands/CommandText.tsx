import { useMemo, type Ref } from 'react';
import { revealParts, token } from '../../lib/safeText';

/** Blank characters the shared helper leaves alone, because in ordinary text they are harmless. Here every blank must be a plain space. */
const ODD_BLANK = /[\p{Zs}\u2800]/u;

type Piece = string | { mark: string; title: string };

/** The whole command, with each line break marked and each hidden character or unusual blank as [U+XXXX]. Nothing is left out. */
export function commandPieces(command: string): Piece[] {
  const out: Piece[] = [];
  const lines = command.split('\n');
  lines.forEach((line, i) => {
    for (const p of revealParts(line)) {
      if (p.hidden) {
        out.push({ mark: p.text, title: 'A hidden or control character, shown by the app' });
        continue;
      }
      let run = '';
      for (const c of p.text) {
        if (c === ' ' || !ODD_BLANK.test(c)) {
          run += c;
          continue;
        }
        if (run) out.push(run);
        run = '';
        out.push({ mark: token(c.codePointAt(0)!), title: 'An unusual blank character, shown by the app' });
      }
      if (run) out.push(run);
    }
    if (i < lines.length - 1) out.push({ mark: '↵', title: 'A line break, shown by the app' }, '\n');
  });
  return out;
}

export interface CommandFacts {
  lines: number;
  characters: number;
  /** Hidden characters and unusual blanks, not line breaks. */
  hidden: number;
  /** Many spaces in a row: the rest of the command may look like it is not there. */
  gap: boolean;
}

export function commandFacts(command: string): CommandFacts {
  return {
    lines: command.split('\n').length,
    characters: Array.from(command).length,
    hidden: commandPieces(command).filter((p) => typeof p !== 'string' && p.mark !== '↵').length,
    gap: / {10,}/.test(command),
  };
}

/** Complete, wrapped, and scrolling by itself when it is long. It can take the keyboard focus, to scroll with the arrow keys. */
export function CommandText({ command, label, boxRef, small }: { command: string; label: string; boxRef?: Ref<HTMLPreElement>; small?: boolean }) {
  const pieces = useMemo(() => commandPieces(command), [command]);
  return (
    <pre ref={boxRef} className={`cmd-text ${small ? 'cmd-text-small' : ''}`} tabIndex={0} role="group" aria-label={label}>
      <code>
        {pieces.map((p, i) =>
          typeof p === 'string' ? (
            p
          ) : (
            <span key={i} className="hidden-char" title={p.title}>
              {p.mark}
            </span>
          ),
        )}
      </code>
    </pre>
  );
}
