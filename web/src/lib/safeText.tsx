/**
 * Display-only safety for text the hub passes through (contract v1.25, "Names and invisible
 * characters"). Never use these on a value that is sent back to the hub.
 *
 * The characters, exactly the contract's list: controls (Cc, including tab and line breaks), line
 * and paragraph separators (U+2028, U+2029), format characters (Cf: direction marks, embeddings,
 * overrides and isolates, zero-width space and joiners, word joiner, BOM, soft hyphen, tags…) and the
 * invisible fillers U+034F, U+115F, U+1160, U+17B4, U+17B5, U+3164 and U+FFA0. Each is shown as a
 * visible, marked token such as [U+202E]. Variation selectors and skin tones are ordinary characters.
 *
 * Two rules:
 * - Text that is not a name (approval titles and details, branch names, commit messages and authors,
 *   file paths, diffs, notes, report quotes): every character in the list is shown, zero-width
 *   joiners and non-joiners included, so nothing can hide there. In multi-line text a line feed, a
 *   CR LF pair and a tab stay as they are.
 * - Names (agents, helpers, teams, rooms): the hub refuses or cleans these characters, but allows,
 *   and so this keeps, a zero-width joiner between two emoji (👩‍💻), a zero-width non-joiner between
 *   letters (Persian), and the tags of a flag sequence from 🏴 to U+E007F. This is the hub's own rule
 *   (server/src/names.ts), so a name shows here exactly as the hub accepted it.
 *
 * Isolation: <Safe> and <SafeName> render in a <bdi>, so right-to-left text cannot move the words
 * around it. Attributes (aria-label, title) and other plain strings cannot hold a <bdi>: isolate()
 * and isolateName() wrap the revealed text in FIRST STRONG ISOLATE … POP DIRECTIONAL ISOLATE.
 */
import type { ReactNode } from 'react';

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034F\u115F\u1160\u17B4\u17B5\u3164\uFFA0]/u;
const EMOJI_BEFORE_ZWJ = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u20E3]/u;
const EMOJI = /\p{Extended_Pictographic}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const LETTER = /\p{L}/u;
const BLACK_FLAG = '\u{1F3F4}';
const TAG_END = 0xe007f;

function isTag(cp: number) {
  return cp >= 0xe0020 && cp <= 0xe007f;
}

/** The hub's exceptions for names: a character in the list that is allowed where it stands. */
function allowedInName(chars: string[], i: number): boolean {
  const c = chars[i];
  const prev = chars[i - 1];
  const next = chars[i + 1];
  if (c === '\u200D') return !!prev && !!next && EMOJI_BEFORE_ZWJ.test(prev) && EMOJI.test(next);
  if (c === '\u200C') return !!prev && !!next && LETTER_OR_MARK.test(prev) && LETTER.test(next);
  const cp = c.codePointAt(0)!;
  if (isTag(cp)) {
    let start = i;
    while (start > 0 && isTag(chars[start - 1].codePointAt(0)!)) start--;
    let end = i;
    while (end + 1 < chars.length && isTag(chars[end + 1].codePointAt(0)!)) end++;
    return chars[start - 1] === BLACK_FLAG && chars[end].codePointAt(0) === TAG_END && end > start;
  }
  return false;
}

export function token(cp: number): string {
  return `[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]`;
}

export interface SafeOptions {
  /** Keep line feeds, CR LF pairs and tabs (multi-line text such as commit messages and details). */
  multiline?: boolean;
  /** A name: keep what the hub allows in names (joiners in emoji and scripts, flag tags). */
  name?: boolean;
}

/** One piece of displayed text: as written, or a token standing for one hidden character. */
export interface SafePart {
  text: string;
  hidden: boolean;
}

/** Splits text into visible runs and tokens for hidden characters. */
export function revealParts(text: string, opts: SafeOptions = {}): SafePart[] {
  const chars = Array.from(text);
  const parts: SafePart[] = [];
  let run = '';
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    let keep = !INVISIBLE.test(c);
    if (!keep && opts.multiline) keep = c === '\n' || c === '\t' || (c === '\r' && chars[i + 1] === '\n');
    if (!keep && opts.name) keep = allowedInName(chars, i);
    if (keep) {
      run += c;
      continue;
    }
    if (run) parts.push({ text: run, hidden: false });
    run = '';
    parts.push({ text: token(c.codePointAt(0)!), hidden: true });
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

/** isolate() for a name. */
export function isolateName(name: string): string {
  return isolate(name, { name: true });
}

/** True if displaying the text changes anything (there is something hidden in it). */
export function hasHidden(text: string, opts: SafeOptions = {}): boolean {
  return revealParts(text, opts).some((p) => p.hidden);
}

/**
 * Hub-passed text in the page: isolated in a <bdi>, with hidden characters shown as marked tokens.
 * Put it inside the caller's own element (code, q, strong) where one is wanted.
 */
export function Safe({ text, multiline, name, className }: { text: string; multiline?: boolean; name?: boolean; className?: string }): ReactNode {
  const parts = revealParts(text, { multiline, name });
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

/** <Safe> for a name (agent, helper, team or room). */
export function SafeName({ text, className }: { text: string; className?: string }): ReactNode {
  return <Safe text={text} name className={className} />;
}
