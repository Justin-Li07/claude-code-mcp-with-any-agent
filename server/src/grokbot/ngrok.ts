/**
 * Finding, starting and asking ngrok, for the Grok Bot connection (docs/PROTOCOL.md,
 * "Grok Bot connection").
 *
 * Never reads ngrok's configuration file or authtoken, never passes options that change them, and
 * never shows ngrok's own output: some ngrok errors repeat the authtoken, so only the error code is
 * kept.
 */
import type { ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { spawnKept } from './ngrok-process.js';

/** How to run ngrok, without a shell. `pre` comes before ngrok's own arguments (tests). */
export interface NgrokCommand {
  file: string;
  pre?: string[];
  /** Tests: ngrok leaves the hub's job on Windows, as the Microsoft Store's ngrok does. */
  detached?: boolean;
}

export interface NgrokTunnel {
  publicUrl: string;
  /** Public host name, lowercase, without a port. */
  host: string;
  /** The local port it forwards to, or null if it forwards elsewhere. */
  port: number | null;
  inspect: boolean;
}

export const DEFAULT_API_PORTS = [4040, 4041, 4042, 4043, 4044, 4045, 4046, 4047, 4048, 4049];

function exists(p: string): boolean {
  try {
    // lstat, because the Microsoft Store alias is a link that stat cannot always follow.
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds ngrok: NGROK_PATH, then PATH, then the Microsoft Store alias. Returns null when missing.
 */
export function findNgrok(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  if (env.NGROK_PATH) return exists(env.NGROK_PATH) ? env.NGROK_PATH : null;
  const isWin = platform === 'win32';
  const names = isWin ? ['ngrok.exe'] : ['ngrok'];
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(isWin ? ';' : ':')) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (!d) continue;
    for (const n of names) {
      const full = path.join(d, n);
      if (exists(full)) return full;
    }
  }
  if (isWin && env.LOCALAPPDATA) {
    const alias = path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'ngrok.exe');
    if (exists(alias)) return alias;
  }
  return null;
}

function portOf(addr: unknown): number | null {
  if (typeof addr !== 'string') return null;
  const m = /(?:^|:)(\d{1,5})\/?$/.exec(addr.trim());
  if (!m) return null;
  const host = addr.replace(/^[a-z]+:\/\//i, '').replace(/:\d+\/?$/, '');
  if (host && host !== addr.trim() && !/^(localhost|127\.0\.0\.1|\[::1\]|::1|0\.0\.0\.0)$/i.test(host)) return null;
  return Number(m[1]);
}

/** Reads the tunnels of the ngrok agent whose local API is on this port. null if none answers. */
export function readTunnels(apiPort: number, timeoutMs = 1500): Promise<NgrokTunnel[] | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: apiPort, path: '/api/tunnels', timeout: timeoutMs, headers: { accept: 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > 1024 * 1024) req.destroy();
        else chunks.push(c);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tunnels?: unknown };
          if (!Array.isArray(body.tunnels)) return resolve(null);
          const out: NgrokTunnel[] = [];
          for (const t of body.tunnels as { public_url?: unknown; config?: { addr?: unknown; inspect?: unknown } }[]) {
            if (typeof t?.public_url !== 'string' || !t.public_url.startsWith('https://')) continue;
            let host: string;
            try {
              host = new URL(t.public_url).hostname.toLowerCase();
            } catch {
              continue;
            }
            // ngrok's inspector is on unless the tunnel says otherwise.
            out.push({ publicUrl: t.public_url, host, port: portOf(t.config?.addr), inspect: t.config?.inspect !== false });
          }
          resolve(out);
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/** The first https tunnel to `port` on any ngrok agent, and which API port answered. */
export async function findTunnelTo(port: number, apiPorts: number[]): Promise<{ tunnel: NgrokTunnel; apiPort: number } | null> {
  const all = await Promise.all(apiPorts.map(async (p) => ({ p, list: await readTunnels(p) })));
  for (const { p, list } of all) {
    const t = list?.find((x) => x.port === port);
    if (t) return { tunnel: t, apiPort: p };
  }
  return null;
}

export type NgrokProblem = 'ngrok_signed_out' | 'ngrok_busy' | 'no_internet' | 'ngrok_failed';

export interface NgrokFailure {
  code: NgrokProblem;
  /** ngrok's own error code, such as ERR_NGROK_108, when it gave one. Never ngrok's text. */
  ngrokCode: string | null;
  /** How it ended: ngrok stopped by itself, or no public address appeared in time. */
  how?: 'exited' | 'timeout';
}

/** Maps an ngrok error code to our code. */
export function classifyNgrokCode(code: string): NgrokProblem {
  const n = Number(code.replace(/^ERR_NGROK_/, ''));
  if ([4018, 105, 106, 107, 4011, 4013, 4017].includes(n)) return 'ngrok_signed_out';
  if ([108, 334, 324].includes(n)) return 'ngrok_busy';
  return 'ngrok_failed';
}

const NETWORK = /failed to dial|no such host|dial tcp|i\/o timeout|connection refused|tls handshake|network is unreachable|failed to reconnect session|connectex/i;

export interface StartedNgrok {
  /** The keeper that runs ngrok; it exits with it. */
  child: ChildProcess;
  /** ngrok's own process number. */
  pid: number | null;
  /** Port of this agent's local API. */
  apiPort: number;
  /** Stops ngrok and waits until it is gone, at most a few seconds. */
  stop(): Promise<void>;
}

/**
 * Starts `ngrok http 127.0.0.1:<port> --inspect=false` and waits for its tunnel. Resolves with the
 * running process, or rejects with an NgrokFailure (the process is stopped first).
 */
export function startNgrok(cmd: NgrokCommand, port: number, timeoutMs: number, authtoken: string | null = null): Promise<StartedNgrok> {
  return new Promise((resolve, reject) => {
    const args = [...(cmd.pre ?? []), 'http', `127.0.0.1:${port}`, '--inspect=false', '--log=stdout', '--log-format=json'];
    let child: ChildProcess;
    try {
      // A token pasted in the app reaches ngrok only through its environment, never its arguments.
      const env = authtoken ? { ...process.env, NGROK_AUTHTOKEN: authtoken } : process.env;
      // Under a keeper, so ngrok ends with the hub however the hub ends.
      child = spawnKept(cmd.file, args, env, cmd.detached);
    } catch {
      reject({ code: 'ngrok_failed', ngrokCode: null } satisfies NgrokFailure);
      return;
    }
    let done = false;
    let apiPort: number | null = null;
    let tunnelSeen = false;
    let network = false;
    let ngrokCode: string | null = null;
    let pid: number | null = null;
    child.on('message', (m: { pid?: unknown }) => {
      if (typeof m?.pid === 'number') pid = m.pid;
      succeed();
    });
    const exited = new Promise<void>((r) => {
      child.once('exit', () => r());
      child.once('error', () => r());
    });
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // The closed pipe makes the keeper stop ngrok and then end itself.
      if (child.connected) child.disconnect();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([exited, new Promise<void>((r) => (timer = setTimeout(r, 5000)))]);
      clearTimeout(timer);
    };
    const fail = (f: NgrokFailure) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void stop().then(() => reject(f));
    };
    const succeed = () => {
      if (done || apiPort === null || !tunnelSeen || pid === null) return;
      done = true;
      clearTimeout(timer);
      resolve({ child, pid, apiPort, stop });
    };
    const onLine = (line: string) => {
      if (done) return;
      const code = /ERR_NGROK_\d+/.exec(line)?.[0];
      if (code) {
        ngrokCode = code;
        const kind = classifyNgrokCode(code);
        if (kind !== 'ngrok_failed') return fail({ code: kind, ngrokCode: code });
      }
      if (NETWORK.test(line)) network = true;
      let rec: Record<string, unknown> | null = null;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (rec.msg === 'starting web service' && typeof rec.addr === 'string') {
        const p = portOf(rec.addr);
        if (p) apiPort = p;
      }
      if (rec.msg === 'started tunnel' && typeof rec.url === 'string' && rec.url.startsWith('https://')) tunnelSeen = true;
      succeed();
    };
    createInterface({ input: child.stdout! }).on('line', onLine);
    createInterface({ input: child.stderr! }).on('line', onLine);
    child.on('error', () => fail({ code: 'ngrok_failed', ngrokCode: null }));
    child.on('exit', () =>
      fail(ngrokCode ? { code: classifyNgrokCode(ngrokCode), ngrokCode, how: 'exited' } : { code: network ? 'no_internet' : 'ngrok_failed', ngrokCode: null, how: 'exited' }),
    );
    // Only blame the internet when ngrok said it could not reach its service.
    const timer = setTimeout(() => fail({ code: network ? 'no_internet' : 'ngrok_failed', ngrokCode, how: 'timeout' }), timeoutMs);
  });
}

/**
 * The authtoken in what the owner pasted: the token alone, or the dashboard's whole command,
 * `ngrok config add-authtoken <token>` (with quotes, ngrok.exe or a path). Null if none.
 */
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
