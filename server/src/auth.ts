/**
 * The owner key and the owner's browser session (docs/PROTOCOL.md, "Owner key").
 *
 * - The owner key is random, made on first run and kept in the credential store. MCP clients the
 *   owner connects send it as a bearer token. It is never given to agents.
 * - The browser signs in with a single-use code from the URL fragment and gets an HttpOnly,
 *   SameSite=Strict cookie. Codes and sessions are stored only as SHA-256 hashes.
 *
 * This makes misuse by an agent harder and visible, not impossible: agents run under the owner's
 * own computer account, so the CLIs' permission checks remain the main protection.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Store } from './db.js';
import type { SecretStore } from './secrets.js';
import { HubError } from './types.js';

/** Credential-store account for the owner key. Agent ids use only a-z, 0-9 and -, so it cannot clash. */
export const OWNER_KEY_ACCOUNT = '__owner_key__';
export const SESSION_COOKIE = 'hub_session';
export const CODE_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
/** Fragment parameter the web app reads: http://127.0.0.1:4317/#signin=<code> */
export const SIGN_IN_FRAGMENT = 'signin';

export function hashSecret(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function sameSecret(a: string, b: string): boolean {
  // Hash both sides so the comparison takes the same time whatever the lengths.
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export function randomSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** Stores a new single-use sign-in code (its hash) and returns the code. */
export function createSignInCode(store: Store, now = Date.now()): string {
  const code = randomSecret();
  store.insertSignInCode(hashSecret(code), now + CODE_TTL_MS);
  return code;
}

export function signInUrl(port: number, code: string): string {
  return `http://127.0.0.1:${port}/#${SIGN_IN_FRAGMENT}=${code}`;
}

/** Opens a URL in the default browser without a shell. Errors are ignored. */
export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The owner can run `npm run sign-in-link`.
  }
}

/** Reads one cookie from a request. */
export function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function bearerToken(req: IncomingMessage): string | null {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(String(req.headers.authorization ?? ''));
  return m ? m[1]! : null;
}

export class OwnerAuth {
  private key: string | null = null;
  /** Why there is no owner key, when the credential store failed. */
  problem: string | null = null;

  constructor(
    private readonly store: Store,
    private readonly secrets: SecretStore,
    private readonly notify: (kind: 'sign_in', text: string) => void,
  ) {}

  /** Loads the owner key, making it on first run. Without one, /mcp accepts only turn tokens. */
  async init(): Promise<void> {
    try {
      let key = await this.secrets.get(OWNER_KEY_ACCOUNT);
      if (!key) {
        key = randomSecret();
        await this.secrets.set(OWNER_KEY_ACCOUNT, key);
      }
      this.key = key;
    } catch (err) {
      this.problem = `The owner key could not be loaded from the credential store: ${(err as Error).message}`;
    }
    this.store.deleteExpiredSessions(Date.now());
  }

  isOwnerKey(token: string | null): boolean {
    return !!token && !!this.key && sameSecret(token, this.key);
  }

  /** A new single-use code for a sign-in link. */
  newSignInCode(): string {
    return createSignInCode(this.store);
  }

  /**
   * Exchanges a code for a session token. Unknown, used and expired codes give the same error.
   */
  signIn(code: unknown): string {
    const now = Date.now();
    if (typeof code !== 'string' || code.length < 20 || code.length > 200 || !this.store.consumeSignInCode(hashSecret(code), now))
      throw new HubError(401, 'invalid_code', 'This sign-in link is not valid. Run `npm run sign-in-link` in server/ for a new one');
    const token = randomSecret();
    this.store.insertSession(hashSecret(token), now, now + SESSION_TTL_MS);
    this.notify('sign_in', 'A browser signed in to the hub.');
    return token;
  }

  cookie(token: string): string {
    return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
  }

  /** Whether the request carries the owner's browser session. */
  hasSession(req: IncomingMessage): boolean {
    return this.sessionOf(req) !== null;
  }

  /** The hash of the request's live session, or null. */
  sessionOf(req: IncomingMessage): string | null {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token || token.length > 200) return null;
    const hash = hashSecret(token);
    return this.store.hasSession(hash, Date.now()) ? hash : null;
  }

  /** Whether a session (by hash) is still live. */
  sessionLive(hash: string): boolean {
    return this.store.hasSession(hash, Date.now());
  }

  private endListeners = new Set<(hash: string) => void>();

  /** Called with a session's hash when it is signed out, so its sockets close at once. */
  onSessionEnd(listener: (hash: string) => void): () => void {
    this.endListeners.add(listener);
    return () => this.endListeners.delete(listener);
  }

  /** Ends the request's session, if it has one. */
  signOut(req: IncomingMessage): void {
    const hash = this.sessionOf(req);
    if (!hash) return;
    this.store.deleteSession(hash);
    for (const l of this.endListeners) l(hash);
  }

  /** A cookie header that removes the session cookie. */
  clearCookie(): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }
}
