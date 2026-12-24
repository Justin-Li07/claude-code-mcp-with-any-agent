import { wsProtocols, type SessionStore } from '../api/session';
import { CLOSE_ROOM_GONE, CLOSE_SIGNED_OUT, type HubEvent } from '../api/types';

export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocket;

export interface LiveSocketOptions {
  url: string;
  WebSocketImpl?: WebSocketCtor;
  /** The session offered as a subprotocol on every connect. */
  session?: SessionStore;
  /** Called after every (re)open. Events that arrive while it runs are held and delivered after. */
  onOpen: () => Promise<void>;
  /** Return true if the client is out of step and must sync again. */
  onEvent: (e: HubEvent) => boolean;
  onStatus: (s: 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'gone', detail?: string) => void;
  /** The session ended (close code 4401). The socket stops and does not reconnect; start() again after signing in. */
  onSignedOut?: () => void;
  /** Reconnect delays in ms; the last one repeats. */
  delays?: number[];
}

const DEFAULT_DELAYS = [500, 1000, 2000, 4000, 8000, 10000];

/**
 * One server-to-client WebSocket with the contract's rules:
 * open first, then sync; hold events during the sync; reconnect with backoff;
 * never reconnect after close code 4404.
 */
export class LiveSocket {
  private ws: WebSocket | null = null;
  private disposed = false;
  private gone = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private syncing = false;
  private resyncWanted = false;
  private held: HubEvent[] = [];
  private readonly delays: number[];
  private readonly Impl: WebSocketCtor;

  constructor(private readonly opts: LiveSocketOptions) {
    this.delays = opts.delays ?? DEFAULT_DELAYS;
    this.Impl = opts.WebSocketImpl ?? (globalThis.WebSocket as WebSocketCtor);
  }

  /** Safe to call again after dispose (React StrictMode mounts effects twice). */
  start() {
    // Already open, or waiting to reconnect: starting again would open a second socket.
    if (this.ws || (this.timer && !this.disposed)) return;
    this.disposed = false;
    this.attempt = 0;
    this.connect();
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= 1) ws.close(1000);
  }

  /** Ask for a fresh sync (e.g. after a REST call failed in a way that suggests drift). */
  resync() {
    if (this.ws && this.ws.readyState === 1) void this.sync();
  }

  private connect() {
    if (this.disposed || this.gone) return;
    this.opts.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    // Read at every connect, so a new sign-in is used after a reconnect.
    const token = this.opts.session?.get() ?? null;
    let ws: WebSocket;
    try {
      ws = new this.Impl(this.opts.url, wsProtocols(token));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      void this.sync();
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      let e: HubEvent;
      try {
        e = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as HubEvent;
      } catch {
        return;
      }
      if (this.syncing) {
        this.held.push(e);
        return;
      }
      if (this.opts.onEvent(e)) void this.sync();
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.syncing = false;
      this.held = [];
      if (ev.code === CLOSE_SIGNED_OUT) {
        const session = this.opts.session;
        // Only the token this socket used is removed. If another sign-in has replaced it, connect again with the new one.
        if (session && session.get() !== token && session.get() !== null) {
          this.attempt = 0;
          this.connect();
          return;
        }
        session?.clear(token);
        this.disposed = true;
        this.opts.onSignedOut?.();
        return;
      }
      if (ev.code === CLOSE_ROOM_GONE) {
        this.gone = true;
        this.opts.onStatus('gone');
        return;
      }
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleReconnect() {
    if (this.disposed || this.gone) return;
    this.opts.onStatus('reconnecting');
    const delay = this.delays[Math.min(this.attempt, this.delays.length - 1)];
    this.attempt++;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private async sync(): Promise<void> {
    if (this.syncing) {
      this.resyncWanted = true;
      return;
    }
    const ws = this.ws;
    this.syncing = true;
    this.held = [];
    this.opts.onStatus('syncing');
    try {
      await this.opts.onOpen();
    } catch (err) {
      if (this.ws !== ws) return;
      this.syncing = false;
      this.held = [];
      this.opts.onStatus('reconnecting', err instanceof Error ? err.message : String(err));
      // Drop the socket and go through the normal reconnect path.
      if (ws && ws.readyState <= 1) ws.close(4000);
      if (this.ws === ws) {
        this.ws = null;
        this.scheduleReconnect();
      }
      return;
    }
    if (this.ws !== ws || this.disposed) return;
    let again = this.resyncWanted;
    this.resyncWanted = false;
    const held = this.held;
    this.held = [];
    this.syncing = false;
    for (const e of held) {
      if (this.opts.onEvent(e)) again = true;
    }
    if (this.gone) return;
    this.attempt = 0;
    this.opts.onStatus('live');
    if (again) void this.sync();
  }
}
