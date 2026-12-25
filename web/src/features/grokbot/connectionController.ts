import { ApiError, isSignedOutError } from '../../api/client';
import type { GrokBotConnection } from '../../api/types';
import { Store } from '../../state/store';

/**
 * What the Grok Bot connection part needs from the outside. It keeps its own state, so it can sit
 * on the Agents screen now and inside an Add agent screen later.
 */
export interface GrokConnectionDeps {
  get(): Promise<GrokBotConnection>;
  turnOn(body: { autoStart: boolean }): Promise<GrokBotConnection>;
  turnOff(): Promise<GrokBotConnection>;
  newPassword(): Promise<GrokBotConnection>;
  setAutoStart(autoStart: boolean): Promise<GrokBotConnection>;
  /** Returns the Authorization value. Only copyAuthorization calls it, and never keeps the result. */
  authorization(): Promise<{ headerName: string; value: string }>;
  /** Contract v1.21. Write-only: the text goes straight to the hub and is never kept. */
  setNgrokToken(text: string): Promise<GrokBotConnection>;
  deleteNgrokToken(): Promise<GrokBotConnection>;
  /** Live updates. `null` means "the live feed reconnected: fetch again". Returns the unsubscribe function. */
  subscribe(cb: (c: GrokBotConnection | null) => void): () => void;
}

export type ConnectionAction = 'on' | 'off' | 'new-password' | 'auto-start' | 'ngrok-token' | 'remove-ngrok-token';

export interface ConnectionViewState {
  /** null until the first answer from the hub. */
  conn: GrokBotConnection | null;
  /** Could not read the connection at all. Plain words. */
  loadError: string | null;
  /** The request in flight, if any. */
  busy: ConnectionAction | null;
  /** The last request that failed (not a failed state: that is conn.error). Plain words. */
  actionError: { action: ConnectionAction; message: string } | null;
  /** When this page first saw `starting`, for the elapsed time. */
  startingSince: number | null;
  /** The owner's choice before the first turn-on; after that the hub's `autoStart` is shown. */
  autoStartChoice: boolean;
}

/** Plain words for a request that failed. Never includes anything the hub sent back except a known code. */
export function actionErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'invalid_ngrok_token')
      return 'That does not look like an ngrok token. On the ngrok page, copy the token (or the whole line that starts with ngrok config add-authtoken), then paste it here again.';
    if (err.code === 'credential_store_unavailable')
      return 'The app could not use Windows Credential Manager, where it keeps the token. Restart the app, then try again.';
    if (err.code === 'set_by_environment')
      return 'This connection is managed outside the app, so it cannot be changed here.';
    if (err.code === 'network' || err.status === 0) return 'The app could not be reached. Check that it is still running, then try again.';
    if (err.code === 'not_signed_in') return 'You are signed out. Sign in again, then try again.';
    if (err.status === 429) return 'Too many tries in a short time. Wait a minute, then try again.';
    if (err.status >= 500) return 'The app had a problem doing that. Try again.';
  }
  return 'That did not work. Try again.';
}

export class GrokConnectionController {
  readonly store = new Store<ConnectionViewState>({
    conn: null,
    loadError: null,
    busy: null,
    actionError: null,
    startingSince: null,
    autoStartChoice: true,
  });
  private unsub: (() => void) | null = null;
  private users = 0;

  constructor(
    private readonly deps: GrokConnectionDeps,
    private readonly now: () => number = Date.now,
  ) {}

  /** Start listening and fetch once. Each start needs one stop; several parts may share a controller. */
  start() {
    this.users++;
    if (this.users > 1) return;
    this.unsub = this.deps.subscribe((c) => {
      if (c) this.apply(c);
      else void this.refresh();
    });
    void this.refresh();
  }

  stop() {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0) return;
    this.unsub?.();
    this.unsub = null;
  }

  /** Fetch the current state. */
  async refresh() {
    try {
      const c = await this.deps.get();
      this.store.update((s) => ({ ...s, loadError: null }));
      this.apply(c);
    } catch (err) {
      if (isSignedOutError(err)) return;
      this.store.update((s) => ({ ...s, loadError: s.conn ? null : actionErrorText(err) }));
    }
  }

  private apply(c: GrokBotConnection) {
    this.store.update((s) => ({
      ...s,
      conn: c,
      startingSince: c.state === 'starting' ? s.startingSince ?? this.now() : null,
    }));
  }

  setAutoStartChoice(v: boolean) {
    this.store.update((s) => ({ ...s, autoStartChoice: v }));
  }

  private async run(action: ConnectionAction, call: () => Promise<GrokBotConnection>) {
    if (this.store.get().busy) return;
    this.store.update((s) => ({ ...s, busy: action, actionError: null }));
    try {
      const c = await call();
      this.apply(c);
    } catch (err) {
      this.store.update((s) => ({ ...s, actionError: { action, message: actionErrorText(err) } }));
      // The hub may have changed state anyway (for example, `on` reached it before the network failed).
      void this.refresh();
    } finally {
      this.store.update((s) => ({ ...s, busy: null }));
    }
  }

  /** One click: turn it on. Waits as long as the hub takes (about a minute at most); no early timeout. */
  turnOn() {
    const autoStart = this.store.get().autoStartChoice;
    this.store.update((s) => ({ ...s, startingSince: s.startingSince ?? this.now() }));
    return this.run('on', () => this.deps.turnOn({ autoStart }));
  }

  turnOff() {
    return this.run('off', () => this.deps.turnOff());
  }

  newPassword() {
    return this.run('new-password', () => this.deps.newPassword());
  }

  setAutoStart(v: boolean) {
    const c = this.store.get().conn;
    if (!c || c.state === 'off' || c.state === 'failed') {
      // Not on yet: the choice goes with the next turn-on.
      this.setAutoStartChoice(v);
      if (!c || c.state === 'off') return Promise.resolve();
    }
    return this.run('auto-start', () => this.deps.setAutoStart(v));
  }

  /**
   * Save the ngrok token the owner pasted, then (when `thenTurnOn`) turn the connection on, as the
   * same click asked. `text` is passed straight to the hub: it is never put in state, and the error
   * shown never repeats it. Returns whether it was saved.
   */
  async saveNgrokToken(text: string, thenTurnOn: boolean): Promise<boolean> {
    if (this.store.get().busy) return false;
    let saved = false;
    await this.run('ngrok-token', async () => {
      const c = await this.deps.setNgrokToken(text);
      saved = true;
      return c;
    });
    if (saved && thenTurnOn) await this.turnOn();
    return saved;
  }

  removeNgrokToken() {
    return this.run('remove-ngrok-token', () => this.deps.deleteNgrokToken());
  }

  /** For copyAuthorization only: fetches the value without keeping it anywhere. */
  readonly authorizationSource = () => this.deps.authorization();

  clearActionError() {
    this.store.update((s) => ({ ...s, actionError: null }));
  }
}

export type CopyResult = 'copied' | 'clipboard_failed' | 'no_password' | 'fetch_failed';

/** The part of `navigator.clipboard` used here. */
export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

function browserClipboard(): ClipboardLike | null {
  return typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
    ? navigator.clipboard
    : null;
}

/**
 * Fetch the Authorization value and put it straight on the clipboard. It is held only in this
 * function's local variable for the moment it takes: never in state, storage, the page, a log or an
 * error, and the result says only whether it worked.
 */
export async function copyAuthorization(
  authorization: () => Promise<{ value: string }>,
  clipboard: ClipboardLike | null = browserClipboard(),
): Promise<CopyResult> {
  if (!clipboard) return 'clipboard_failed';
  let value: string | null = null;
  try {
    value = (await authorization()).value;
  } catch (err) {
    return err instanceof ApiError && err.code === 'no_password' ? 'no_password' : 'fetch_failed';
  }
  try {
    if (typeof value !== 'string' || !value) return 'fetch_failed';
    await clipboard.writeText(value);
    return 'copied';
  } catch {
    return 'clipboard_failed';
  } finally {
    value = null;
  }
}

/** Copy ordinary text (not secret). */
export async function copyText(text: string, clipboard: ClipboardLike | null = browserClipboard()): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
