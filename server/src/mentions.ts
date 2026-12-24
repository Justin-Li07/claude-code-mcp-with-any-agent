/** Removes fenced code blocks and inline code spans so mentions inside them do not count. */
export function stripCode(text: string): string {
  // Fenced blocks: ``` or ~~~, closed by the same fence or the end of the text.
  let out = text.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, '$1 ');
  // Inline spans: a run of backticks closed by the same run.
  out = out.replace(/(`+)[\s\S]*?\1/g, ' ');
  return out;
}

/**
 * Mentioned ids in the order written, lowercased, with repeats removed.
 * A mention starts the text or follows whitespace or `(`.
 */
export function parseMentions(text: string): string[] {
  const clean = stripCode(text);
  const re = /(^|[\s(])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)/gi;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of clean.matchAll(re)) {
    const id = m[2]!.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export interface ResolvedMentions {
  /** Agents to queue, in order, without repeats. */
  targets: string[];
  /** Mentioned ids that are not agents in the room. */
  unknown: string[];
}

/**
 * Expands mentions against a room. `@all` means every agent in the room except the author.
 * The author mentioning itself does nothing.
 */
export function resolveMentions(text: string, roomAgentIds: string[], authorAgentId: string | null): ResolvedMentions {
  const targets: string[] = [];
  const unknown: string[] = [];
  const add = (id: string) => {
    if (id !== authorAgentId && !targets.includes(id)) targets.push(id);
  };
  for (const id of parseMentions(text)) {
    if (id === 'all') roomAgentIds.forEach(add);
    else if (roomAgentIds.includes(id)) add(id);
    else if (id !== authorAgentId) unknown.push(id);
  }
  return { targets, unknown };
}
