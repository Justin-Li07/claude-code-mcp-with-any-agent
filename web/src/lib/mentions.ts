import type { Agent } from '../api/types';

export interface MentionQuery {
  /** Index of the "@". */
  start: number;
  /** Text typed after "@" up to the caret. */
  query: string;
}

/** True if `index` sits inside a code span or code block, where mentions do not count. */
export function insideCode(text: string, index: number): boolean {
  const before = text.slice(0, index);
  const fences = before.match(/^\s*(```|~~~)/gm)?.length ?? 0;
  if (fences % 2 === 1) return true;
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const ticks = line.match(/`+/g) ?? [];
  // Count single-backtick runs; an odd number means we are inside a code span.
  return ticks.filter((t) => t.length === 1).length % 2 === 1;
}

/**
 * Find the mention being typed at the caret, following the contract's rule:
 * a mention starts the text or follows whitespace or "(".
 */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  let i = caret - 1;
  while (i >= 0 && /[a-zA-Z0-9-]/.test(text[i])) i--;
  if (i < 0 || text[i] !== '@') return null;
  const prev = i === 0 ? '' : text[i - 1];
  if (prev !== '' && !/[\s(]/.test(prev)) return null;
  if (insideCode(text, i)) return null;
  return { start: i, query: text.slice(i + 1, caret) };
}

export interface MentionOption {
  id: string;
  label: string;
  hint: string;
  agent: Agent | null;
}

/** Options for the autocomplete: room agents matching by id or name, plus @all. */
export function mentionOptions(agents: Agent[], query: string): MentionOption[] {
  const q = query.toLowerCase();
  const opts: MentionOption[] = agents.map((a) => ({
    id: a.id,
    label: a.name,
    hint: a.status === 'unavailable' ? `unavailable${a.statusReason ? ': ' + a.statusReason : ''}` : a.status,
    agent: a,
  }));
  if (agents.length > 1) opts.push({ id: 'all', label: 'Everyone', hint: 'every agent in the room', agent: null });
  const score = (o: MentionOption) => {
    const id = o.id.toLowerCase();
    const name = o.label.toLowerCase();
    if (id.startsWith(q)) return 0;
    if (name.startsWith(q)) return 1;
    if (id.includes(q) || name.includes(q)) return 2;
    return -1;
  };
  return opts
    .map((o) => [o, score(o)] as const)
    .filter(([, s]) => s >= 0)
    .sort((a, b) => a[1] - b[1])
    .map(([o]) => o);
}

/** Replace the typed "@query" with "@id " and return the new text and caret. */
export function insertMention(text: string, m: MentionQuery, caret: number, id: string) {
  const insert = `@${id} `;
  const after = text.slice(caret).replace(/^[a-zA-Z0-9-]*/, '');
  const next = text.slice(0, m.start) + insert + after.replace(/^ /, '');
  return { text: next, caret: m.start + insert.length };
}

/** Mentioned ids, lower-cased, in order written, once each, skipping code. */
export function parseMentions(text: string): string[] {
  const out: string[] = [];
  const re = /(^|[\s(])@([a-zA-Z0-9-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const at = m.index + m[1].length;
    if (insideCode(text, at)) continue;
    const id = m[2].toLowerCase();
    if (!out.includes(id)) out.push(id);
  }
  return out;
}
