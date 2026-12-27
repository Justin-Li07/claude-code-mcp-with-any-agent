/**
 * The Grok Bot connection: turns the gateway and an ngrok tunnel on and off while the hub runs
 * (docs/PROTOCOL.md, "Grok Bot connection").
 *
 * The password lives only in the credential store and in this object's memory. It is never logged,
 * passed to ngrok, put in errors, the database, events or the state.
 */
import { randomBytes } from 'node:crypto';
import type { Store } from '../db.js';
import type { SecretStore } from '../secrets.js';
import type { GrokBotConnection, GrokBotConnectionError } from '../types.js';
import { HubError } from '../types.js';
import { startGateway, PROBE_HEADER, type GatewayHandle, type GatewayOptions } from './gateway.js';
import { identify, stopLeftover, type NgrokRecord } from './ngrok-process.js';
import { DEFAULT_API_PORTS, findNgrok, findTunnelTo, parseNgrokToken, readTunnels, startNgrok, type NgrokCommand, type NgrokFailure, type StartedNgrok } from './ngrok.js';

/** Credential-store account for the connection password. Agent ids cannot contain `_`. */
export const CONNECTION_ACCOUNT = '__grokbot_gateway__';
/** Credential-store account for an ngrok authtoken the owner pasted in the app. */
export const NGROK_TOKEN_ACCOUNT = '__ngrok_authtoken__';
/** Key in the meta table. Holds no secret. */
const META_KEY = 'grokbot_connection';
/** The ngrok process the hub started, so a leftover of it can be told from any other ngrok. */
const NGROK_KEY = 'grokbot_ngrok_process';

interface Saved {
  autoStart: boolean;
  /** The server URL the last authorised Grok Bot request came through. */
  lastUsedUrl: string | null;
  lastConnectedAt: string | null;
}

export interface ConnectionOptions {
  store: Store;
  secrets: SecretStore;
  env: NodeJS.ProcessEnv;
  /** Gateway options other than port, token and publicHost. */
  gateway: Omit<GatewayOptions, 'port' | 'token' | 'publicHost' | 'onAuthorized' | 'onProbe'>;
  port: number;
  /** Fixed settings from the environment or the caller; the buttons then return 409. */
  fixed: { port: number; token: string; publicHost: string } | { invalid: string } | null;
  /** Tells the hub whether the gateway is on, and why not. */
  onGateway: (on: boolean, offReason: string) => void;
  onChange: (c: GrokBotConnection) => void;
  notify: (text: string) => void;
  /** How to run ngrok. Default: findNgrok(). */
  ngrok?: NgrokCommand | (() => NgrokCommand | null);
  apiPorts?: number[];
  /** Calls the public address with the probe header. Default: an HTTPS POST. */
  selfCheck?: (host: string, nonce: string) => Promise<void>;
  startTimeoutMs?: number;
  watchMs?: number;
}

/** Whether a process with this number runs. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const MESSAGES: Record<GrokBotConnectionError, string> = {
  ngrok_missing:
    'ngrok is not installed. Install it from the Microsoft Store (search for "ngrok") or from ngrok.com/download, sign in once as ngrok.com explains, then try again.',
  ngrok_signed_out:
    'ngrok is not signed in yet. Make a free account at ngrok.com, open "Your Authtoken" (dashboard.ngrok.com/get-started/your-authtoken), copy the token and paste it in the app under Grok Bot connection, then try again.',
  ngrok_busy:
    'ngrok is already running for something else, and a free ngrok account allows only one at a time. Close the other ngrok window, then try again.',
  ngrok_inspecting:
    'An ngrok window you opened already forwards to the Grok Bot port, but it records every request, including the Grok Bot password, where other programs on this computer can read it. Close that ngrok window, then try again: the app starts ngrok itself with recording off.',
  no_internet: 'ngrok could not reach the internet, or its service refused the connection. Check that this computer is online, then try again.',
  port_busy: 'Another program is using the Grok Bot port. Close it (or the other copy of this app), then try again.',
  address_check_failed:
    'The public address did not reach this app. If you started ngrok yourself, close it and try again so the app can start it. Otherwise check your internet connection and try again.',
  tunnel_lost: 'The ngrok tunnel stopped, so Grok Bots cannot reach the app. Turn the connection on again.',
  credential_store: 'The Grok Bot password could not be read from or saved in the Windows Credential Manager.',
  environment_invalid: 'GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST are set where the app starts, but they are not valid.',
  ngrok_failed: 'ngrok could not start the tunnel.',
};

/** The next step when ngrok gave no reason. No command line: ngrok run by hand would not have the token pasted in the app. */
const NGROK_RETRY =
  'Close any other ngrok window, then try again. If it keeps happening, paste your ngrok authtoken again under Grok Bot connection, or restart your computer and try once more.';

export class GrokBotConnectionManager {
  private state: GrokBotConnection['state'] = 'off';
  private error: GrokBotConnection['error'] = null;
  private host: string | null = null;
  private token: string | null = null;
  private hasPassword = false;
  private hasNgrokToken = false;
  private tunnel: GrokBotConnection['tunnel'] = null;
  private notice: string | null = null;
  private gateway: GatewayHandle | null = null;
  private ngrok: StartedNgrok | null = null;
  private ownerApiPort: number | null = null;
  private watch: NodeJS.Timeout | null = null;
  private attempt: Promise<void> | null = null;
  private probes = new Map<string, (hostOk: boolean) => void>();
  private lastEmit = 0;
  private closed = false;
  private saved: Saved;

  constructor(private readonly o: ConnectionOptions) {
    this.saved = this.readSaved();
  }

  private readSaved(): Saved {
    try {
      const v = JSON.parse(this.o.store.getMeta(META_KEY) ?? '{}') as Partial<Saved>;
      return {
        autoStart: v.autoStart === true,
        lastUsedUrl: typeof v.lastUsedUrl === 'string' ? v.lastUsedUrl : null,
        lastConnectedAt: typeof v.lastConnectedAt === 'string' ? v.lastConnectedAt : null,
      };
    } catch {
      return { autoStart: false, lastUsedUrl: null, lastConnectedAt: null };
    }
  }

  private writeSaved(): void {
    this.o.store.setMeta(META_KEY, JSON.stringify(this.saved));
  }

  get setBy(): 'app' | 'environment' {
    return this.o.fixed ? 'environment' : 'app';
  }

  /** The current gateway, if listening. */
  get handle(): GatewayHandle | null {
    return this.gateway;
  }

  private serverUrl(): string | null {
    return (this.state === 'waiting' || this.state === 'connected') && this.host ? `https://${this.host}/mcp` : null;
  }

  view(): GrokBotConnection {
    const serverUrl = this.serverUrl();
    const changed = !!serverUrl && !!this.saved.lastUsedUrl && this.saved.lastUsedUrl !== serverUrl && this.setBy === 'app';
    return {
      state: this.state,
      error: this.error,
      serverUrl,
      headerName: 'Authorization',
      hasPassword: this.hasPassword,
      hasNgrokToken: this.hasNgrokToken,
      autoStart: this.setBy === 'app' && this.saved.autoStart,
      setBy: this.setBy,
      tunnel: this.tunnel,
      serverUrlChanged: changed,
      previousServerUrl: changed ? this.saved.lastUsedUrl : null,
      lastConnectedAt: this.saved.lastConnectedAt,
      notice: this.notice,
    };
  }

  private emit(): void {
    this.lastEmit = Date.now();
    this.o.onChange(this.view());
  }

  private offReason(): string {
    if (this.state === 'failed' && this.error) return `The Grok Bot connection failed: ${this.error.message}`;
    if (this.state === 'starting') return 'The Grok Bot connection is starting';
    return 'The Grok Bot connection is off. Turn it on in the app (Grok Bot connection), or double-click Connect Grok Bot.cmd';
  }

  /** Starts with the fixed settings, or turns on again if the owner chose that. Does not wait. */
  async init(): Promise<void> {
    await this.stopLeftoverNgrok();
    const f = this.o.fixed;
    if (f && 'invalid' in f) {
      this.state = 'failed';
      this.error = { code: 'environment_invalid', message: `${MESSAGES.environment_invalid} ${f.invalid}` };
      this.o.onGateway(false, f.invalid);
      return;
    }
    if (f) {
      this.token = f.token;
      this.hasPassword = true;
      this.host = f.publicHost.trim().toLowerCase();
      try {
        this.gateway = await this.listen(f.port, f.token, this.host);
        this.state = 'waiting';
        this.o.onGateway(true, '');
      } catch (err) {
        this.state = 'failed';
        this.error = { code: 'port_busy', message: MESSAGES.port_busy };
        this.o.onGateway(false, this.offReason());
        throw err;
      }
      return;
    }
    try {
      this.hasPassword = !!(await this.o.secrets.get(CONNECTION_ACCOUNT));
      this.hasNgrokToken = !!(await this.o.secrets.get(NGROK_TOKEN_ACCOUNT));
    } catch {
      this.hasPassword = false;
    }
    this.o.onGateway(false, this.offReason());
    if (this.saved.autoStart) void this.turnOn(true);
  }

  /**
   * An ngrok that a hub which is gone started and that is still running, for example because its
   * keeper was killed too. Any other ngrok is left alone, and so is this one if the system cannot tell.
   */
  private async stopLeftoverNgrok(): Promise<void> {
    let r: NgrokRecord | null = null;
    try {
      r = JSON.parse(this.o.store.getMeta(NGROK_KEY) ?? 'null') as NgrokRecord | null;
    } catch {
      // not readable: nothing can be proven
    }
    if (!r?.ngrok?.pid || !r.hub?.pid) return;
    const found = await stopLeftover(r).catch(() => 'unknown' as const);
    if ((found === 'stopped' || found === 'gone') && !this.closed) this.o.store.setMeta(NGROK_KEY, 'null');
  }

  /** Writes down which process the hub started. Until then the keeper alone stops it. */
  private async recordNgrok(n: StartedNgrok): Promise<void> {
    if (n.pid === null) return;
    const ids = await identify([n.pid, process.pid]).catch(() => null);
    const ngrok = ids?.find((p) => p.pid === n.pid);
    const hub = ids?.find((p) => p.pid === process.pid);
    if (ngrok && hub && this.ngrok === n && !this.closed) this.o.store.setMeta(NGROK_KEY, JSON.stringify({ ngrok, hub } satisfies NgrokRecord));
  }

  private listen(port: number, token: string, host: string): Promise<GatewayHandle> {
    return startGateway({
      ...this.o.gateway,
      port,
      token,
      publicHost: host,
      onAuthorized: () => this.authorized(),
      onProbe: (nonce, ok) => {
        const r = this.probes.get(nonce);
        if (r) {
          this.probes.delete(nonce);
          r(ok);
        }
      },
    });
  }

  private authorized(): void {
    const now = new Date().toISOString();
    const url = this.serverUrl();
    const was = this.state;
    if (this.state === 'waiting') this.state = 'connected';
    this.saved.lastConnectedAt = now;
    const urlChanged = url !== null && this.saved.lastUsedUrl !== url;
    if (url) this.saved.lastUsedUrl = url;
    // Throttled: a busy bot makes many requests.
    if (was !== this.state || urlChanged || Date.now() - this.lastEmit > 30_000) {
      this.writeSaved();
      this.emit();
    }
  }

  private fixedError(): HubError {
    return new HubError(409, 'set_by_environment', 'GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST are set where the app starts. Remove them to manage the Grok Bot connection here.');
  }

  /** Turns the connection on (or checks it again) and waits until it is waiting or failed. */
  async on(autoStart = true): Promise<GrokBotConnection> {
    if (this.o.fixed) throw this.fixedError();
    if (this.attempt) await this.attempt;
    else if (this.state === 'waiting' || this.state === 'connected') await this.recheck();
    else await this.turnOn(false);
    if (this.state === 'waiting' || this.state === 'connected') {
      if (this.saved.autoStart !== autoStart) {
        this.saved.autoStart = autoStart;
        this.writeSaved();
        this.emit();
      }
    }
    return this.view();
  }

  private turnOn(atStartup: boolean): Promise<void> {
    if (this.attempt) return this.attempt;
    this.attempt = this.doTurnOn(atStartup).finally(() => {
      this.attempt = null;
    });
    return this.attempt;
  }

  /** `detail` is added to the code's message; `{ message }` replaces it. */
  private setFailed(code: GrokBotConnectionError, detail?: string | { message: string }): void {
    this.state = 'failed';
    const message = typeof detail === 'object' ? detail.message : detail ? `${MESSAGES[code]} ${detail}` : MESSAGES[code];
    this.error = { code, message };
  }

  /** Plain words for an ngrok start that failed without a known cause, with a next step. */
  private ngrokFailedMessage(f: NgrokFailure): string {
    if (f.ngrokCode)
      return `ngrok stopped with its error ${f.ngrokCode}. Look it up at https://ngrok.com/docs/errors/${f.ngrokCode.toLowerCase()} , fix what it says, then try again.`;
    if (f.how === 'timeout')
      return `ngrok started, but no public address appeared within ${Math.round((this.o.startTimeoutMs ?? 30_000) / 1000)} seconds, and ngrok reported no error. ${NGROK_RETRY}`;
    return `ngrok stopped as soon as it started, without saying why. ${NGROK_RETRY}`;
  }

  private async doTurnOn(atStartup: boolean): Promise<void> {
    this.state = 'starting';
    this.error = null;
    this.notice = null;
    this.o.onGateway(false, this.offReason());
    this.emit();
    await this.teardown();
    const failed = async (code: GrokBotConnectionError, detail?: string | { message: string }) => {
      await this.teardown();
      if (this.closed) return;
      this.setFailed(code, detail);
      this.o.onGateway(false, this.offReason());
      this.emit();
    };

    // 1. The password, made once.
    let token: string;
    try {
      token = (await this.o.secrets.get(CONNECTION_ACCOUNT)) ?? '';
      if (!token) {
        token = randomBytes(32).toString('base64url');
        await this.o.secrets.set(CONNECTION_ACCOUNT, token);
      }
    } catch {
      return failed('credential_store');
    }
    this.token = token;
    this.hasPassword = true;

    // 2. ngrok, unless a tunnel to this port is already running.
    const apiPorts = this.o.apiPorts ?? DEFAULT_API_PORTS;
    const existing = await findTunnelTo(this.o.port, apiPorts);
    if (existing && existing.tunnel.inspect) return failed('ngrok_inspecting');
    let cmd: NgrokCommand | null = null;
    if (!existing) {
      cmd = typeof this.o.ngrok === 'function' ? this.o.ngrok() : this.o.ngrok ?? (() => {
        const f = findNgrok(this.o.env);
        return f ? { file: f } : null;
      })();
      if (!cmd && this.o.ngrok === undefined && this.o.env.NGROK_PATH)
        return failed('ngrok_missing', {
          message: `NGROK_PATH is set to ${this.o.env.NGROK_PATH}, but there is no ngrok program there. Correct NGROK_PATH or remove it (the app then finds ngrok by itself), restart the app, then try again.`,
        });
      if (!cmd) return failed('ngrok_missing');
    }

    // 3. The gateway, on a placeholder host until the public one is known.
    try {
      this.gateway = await this.listen(this.o.port, token, existing?.tunnel.host ?? 'pending.invalid');
    } catch {
      return failed('port_busy');
    }
    if (this.closed) return this.teardown();

    // 4 and 5. The tunnel and its public host, read from ngrok's local API.
    let host: string;
    if (existing) {
      host = existing.tunnel.host;
      this.tunnel = 'owner';
      this.ownerApiPort = existing.apiPort;
    } else {
      let authtoken: string | null = null;
      try {
        authtoken = await this.o.secrets.get(NGROK_TOKEN_ACCOUNT);
      } catch {
        return failed('credential_store');
      }
      this.hasNgrokToken = !!authtoken;
      try {
        this.ngrok = await startNgrok(cmd!, this.o.port, this.o.startTimeoutMs ?? 30_000, authtoken);
      } catch (e) {
        const f = e as NgrokFailure;
        if (f.code === 'ngrok_signed_out' && authtoken) {
          await this.teardown();
          if (this.closed) return;
          this.state = 'failed';
          this.error = {
            code: 'ngrok_signed_out',
            message:
              'ngrok did not accept the token you pasted in the app. Copy it again from "Your Authtoken" (dashboard.ngrok.com/get-started/your-authtoken), paste it under Grok Bot connection, then try again.',
          };
          this.o.onGateway(false, this.offReason());
          this.emit();
          return;
        }
        const code = f.code ?? 'ngrok_failed';
        return failed(code, code === 'ngrok_failed' ? { message: this.ngrokFailedMessage(f) } : undefined);
      }
      if (this.closed) return this.teardown();
      this.tunnel = 'hub';
      const list = await readTunnels(this.ngrok.apiPort);
      const t = list?.find((x) => x.port === this.o.port);
      if (!t)
        return failed('ngrok_failed', {
          message: `ngrok started, but its local status page did not list a public address for the Grok Bot port. ${NGROK_RETRY}`,
        });
      host = t.host;
      await this.gateway.close();
      try {
        this.gateway = await this.listen(this.o.port, token, host);
      } catch {
        return failed('port_busy');
      }
      const child = this.ngrok.child;
      void this.recordNgrok(this.ngrok);
      child.once('exit', () => {
        if (this.ngrok?.child === child) void this.lost();
      });
    }
    this.host = host;

    // 6. Call our own public address and check that this gateway got it, with the right Host.
    const nonce = randomBytes(16).toString('hex');
    const got = new Promise<boolean>((resolve) => {
      this.probes.set(nonce, resolve);
      setTimeout(() => resolve(false), 15_000).unref();
    });
    const call = (this.o.selfCheck ?? defaultSelfCheck)(host, nonce).catch(() => {});
    const ok = await Promise.race([got, call.then(async () => {
      // The request finished; give the probe a moment in case it is recorded just after.
      await new Promise((r) => setTimeout(r, 200));
      return this.probes.has(nonce) ? false : await got;
    })]);
    this.probes.delete(nonce);
    if (this.closed) return this.teardown();
    if (!ok) return failed('address_check_failed');

    // 7. Ready.
    this.state = 'waiting';
    this.error = null;
    this.o.onGateway(true, '');
    this.startWatch();
    const url = this.serverUrl()!;
    if (atStartup && this.saved.lastUsedUrl && this.saved.lastUsedUrl !== url)
      this.o.notify(`The Grok Bot address changed. In Grok, open Connect apps, edit the "Agent hub" connector and set its Server URL to ${url}`);
    this.emit();
  }

  /** While on, checks that the tunnel is still there. */
  private startWatch(): void {
    this.stopWatch();
    this.watch = setInterval(() => void this.checkTunnel(), this.o.watchMs ?? 15_000);
    this.watch.unref();
  }

  private stopWatch(): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
  }

  private async checkTunnel(): Promise<boolean> {
    if (this.state !== 'waiting' && this.state !== 'connected') return true;
    const apiPort = this.tunnel === 'hub' ? this.ngrok?.apiPort : this.ownerApiPort;
    const list = apiPort ? await readTunnels(apiPort) : null;
    const t = list?.find((x) => x.port === this.o.port && x.host === this.host);
    if (!t || (this.tunnel === 'owner' && t.inspect)) {
      await this.lost();
      return false;
    }
    return true;
  }

  private async recheck(): Promise<void> {
    await this.checkTunnel();
  }

  private async lost(): Promise<void> {
    if (this.state !== 'waiting' && this.state !== 'connected') return;
    await this.teardown();
    this.setFailed('tunnel_lost');
    this.o.onGateway(false, this.offReason());
    this.emit();
  }

  /** Closes the gateway and the hub's own ngrok. Never touches a tunnel the owner started. */
  private async teardown(): Promise<void> {
    this.stopWatch();
    const g = this.gateway;
    this.gateway = null;
    const n = this.ngrok;
    this.ngrok = null;
    if (g) await g.close();
    if (n) {
      await n.stop();
      // Normally gone by now. If only the keeper was killed, its ngrok still runs.
      if (n.pid !== null && running(n.pid)) await this.stopLeftoverNgrok();
      else this.o.store.setMeta(NGROK_KEY, 'null');
    }
    this.tunnel = null;
    this.ownerApiPort = null;
    this.host = null;
  }

  async off(): Promise<GrokBotConnection> {
    if (this.o.fixed) throw this.fixedError();
    if (this.attempt) await this.attempt.catch(() => {});
    const ownerTunnel = this.tunnel === 'owner';
    await this.teardown();
    this.state = 'off';
    this.error = null;
    this.notice = ownerTunnel
      ? 'The app no longer answers through the tunnel, but the ngrok window you opened is still running. Close it if you do not need it.'
      : null;
    this.saved.autoStart = false;
    this.writeSaved();
    this.o.onGateway(false, this.offReason());
    this.emit();
    return this.view();
  }

  async setAutoStart(v: unknown): Promise<GrokBotConnection> {
    if (this.o.fixed) throw this.fixedError();
    if (typeof v !== 'boolean') throw new HubError(400, 'invalid_request', 'autoStart must be true or false');
    this.saved.autoStart = v;
    this.writeSaved();
    this.emit();
    return this.view();
  }

  /** Replaces the password. The old one stops working at once; the tunnel stays. */
  async newPassword(): Promise<GrokBotConnection> {
    if (this.o.fixed) throw this.fixedError();
    if (this.attempt) await this.attempt;
    const token = randomBytes(32).toString('base64url');
    try {
      await this.o.secrets.set(CONNECTION_ACCOUNT, token);
    } catch {
      throw new HubError(503, 'credential_store_unavailable', MESSAGES.credential_store);
    }
    this.token = token;
    this.hasPassword = true;
    if (this.gateway && this.host) {
      await this.gateway.close();
      try {
        this.gateway = await this.listen(this.o.port, token, this.host);
      } catch {
        await this.teardown();
        this.setFailed('port_busy');
        this.o.onGateway(false, this.offReason());
        this.emit();
        return this.view();
      }
      if (this.state === 'connected') this.state = 'waiting';
    }
    this.emit();
    return this.view();
  }

  /** Stores the ngrok authtoken the owner pasted (the token, or the dashboard's whole command). */
  async setNgrokToken(text: unknown): Promise<GrokBotConnection> {
    if (this.o.fixed) throw this.fixedError();
    const token = parseNgrokToken(text);
    // The message never repeats what was pasted.
    if (!token)
      throw new HubError(400, 'invalid_ngrok_token', 'That does not look like an ngrok authtoken. Copy the token, or the whole "ngrok config add-authtoken" line, from your ngrok dashboard');
    try {
      await this.o.secrets.set(NGROK_TOKEN_ACCOUNT, token);
    } catch {
      throw new HubError(503, 'credential_store_unavailable', MESSAGES.credential_store);
    }
    this.hasNgrokToken = true;
    this.emit();
    return this.view();
  }

  async deleteNgrokToken(): Promise<GrokBotConnection> {
    if (this.o.fixed) throw this.fixedError();
    try {
      await this.o.secrets.delete(NGROK_TOKEN_ACCOUNT);
    } catch {
      throw new HubError(503, 'credential_store_unavailable', MESSAGES.credential_store);
    }
    this.hasNgrokToken = false;
    this.emit();
    return this.view();
  }

  /** The Authorization header value, for the owner's Copy button only. */
  async authorization(): Promise<{ headerName: 'Authorization'; value: string }> {
    let token = this.o.fixed && 'token' in this.o.fixed ? this.o.fixed.token : this.token;
    if (!token && !this.o.fixed) {
      try {
        token = await this.o.secrets.get(CONNECTION_ACCOUNT);
      } catch {
        throw new HubError(503, 'credential_store_unavailable', MESSAGES.credential_store);
      }
    }
    if (!token) throw new HubError(404, 'no_password', 'There is no Grok Bot password yet. Turn the connection on first');
    return { headerName: 'Authorization', value: `Bearer ${token}` };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.attempt) await this.attempt.catch(() => {});
    await this.teardown();
  }
}

/** POSTs to the public address with the probe header and no password. The answer does not matter. */
async function defaultSelfCheck(host: string, nonce: string): Promise<void> {
  await fetch(`https://${host}/mcp`, {
    method: 'POST',
    headers: { [PROBE_HEADER]: nonce, 'content-type': 'application/json', 'ngrok-skip-browser-warning': '1' },
    body: '{}',
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  }).then((r) => r.arrayBuffer());
}
