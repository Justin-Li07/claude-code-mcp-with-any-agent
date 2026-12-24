// The Grok Bot connection of contract v1.19 ("Grok Bot connection"), faked: no ngrok, no tunnel,
// no listener. Every state and error can be reached through the /__fake/grokbot-connection control.
// The fake password lives only in this object: it is never logged, put in an event, an error or
// GrokBotConnection. Only authorization() returns it.

import { randomBytes } from 'node:crypto';
import type { GrokBotConnection, GrokBotConnectionError } from '../src/api/types';
import { HubError } from './hub';

export type ConnectionStart = 'off' | 'waiting' | 'connected' | 'environment' | 'environment_invalid';

export interface GrokConnectionOptions {
  /** How long `on` stays `starting`. Default 4 s (the real hub can take about a minute). */
  startMs?: number;
  /** State at startup. Default 'connected'. */
  start?: ConnectionStart;
  /** Called on every change, to send `grokbot.connection` and update Grok Bot agents. */
  changed: (c: GrokBotConnection) => void;
  /** Adds a notice in the app. */
  notice?: (text: string) => void;
}

/** What the /__fake/grokbot-connection control accepts. Several may be combined; they apply in this order. */
export interface ConnectionControl {
  /** The next `on` fails with this code (null clears it). */
  nextError?: GrokBotConnectionError | string | null;
  /** The message for `nextError`. Untrusted text, as from ngrok. */
  nextMessage?: string;
  /** How long `on` stays `starting`, in ms. */
  startMs?: number;
  /** The next `on` finds a tunnel the owner started (inspect off), so `tunnel: 'owner'`. */
  ownerTunnel?: boolean;
  /** Act as if the app restarted: turns on again by itself when autoStart is on, at a new address. */
  restart?: boolean;
  /** A Grok Bot made an authorised request: `connected`. */
  connect?: boolean;
  /** The tunnel stopped: `failed` with `tunnel_lost`. */
  lose?: boolean;
  /** Gateway settings come from the environment (true) or the app (false). */
  environment?: boolean;
  /** With `environment`: the settings are not valid. */
  environmentInvalid?: boolean;
  /** The authorization route fails with 500 the next time (a credential store failure). */
  failAuthorization?: boolean;
  /** Contract v1.21: the next `on` acts as if ngrok refused the pasted token (only with one stored). */
  refuseToken?: boolean;
  /** The next PUT or DELETE of the ngrok token fails with 503 (a credential store failure). */
  failTokenStore?: boolean;
}

/** Same rules as the hub's parseNgrokToken: the token alone, or the dashboard's whole command. */
export function parseNgrokToken(text: unknown): string | null {
  if (typeof text !== 'string' || text.length > 1000) return null;
  const words = text
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^["']+|["']+$/g, ''))
    .filter(Boolean);
  let token: string | undefined;
  const i = words.findIndex((w) => w.toLowerCase() === 'add-authtoken');
  if (i >= 0) {
    if (i < 2 || words[i - 1]!.toLowerCase() !== 'config' || !/(^|[\\/])ngrok(\.exe)?$/i.test(words[i - 2]!) || words.length !== i + 2) return null;
    token = words[i + 1];
  } else if (words.length === 1) {
    token = words[0];
  }
  return token && /^[A-Za-z0-9_-]{20,200}$/.test(token) ? token : null;
}

const TOKEN_REFUSED =
  'ngrok did not accept the token you pasted in the app. Copy it again from "Your Authtoken" (dashboard.ngrok.com/get-started/your-authtoken), paste it under Grok Bot connection, then try again.';

const DEFAULT_MESSAGES: Record<GrokBotConnectionError, string> = {
  ngrok_missing: 'ngrok was not found on this computer.',
  ngrok_signed_out: 'ngrok is not signed in.',
  ngrok_busy: 'Another ngrok is already running.',
  ngrok_inspecting: 'Your ngrok tunnel to this port records requests.',
  no_internet: 'ngrok could not reach its service.',
  port_busy: 'Port 4318 is in use by another program.',
  address_check_failed: 'The public address did not reach this gateway.',
  tunnel_lost: 'The tunnel stopped.',
  credential_store: 'The password could not be read from the credential store.',
  environment_invalid: 'The gateway settings in the environment are not valid.',
  ngrok_failed: 'ngrok stopped with its error ERR_NGROK_9999. Look it up at https://ngrok.com/docs/errors/err_ngrok_9999 , fix what it says, then try again.',
};

export class FakeGrokConnection {
  private c: GrokBotConnection;
  private password: string | null = null;
  private startMs: number;
  private nextError: { code: string; message: string } | null = null;
  private ownerTunnelNext = false;
  private failAuthorizationNext = false;
  /** The pasted ngrok token: kept only in this object, never logged, returned or put in an event. */
  private ngrokToken: string | null = null;
  private refuseTokenNext = false;
  private failTokenStoreNext = false;
  private starting: Promise<GrokBotConnection> | null = null;
  private resolveStart: ((c: GrokBotConnection) => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private addressSeq = 0;
  /** The address the last authorised Grok Bot request used. */
  private lastUsedUrl: string | null = null;

  constructor(private readonly o: GrokConnectionOptions) {
    this.startMs = o.startMs ?? 4000;
    this.c = {
      state: 'off',
      error: null,
      serverUrl: null,
      headerName: 'Authorization',
      hasPassword: false,
      hasNgrokToken: false,
      autoStart: false,
      setBy: 'app',
      tunnel: null,
      serverUrlChanged: false,
      previousServerUrl: null,
      lastConnectedAt: null,
      notice: null,
    };
    const start = o.start ?? 'connected';
    if (start === 'environment' || start === 'environment_invalid') {
      this.setEnvironment(true, start === 'environment_invalid', false);
    } else if (start !== 'off') {
      this.makePassword();
      this.c = { ...this.c, state: 'waiting', serverUrl: this.newAddress(), autoStart: true, tunnel: 'hub' };
      if (start === 'connected') this.markConnected(false);
    }
  }

  /** Whether Grok Bots can reach the hub: the gateway is on. */
  get gatewayOn(): boolean {
    return this.c.state === 'waiting' || this.c.state === 'connected';
  }

  view(): GrokBotConnection {
    return { ...this.c, error: this.c.error ? { ...this.c.error } : null };
  }

  private set(next: Partial<GrokBotConnection>) {
    this.c = { ...this.c, ...next };
    this.o.changed(this.view());
  }

  private makePassword() {
    this.password = randomBytes(32).toString('base64url');
    this.c = { ...this.c, hasPassword: true };
  }

  private newAddress() {
    // .invalid never resolves, so nothing can reach a real host by mistake.
    this.addressSeq++;
    return `https://fake-tunnel-${this.addressSeq}-${randomBytes(3).toString('hex')}.example.invalid/mcp`;
  }

  private requireApp() {
    if (this.c.setBy === 'environment')
      throw new HubError(409, 'set_by_environment', 'The Grok Bot connection is set up outside the app');
  }

  /** POST /api/grokbot/connection/on. Resolves once `waiting` or `failed`. */
  on(body: Record<string, unknown>): Promise<GrokBotConnection> {
    this.requireApp();
    if (body.autoStart !== undefined && typeof body.autoStart !== 'boolean')
      throw new HubError(400, 'invalid_auto_start', 'autoStart must be true or false');
    if (this.starting) return this.starting;
    if (this.c.state === 'waiting' || this.c.state === 'connected') return Promise.resolve(this.view());
    const autoStart = body.autoStart !== false;
    this.set({ state: 'starting', error: null, notice: null });
    this.starting = new Promise((resolve) => {
      this.resolveStart = resolve;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.starting = null;
        this.resolveStart = null;
        resolve(this.finishStart(autoStart));
      }, this.startMs);
    });
    return this.starting;
  }

  private finishStart(autoStart: boolean): GrokBotConnection {
    if (!this.password) this.makePassword();
    let err = this.nextError;
    this.nextError = null;
    if (this.refuseTokenNext && this.ngrokToken) err = { code: 'ngrok_signed_out', message: TOKEN_REFUSED };
    else if (err?.code === 'ngrok_signed_out' && this.ngrokToken) err = { code: 'ngrok_signed_out', message: TOKEN_REFUSED };
    this.refuseTokenNext = false;
    if (err) {
      this.set({ state: 'failed', error: err, serverUrl: null, tunnel: null });
      return this.view();
    }
    const url = this.newAddress();
    const changed = this.lastUsedUrl !== null && this.lastUsedUrl !== url;
    this.set({
      state: 'waiting',
      error: null,
      serverUrl: url,
      autoStart,
      tunnel: this.ownerTunnelNext ? 'owner' : 'hub',
      serverUrlChanged: changed,
      previousServerUrl: changed ? this.lastUsedUrl : null,
    });
    this.ownerTunnelNext = false;
    return this.view();
  }

  /** POST /api/grokbot/connection/off */
  off(): GrokBotConnection {
    this.requireApp();
    this.cancelStart();
    const ownerTunnel = this.c.tunnel === 'owner';
    this.set({
      state: 'off',
      error: null,
      serverUrl: null,
      tunnel: null,
      autoStart: false,
      serverUrlChanged: false,
      previousServerUrl: null,
      notice: ownerTunnel
        ? 'Your own ngrok window is still open, because the app did not start it. You can close it now.'
        : null,
    });
    return this.view();
  }

  /** POST /api/grokbot/connection/new-password. The gateway stays on, but waits for the new password. */
  newPassword(): GrokBotConnection {
    this.requireApp();
    this.makePassword();
    this.set({ hasPassword: true, ...(this.c.state === 'connected' ? { state: 'waiting' as const } : {}) });
    return this.view();
  }

  /** PATCH /api/grokbot/connection */
  patch(body: Record<string, unknown>): GrokBotConnection {
    this.requireApp();
    if (typeof body.autoStart !== 'boolean') throw new HubError(400, 'invalid_auto_start', 'autoStart must be true or false');
    this.set({ autoStart: body.autoStart });
    return this.view();
  }

  /** GET /api/grokbot/connection/authorization. The only place the password leaves this object. */
  authorization(): { headerName: 'Authorization'; value: string } {
    if (this.failAuthorizationNext) {
      this.failAuthorizationNext = false;
      throw new HubError(500, 'credential_store_unavailable', 'The password could not be read');
    }
    if (!this.password) throw new HubError(404, 'no_password', 'There is no password yet');
    return { headerName: 'Authorization', value: `Bearer ${this.password}` };
  }

  /** PUT /api/grokbot/connection/ngrok-token. Neither turns the connection on nor off. */
  setNgrokToken(body: Record<string, unknown>): GrokBotConnection {
    this.requireApp();
    const token = parseNgrokToken(body.text);
    // The message never repeats what was pasted.
    if (!token)
      throw new HubError(400, 'invalid_ngrok_token', 'That does not look like an ngrok authtoken. Copy the token, or the whole "ngrok config add-authtoken" line, from your ngrok dashboard');
    if (this.failTokenStoreNext) {
      this.failTokenStoreNext = false;
      throw new HubError(503, 'credential_store_unavailable', 'The token could not be saved in the credential store.');
    }
    this.ngrokToken = token;
    this.set({ hasNgrokToken: true });
    return this.view();
  }

  /** DELETE /api/grokbot/connection/ngrok-token */
  deleteNgrokToken(): GrokBotConnection {
    this.requireApp();
    if (this.failTokenStoreNext) {
      this.failTokenStoreNext = false;
      throw new HubError(503, 'credential_store_unavailable', 'The token could not be removed from the credential store.');
    }
    this.ngrokToken = null;
    this.set({ hasNgrokToken: false });
    return this.view();
  }

  private markConnected(emit = true) {
    this.lastUsedUrl = this.c.serverUrl;
    const next = {
      state: 'connected' as const,
      lastConnectedAt: new Date().toISOString(),
      serverUrlChanged: false,
      previousServerUrl: null,
    };
    if (emit) this.set(next);
    else this.c = { ...this.c, ...next };
  }

  /** Stops a start in progress. A request waiting on it gets the state after the current change. */
  private cancelStart() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.starting = null;
    const r = this.resolveStart;
    this.resolveStart = null;
    if (r) queueMicrotask(() => r(this.view()));
  }

  private setEnvironment(on: boolean, invalid: boolean, emit = true) {
    this.cancelStart();
    const next: GrokBotConnection = on
      ? {
          ...this.c,
          setBy: 'environment',
          tunnel: null,
          autoStart: false,
          notice: null,
          serverUrlChanged: false,
          previousServerUrl: null,
          hasPassword: !invalid,
          ...(invalid
            ? { state: 'failed', error: { code: 'environment_invalid', message: DEFAULT_MESSAGES.environment_invalid }, serverUrl: null }
            : { state: 'waiting', error: null, serverUrl: 'https://hub.example.invalid/mcp' }),
        }
      : { ...this.c, setBy: 'app', state: 'off', error: null, serverUrl: null, tunnel: null, hasPassword: this.password !== null };
    if (on && !invalid && !this.password) this.password = randomBytes(32).toString('base64url');
    if (emit) {
      this.c = next;
      this.o.changed(this.view());
    } else this.c = next;
  }

  /** The /__fake/grokbot-connection control. */
  control(b: ConnectionControl): GrokBotConnection {
    if (b.nextError !== undefined) {
      const code = b.nextError;
      this.nextError =
        code === null
          ? null
          : { code: String(code), message: typeof b.nextMessage === 'string' ? b.nextMessage : (DEFAULT_MESSAGES as Record<string, string>)[String(code)] ?? 'Something went wrong.' };
    }
    if (typeof b.startMs === 'number' && b.startMs >= 0) this.startMs = b.startMs;
    if (b.ownerTunnel !== undefined) this.ownerTunnelNext = b.ownerTunnel === true;
    if (b.failAuthorization !== undefined) this.failAuthorizationNext = b.failAuthorization === true;
    if (b.refuseToken !== undefined) this.refuseTokenNext = b.refuseToken === true;
    if (b.failTokenStore !== undefined) this.failTokenStoreNext = b.failTokenStore === true;
    if (b.environment !== undefined) this.setEnvironment(b.environment === true, b.environmentInvalid === true);
    if (b.restart) {
      this.cancelStart();
      if (this.c.setBy === 'app') {
        if (this.c.autoStart) {
          this.set({ state: 'off', serverUrl: null, tunnel: null, error: null });
          void this.on({ autoStart: true });
        } else this.set({ state: 'off', serverUrl: null, tunnel: null, error: null, notice: null });
      }
    }
    if (b.connect) {
      if (!this.gatewayOn) throw new HubError(409, 'not_on', 'The connection is not waiting or connected');
      this.markConnected();
    }
    if (b.lose) {
      if (!this.gatewayOn) throw new HubError(409, 'not_on', 'The connection is not waiting or connected');
      this.set({ state: 'failed', error: { code: 'tunnel_lost', message: DEFAULT_MESSAGES.tunnel_lost }, serverUrl: null, tunnel: null });
    }
    return this.view();
  }

  shutdown() {
    this.cancelStart();
  }
}
