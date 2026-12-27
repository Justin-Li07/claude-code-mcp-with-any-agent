// One notice per event, also with several Tessera tabs open: a tab claims an event before telling
// the owner about it. A tab the owner is looking at claims at once, so hidden tabs stay quiet.

export const CLAIMS_KEY = 'tessera.notified';
const KEEP = 200;

const mine = new Set<string>();

function read(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(CLAIMS_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function take(keys: string[]): string[] {
  const held = read();
  const fresh = keys.filter((k) => !mine.has(k) && !held.includes(k));
  for (const k of fresh) mine.add(k);
  if (fresh.length > 0) {
    try {
      localStorage.setItem(CLAIMS_KEY, JSON.stringify([...held, ...fresh].slice(-KEEP)));
    } catch {
      /* private mode: each tab only knows its own */
    }
  }
  return fresh;
}

/** Calls `use` with the keys nobody had claimed. Locked across tabs where the browser can. */
export function claim(keys: string[], use: (fresh: string[]) => void = () => undefined): void {
  const run = () => use(take(keys));
  if (navigator.locks) void navigator.locks.request(CLAIMS_KEY, run);
  else run();
}

/** For tests. */
export function forgetClaims() {
  mine.clear();
}
