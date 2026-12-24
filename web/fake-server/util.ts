// Small helpers shared by the fake hub. No secrets pass through here.

/** Make an agent id from a name, following docs/PROTOCOL.md "Agents". */
export function slugifyAgentId(name: string, provider: string, taken: (id: string) => boolean): string {
  let base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  if (!base) base = provider;
  if (base !== 'all' && !taken(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken(id)) return id;
  }
}

/** Remove fenced code blocks and inline code spans, keeping string length the same. */
function blankCode(text: string): string {
  let fence: string | null = null;
  const lines = text.split('\n').map((line) => {
    const f = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      if (f && f[1] === fence) fence = null;
      return ' '.repeat(line.length);
    }
    if (f) {
      fence = f[1];
      return ' '.repeat(line.length);
    }
    return line;
  });
  return lines.join('\n').replace(/(`+)[^\n]*?\1/g, (m) => ' '.repeat(m.length));
}

/**
 * Mentions in the order written, lowercased, each once.
 * A mention starts the text or follows whitespace or "(", and does not count inside code.
 */
export function parseMentions(text: string): string[] {
  const clean = blankCode(text);
  const out: string[] = [];
  const re = /(^|[\s(])@([a-zA-Z0-9-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    const id = m[2].toLowerCase().replace(/-+$/, '');
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

const PRIVATE_HOST = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^0\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /^\[?fe80:/i,
];

/** Fake check for webhook URLs: HTTPS and not obviously private. Returns the host, or null. */
export function webhookHostOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !u.hostname) return null;
  if (PRIVATE_HOST.some((re) => re.test(u.hostname))) return null;
  return u.host;
}

const SYSTEM_DIRS = [
  /^[a-z]:\\windows(\\|$)/i,
  /^[a-z]:\\program files( \(x86\))?(\\|$)/i,
  /^[a-z]:\\programdata(\\|$)/i,
  /^\/(etc|bin|sbin|usr|var|proc|sys|dev|boot|lib|system)(\/|$)/i,
];

/**
 * The fake cannot look at the owner's disk, so it checks only the shape:
 * absolute, not a drive root, not a system folder. A path containing "does-not-exist"
 * is treated as missing so the error can be tried.
 */
export function validProjectPath(p: unknown): boolean {
  if (typeof p !== 'string' || p.length === 0) return false;
  const win = /^[a-zA-Z]:[\\/]/.test(p);
  const posix = p.startsWith('/');
  if (!win && !posix) return false;
  if (/^[a-zA-Z]:[\\/]*$/.test(p) || /^\/+$/.test(p)) return false;
  const norm = p.replace(/\//g, win ? '\\' : '/');
  if (SYSTEM_DIRS.some((re) => re.test(norm))) return false;
  if (/does-not-exist/i.test(p)) return false;
  return true;
}

export function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

/** Split text into about `n` pieces, never splitting a surrogate pair. */
export function chunkText(text: string, n: number): string[] {
  const chars = Array.from(text);
  if (chars.length === 0) return [];
  const size = Math.max(1, Math.ceil(chars.length / Math.max(1, n)));
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}
