/**
 * Display-only safety for text the hub passes through unchanged (agent, helper, team and room names,
 * request titles, branch names, commit messages, authors, file paths).
 *
 * The rule:
 * - Control, format and invisible characters are shown as a visible token such as [U+202E]:
 *   C0/C1 controls and DEL (Cc), format characters (Cf: direction marks, embeddings, overrides and
 *   isolates, zero-width space, word joiner, BOM, soft hyphen, tags…), line and paragraph separators
 *   (Zl, Zp) and the other default-ignorable code points (Hangul fillers, variation selectors…).
 * - In multi-line text, a line feed, a CR LF pair and a tab stay as they are. In a single-line value
 *   (a name, a branch, a path, a title) they are shown as tokens too.
 * - Three things are kept, because ordinary emoji and scripts need them and they can only join or
 *   restyle the characters next to them:
 *   - a zero-width joiner or non-joiner (U+200D, U+200C) directly between two visible characters that
 *     are letters, marks or emoji (family emoji, Indic conjuncts, Persian half-spaces), or directly
 *     after a combining mark such as a virama, even at the end of a word (Malayalam chillu);
 *   - a variation selector (U+FE00–FE0F, U+E0100–E01EF) directly after a visible character;
 *   - tag characters (U+E0020–E007F) in an emoji tag sequence: right after a black flag U+1F3F4 or
 *     another kept tag, as in the flags of England, Scotland and Wales.
 *   Anything else invisible is shown, even when the text is otherwise ordinary.
 *
 * Isolation: <Safe> renders the result in a <bdi>, so right-to-left text cannot move the words around
 * it. Attributes (aria-label, title) and other plain strings cannot hold a <bdi>: use isolate(), which
 * wraps the revealed text in FIRST STRONG ISOLATE … POP DIRECTIONAL ISOLATE.
 *
 * Never use these on a value that is sent back to the hub: they change only what is displayed.
 */
import type { ReactNode } from 'react';

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const JOINABLE = /[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}]/u;
const MARK = /\p{M}/u;
const ZWJ = 0x200d;
const ZWNJ = 0x200c;
const BLACK_FLAG = 0x1f3f4;

function isVariationSelector(cp: number) {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}
function isTag(cp: number) {
  return cp >= 0xe0020 && cp <= 0xe007f;
}

export function token(cp: number): string {
  return `[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]`;
}

export interface SafeOptions {
  /** Keep line feeds, CR LF pairs and tabs (multi-line text such as commit messages). */
  multiline?: boolean;
}

/** One piece of displayed text: as written, or a token standing for one hidden character. */
export interface SafePart {
  text: string;
  hidden: boolean;
}

/** Splits text into visible runs and tokens for hidden characters. */
export function revealParts(text: string, opts: SafeOptions = {}): SafePart[] {
  const cps = Array.from(text);
  const parts: SafePart[] = [];
  let run = '';
  // Whether each character was kept as written (tokens are not visible characters to join to).
  const kept: boolean[] = [];
  const push = (t: string) => (run += t);
  const hide = (cp: number) => {
    if (run) parts.push({ text: run, hidden: false });
    run = '';
    parts.push({ text: token(cp), hidden: true });
  };
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i];
    const cp = ch.codePointAt(0)!;
    const prev = i > 0 && kept[i - 1] ? cps[i - 1] : null;
    let keep: boolean;
    if (!HIDDEN.test(ch)) keep = true;
    else if (ch === '\n' || ch === '\t') keep = !!opts.multiline;
    else if (ch === '\r') keep = !!opts.multiline && cps[i + 1] === '\n';
    else if (cp === ZWJ || cp === ZWNJ) {
      const next = cps[i + 1];
      keep = !!prev && ((!!next && JOINABLE.test(prev) && JOINABLE.test(next)) || MARK.test(prev));
      // A variation selector between the emoji and the joiner, as in ❤️‍🔥.
      if (!keep && prev && next && i >= 2 && kept[i - 2] && isVariationSelector(prev.codePointAt(0)!)) keep = JOINABLE.test(cps[i - 2]) && JOINABLE.test(next);
    } else if (isVariationSelector(cp)) keep = !!prev && !HIDDEN.test(prev) && !/\s/u.test(prev);
    else if (isTag(cp)) keep = !!prev && (prev.codePointAt(0) === BLACK_FLAG || (isTag(prev.codePointAt(0)!) && prev.codePointAt(0) !== 0xe007f));
    else keep = false;
    kept.push(keep);
    if (keep) push(ch);
    else hide(cp);
  }
  if (run) parts.push({ text: run, hidden: false });
  return parts;
}

/** The text with every hidden character shown as a token. */
export function reveal(text: string, opts: SafeOptions = {}): string {
  return revealParts(text, opts)
    .map((p) => p.text)
    .join('');
}

/** For attributes and plain strings (aria-label, title, dialog text): revealed, then isolated. */
export function isolate(text: string, opts: SafeOptions = {}): string {
  return `\u2068${reveal(text, opts)}\u2069`;
}

/** True if displaying the text changes anything (there is something hidden in it). */
export function hasHidden(text: string, opts: SafeOptions = {}): boolean {
  return revealParts(text, opts).some((p) => p.hidden);
}

/**
 * Hub-passed text in the page: isolated in a <bdi>, with hidden characters shown as marked tokens.
 * Put it inside the caller's own element (code, q, strong) where one is wanted.
 */
export function Safe({ text, multiline, className }: { text: string; multiline?: boolean; className?: string }): ReactNode {
  const parts = revealParts(text, { multiline });
  return (
    <bdi className={className}>
      {parts.map((p, i) =>
        p.hidden ? (
          <span key={i} className="hidden-char" title="A hidden or control character, shown by the app">
            {p.text}
          </span>
        ) : (
          p.text
        ),
      )}
    </bdi>
  );
}
