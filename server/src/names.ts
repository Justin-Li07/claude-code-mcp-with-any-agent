/**
 * One check for every name that can be set (PROTOCOL: Names and invisible characters).
 * Control, line-separator, text-direction and invisible format characters are not allowed in
 * names, except a zero-width joiner between emoji, a zero-width non-joiner between letters and
 * the tags of a flag sequence. Other text (titles, branch names, paths, commit messages) is
 * never changed; when the hub quotes it, `showInvisible` writes such characters as [U+XXXX].
 */

/** Controls, format characters (Cf), line and paragraph separators, and invisible fillers. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034F\u115F\u1160\u17B4\u17B5\u3164\uFFA0]/u;
const EMOJI_BEFORE_ZWJ = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u20E3]/u;
const EMOJI = /\p{Extended_Pictographic}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const LETTER = /\p{L}/u;
const BLACK_FLAG = '\u{1F3F4}';
const TAG_END = 0xe007f;

const NAMES: Record<number, string> = {
  0x09: 'tab',
  0x0a: 'line feed',
  0x0d: 'carriage return',
  0x00ad: 'soft hyphen',
  0x061c: 'Arabic letter mark',
  0x180e: 'Mongolian vowel separator',
  0x200b: 'zero width space',
  0x200c: 'zero width non-joiner',
  0x200d: 'zero width joiner',
  0x200e: 'left-to-right mark',
  0x200f: 'right-to-left mark',
  0x2028: 'line separator',
  0x2029: 'paragraph separator',
  0x202a: 'left-to-right embedding',
  0x202b: 'right-to-left embedding',
  0x202c: 'pop directional formatting',
  0x202d: 'left-to-right override',
  0x202e: 'right-to-left override',
  0x2060: 'word joiner',
  0x2066: 'left-to-right isolate',
  0x2067: 'right-to-left isolate',
  0x2068: 'first strong isolate',
  0x2069: 'pop directional isolate',
  0xfeff: 'zero width no-break space',
};

function isTag(cp: number): boolean {
  return cp >= 0xe0020 && cp <= 0xe007f;
}

/** Whether the character at `i` is allowed where it stands, although it is invisible. */
function allowedHere(chars: string[], i: number): boolean {
  const c = chars[i]!;
  const prev = chars[i - 1];
  const next = chars[i + 1];
  if (c === '\u200D') return !!prev && !!next && EMOJI_BEFORE_ZWJ.test(prev) && EMOJI.test(next);
  if (c === '\u200C') return !!prev && !!next && LETTER_OR_MARK.test(prev) && LETTER.test(next);
  const cp = c.codePointAt(0)!;
  if (isTag(cp)) {
    // A flag such as 🏴󠁧󠁢󠁳󠁣󠁴󠁿: the black flag, tag letters, and the cancel tag at the end.
    let start = i;
    while (start > 0 && isTag(chars[start - 1]!.codePointAt(0)!)) start--;
    let end = i;
    while (end + 1 < chars.length && isTag(chars[end + 1]!.codePointAt(0)!)) end++;
    return chars[start - 1] === BLACK_FLAG && chars[end]!.codePointAt(0) === TAG_END && end > start;
  }
  return false;
}

function isUnsafe(chars: string[], i: number): boolean {
  return INVISIBLE.test(chars[i]!) && !allowedHere(chars, i);
}

/** `U+202E (right-to-left override)` for a character. */
export function describeChar(c: string): string {
  const cp = c.codePointAt(0)!;
  const code = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
  const name = NAMES[cp] ?? (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) ? 'a control character' : null);
  return name ? `${code} (${name})` : code;
}

/** The first character a name may not contain, or null. */
export function firstUnsafeChar(name: string): string | null {
  const chars = Array.from(name);
  for (let i = 0; i < chars.length; i++) if (isUnsafe(chars, i)) return chars[i]!;
  return null;
}

/** Plain words for a refused name. */
export function unsafeNameMessage(c: string, label = 'The name'): string {
  return `${label} contains ${describeChar(c)}, an invisible character that can hide text or change its direction. Remove it.`;
}

/** A name with the characters removed, on one line, trimmed, cut to `max` characters (not halves of one). */
export function cleanName(name: string, max = Infinity): string {
  const chars = Array.from(name);
  const kept = chars.map((c, i) => (isUnsafe(chars, i) ? ' ' : c)).join('');
  const one = kept.replace(/\s+/g, ' ').trim();
  return Array.from(one).slice(0, max).join('').trim();
}

/** Text quoted by the hub with every such character written visibly, as [U+202E]. */
export function showInvisible(text: string): string {
  const chars = Array.from(text);
  return chars.map((c, i) => (isUnsafe(chars, i) ? `[${describeChar(c).split(' ')[0]}]` : c)).join('');
}
