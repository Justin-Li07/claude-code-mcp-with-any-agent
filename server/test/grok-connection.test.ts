// The Grok Bot connection with a fake ngrok and fake ngrok local APIs. No public tunnel is opened,
// and no real ngrok, port 4040, 4317 or 4318 is used.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { CONNECTION_ACCOUNT } from '../src/grokbot/connection.js';
import { PROBE_HEADER } from '../src/grokbot/gateway.js';
import { findNgrok } from '../src/grokbot/ngrok.js';
import { connectGrokBot, Stop } from '../src/commands/grok-connect.js';
import { spawnSync } from 'node:child_process';
import { MemorySecretStore } from '../src/secrets.js';
import type { GrokBotConnection } from '../src/types.js';
import { openSocket, startTestApp, until, type TestApp } from './helpers.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-ngrok.mjs');

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Sends a request to the gateway as if through the tunnel, with the public Host. */
function viaTunnel(gwPort: number, host: string, headers: Record<string, string> = {}, body = '{}'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: gwPort, path: '/mcp', method: 'POST', headers: { host, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** A fake ngrok local API with a tunnel the owner started. */
async function ownerApi(tunnels: { host: string; port: number; inspect: boolean }[]) {
  const port = await freePort();
  const state = { tunnels };
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tunnels: state.tunnels.map((t) => ({ public_url: `https://${t.host}`, proto: 'https', config: { addr: `http://localhost:${t.port}`, inspect: t.inspect } })) }));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  return { port, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}

interface Setup {
  t: TestApp;
  gwPort: number;
  host: string;
  argvFile: string;
  logs: string[];
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(opts: { mode?: string; host?: string; apiPorts?: number[]; dataDir?: string; secrets?: MemorySecretStore; selfCheck?: 'ok' | 'none' | 'wrong-host'; ngrok?: null } = {}): Promise<Setup> {
  const gwPort = await freePort();
  const fakeApi = await freePort();
  const host = opts.host ?? 'fake-hub.example.test';
  const dir = mkdtempSync(path.join(tmpdir(), 'grok-conn-'));
  const argvFile = path.join(dir, 'argv.json');
  const logs: string[] = [];
  const selfCheck = async (h: string, nonce: string) => {
    if (opts.selfCheck === 'none') return;
    await viaTunnel(gwPort, opts.selfCheck === 'wrong-host' ? `127.0.0.1:${gwPort}` : h, { [PROBE_HEADER]: nonce });
  };
  const t = await startTestApp({
    dataDir: opts.dataDir,
    secrets: opts.secrets,
    log: (l) => logs.push(l),
    grokConnection: {
      port: gwPort,
      apiPorts: opts.apiPorts ?? [],
      ngrok:
        opts.ngrok === null
          ? () => null
          : { file: process.execPath, pre: [FAKE, `--mode=${opts.mode ?? 'ok'}`, `--api-port=${fakeApi}`, `--host=${host}`, `--argv-file=${argvFile}`] },
      selfCheck,
      startTimeoutMs: 3000,
      watchMs: 200,
    },
  });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => t.close());
  return { t, gwPort, host, argvFile, logs };
}

const conn = async (t: TestApp) => (await t.api<GrokBotConnection>('GET', '/api/grokbot/connection')).body;
const on = async (t: TestApp, body?: unknown) => t.api<GrokBotConnection>('POST', '/api/grokbot/connection/on', body ?? {});
const header = async (t: TestApp) => (await t.api<{ headerName: string; value: string }>('GET', '/api/grokbot/connection/authorization')).body.value;

describe('Grok Bot connection', () => {
  it('starts off, then turns on with a hub-started ngrok, without restart', async () => {
    const s = await setup();
    const sock = await openSocket(s.t);
    cleanups.push(() => sock.close());
    expect(await conn(s.t)).toMatchObject({ state: 'off', serverUrl: null, hasPassword: false, autoStart: false, setBy: 'app', tunnel: null });
    expect(s.t.app.gateway).toBeNull();

    const r = await on(s.t);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ state: 'waiting', error: null, serverUrl: `https://${s.host}/mcp`, headerName: 'Authorization', hasPassword: true, autoStart: true, tunnel: 'hub', serverUrlChanged: false });
    expect(s.t.app.gateway?.port).toBe(s.gwPort);
    await sock.waitFor((e) => e.type === 'grokbot.connection' && e.connection.state === 'starting');
    await sock.waitFor((e) => e.type === 'grokbot.connection' && e.connection.state === 'waiting');

    // ngrok was started for the gateway port only, with the inspector off and no password.
    const { args } = JSON.parse(readFileSync(s.argvFile, 'utf8')) as { args: string[] };
    expect(args).toEqual(['http', `127.0.0.1:${s.gwPort}`, '--inspect=false', '--log=stdout', '--log-format=json']);
    expect(args.join(' ')).not.toContain(String(s.t.port));

    // The password: strong, in the credential store, the same as the Copy route, and nowhere else.
    const token = (await s.t.secrets.get(CONNECTION_ACCOUNT))!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const res = await fetch(`${s.t.base}/api/grokbot/connection/authorization`, { headers: { authorization: `Bearer ${s.t.session}` } });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ headerName: 'Authorization', value: `Bearer ${token}` });
    expect(JSON.stringify(r.body)).not.toContain(token);
    expect(JSON.stringify(sock.events)).not.toContain(token);
    expect(s.logs.join('\n')).not.toContain(token);
    expect(readFileSync(s.argvFile, 'utf8')).not.toContain(token);
    for (const f of ['hub.sqlite', 'hub.sqlite-wal']) {
      const p = path.join(s.t.dataDir, f);
      if (existsSync(p)) expect(readFileSync(p).includes(Buffer.from(token))).toBe(false);
    }

    // Grok Bots become available: the gateway answers through the tunnel with the password.
    expect(await viaTunnel(s.gwPort, s.host)).toBe(401);
    expect((await conn(s.t)).state).toBe('waiting');
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(await viaTunnel(s.gwPort, s.host, { authorization: `Bearer ${token}` }, init)).toBe(200);
    const c = await conn(s.t);
    expect(c.state).toBe('connected');
    expect(Date.now() - Date.parse(c.lastConnectedAt!)).toBeLessThan(5000);
    await sock.waitFor((e) => e.type === 'grokbot.connection' && e.connection.state === 'connected');
  });

  it('turning off closes the gateway and stops only the ngrok it started; the password stays', async () => {
    const s = await setup();
    await on(s.t);
    const token = await header(s.t);
    const { pid } = JSON.parse(readFileSync(s.argvFile, 'utf8')) as { pid: number };
    const off = await s.t.api<GrokBotConnection>('POST', '/api/grokbot/connection/off');
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ state: 'off', serverUrl: null, autoStart: false, hasPassword: true, notice: null });
    expect(s.t.app.gateway).toBeNull();
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    await expect(viaTunnel(s.gwPort, s.host)).rejects.toThrow();
    // Same password after off and on.
    expect((await on(s.t)).body.state).toBe('waiting');
    expect(await header(s.t)).toBe(token);
  });

  it('a new password replaces the old one at once and keeps the tunnel', async () => {
    const s = await setup();
    await on(s.t);
    const old = await header(s.t);
    await viaTunnel(s.gwPort, s.host, { authorization: old });
    const r = await s.t.api<GrokBotConnection>('POST', '/api/grokbot/connection/new-password');
    expect(r.body).toMatchObject({ state: 'waiting', serverUrl: `https://${s.host}/mcp`, tunnel: 'hub' });
    const fresh = await header(s.t);
    expect(fresh).not.toBe(old);
    expect(await viaTunnel(s.gwPort, s.host, { authorization: old })).toBe(401);
    expect(await viaTunnel(s.gwPort, s.host, { authorization: fresh }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).toBe(200);
  });

  it('reuses a tunnel the owner started, and on off leaves it running and says so', async () => {
    const gwPortHolder = await freePort();
    // The owner's ngrok forwards to the gateway port with the inspector off.
    const api = await ownerApi([{ host: 'owner-tunnel.example.test', port: gwPortHolder, inspect: false }]);
    cleanups.push(api.close);
    const s2 = await (async () => {
      const t = await startTestApp({
        grokConnection: {
          port: gwPortHolder,
          apiPorts: [api.port],
          ngrok: () => {
            throw new Error('must not start ngrok');
          },
          selfCheck: async (h, nonce) => void (await viaTunnel(gwPortHolder, h, { [PROBE_HEADER]: nonce })),
          watchMs: 200,
        },
      });
      cleanups.push(() => t.close());
      return t;
    })();
    const r = await on(s2);
    expect(r.body).toMatchObject({ state: 'waiting', tunnel: 'owner', serverUrl: 'https://owner-tunnel.example.test/mcp' });
    const off = await s2.api<GrokBotConnection>('POST', '/api/grokbot/connection/off');
    expect(off.body.state).toBe('off');
    expect(off.body.notice).toMatch(/ngrok window you opened is still running/);
    expect(s2.app.gateway).toBeNull();
    // The owner's tunnel (its API) is untouched.
    expect(api.state.tunnels).toHaveLength(1);
  });

  it('refuses an owner tunnel that records requests', async () => {
    const gwPort = await freePort();
    const api = await ownerApi([{ host: 'inspecting.example.test', port: gwPort, inspect: true }]);
    cleanups.push(api.close);
    const t = await startTestApp({ grokConnection: { port: gwPort, apiPorts: [api.port], ngrok: () => null, selfCheck: async () => {} } });
    cleanups.push(() => t.close());
    const r = await on(t);
    expect(r.body.state).toBe('failed');
    expect(r.body.error?.code).toBe('ngrok_inspecting');
    expect(t.app.gateway).toBeNull();
  });

  it('reports the tunnel dropping later', async () => {
    const s = await setup({ mode: 'exit_later' });
    const sock = await openSocket(s.t);
    cleanups.push(() => sock.close());
    expect((await on(s.t)).body.state).toBe('waiting');
    const e = await sock.waitFor((x) => x.type === 'grokbot.connection' && x.connection.state === 'failed', 10_000);
    expect(e.type === 'grokbot.connection' && e.connection.error?.code).toBe('tunnel_lost');
    expect(s.t.app.gateway).toBeNull();
    // Grok Bots show the reason.
    const bot = await s.t.api<{ statusReason: string }>('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'https://example.com/hook', webhookKey: 'k' });
    expect(bot.body.statusReason).toMatch(/tunnel stopped/);
  });

  it('reports an owner tunnel that disappears', async () => {
    const gwPort = await freePort();
    const api = await ownerApi([{ host: 'owner2.example.test', port: gwPort, inspect: false }]);
    cleanups.push(api.close);
    const t = await startTestApp({
      grokConnection: { port: gwPort, apiPorts: [api.port], ngrok: () => null, selfCheck: async (h, n) => void (await viaTunnel(gwPort, h, { [PROBE_HEADER]: n })), watchMs: 100 },
    });
    cleanups.push(() => t.close());
    expect((await on(t)).body.state).toBe('waiting');
    api.state.tunnels = [];
    await until(async () => (await conn(t)).error?.code === 'tunnel_lost');
  });

  it.each([
    ['signed_out', 'ngrok_signed_out', /not signed in/],
    ['busy', 'ngrok_busy', /only one at a time/],
    ['offline', 'no_internet', /internet/],
    ['other', 'ngrok_failed', /stopped with its error ERR_NGROK_9999[\s\S]*ngrok\.com\/docs\/errors\/err_ngrok_9999/],
  ])('ngrok %s gives %s in plain words, never ngrok text', async (mode, code, words) => {
    const s = await setup({ mode });
    const r = await on(s.t);
    expect(r.body.state).toBe('failed');
    expect(r.body.error?.code).toBe(code);
    expect(r.body.error?.message).toMatch(words);
    expect(JSON.stringify(r.body)).not.toContain('FAKE-AUTHTOKEN');
    expect(s.logs.join('\n')).not.toContain('FAKE-AUTHTOKEN');
    expect(s.t.app.gateway).toBeNull();
    expect(r.body.autoStart).toBe(false);
  });

  it('ngrok that stops at once, or never shows an address, gets what is known and a next step', async () => {
    let s = await setup({ mode: 'silent_exit' });
    let r = await on(s.t);
    expect(r.body.error?.code).toBe('ngrok_failed');
    expect(r.body.error?.message).toMatch(/stopped as soon as it started, without saying why[\s\S]*try again[\s\S]*paste your ngrok authtoken/);
    expect(r.body.error?.message).not.toMatch(/ERR_NGROK|internet/);
    s = await setup({ mode: 'hang' });
    r = await on(s.t);
    expect(r.body.error?.code).toBe('ngrok_failed');
    expect(r.body.error?.message).toMatch(/no public address appeared within 3 seconds, and ngrok reported no error[\s\S]*paste your ngrok authtoken/);
    // No command line: ngrok run by hand would not have the token pasted in the app.
    expect(r.body.error?.message).not.toMatch(/ngrok http|Command Prompt/);
    expect(r.body.error?.message).not.toMatch(/internet/);
  });

  it('a wrong NGROK_PATH says the path is wrong', async () => {
    const t = await startTestApp({ env: { NGROK_PATH: 'C:\\nowhere\\ngrok.exe' }, grokConnection: { apiPorts: [], port: await freePort() } });
    cleanups.push(() => t.close());
    const r = await on(t);
    expect(r.body.error?.code).toBe('ngrok_missing');
    expect(r.body.error?.message).toMatch(/NGROK_PATH is set to C:\\nowhere\\ngrok\.exe, but there is no ngrok program there/);
    expect(r.body.error?.message).not.toMatch(/not installed/);
  });

  it('ngrok missing', async () => {
    const s = await setup({ ngrok: null });
    const r = await on(s.t);
    expect(r.body).toMatchObject({ state: 'failed', error: { code: 'ngrok_missing' } });
    expect(r.body.error!.message).toMatch(/Microsoft Store/);
  });

  it('gateway port in use', async () => {
    const s = await setup();
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(s.gwPort, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const r = await on(s.t);
    expect(r.body).toMatchObject({ state: 'failed', error: { code: 'port_busy' } });
    expect(existsSync(s.argvFile)).toBe(false); // ngrok was not started
  });

  it('an address that does not reach this gateway fails the check', async () => {
    for (const mode of ['none', 'wrong-host'] as const) {
      const s = await setup({ selfCheck: mode });
      const r = await on(s.t);
      expect(r.body).toMatchObject({ state: 'failed', error: { code: 'address_check_failed' } });
      expect(s.t.app.gateway).toBeNull();
    }
  }, 60_000);

  it('a broken credential store', async () => {
    const secrets = new MemorySecretStore();
    const s = await setup({ secrets });
    secrets.failing = true;
    const r = await on(s.t);
    expect(r.body).toMatchObject({ state: 'failed', error: { code: 'credential_store' } });
  });

  it('turns on again at the next start with the same password, and flags a changed address', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'grok-conn-data-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const secrets = new MemorySecretStore();
    const a = await setup({ dataDir, secrets, host: 'first.example.test' });
    await on(a.t);
    const token = await header(a.t);
    await viaTunnel(a.gwPort, a.host, { authorization: token }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect((await conn(a.t)).state).toBe('connected');
    await a.t.close();
    cleanups.length = cleanups.length - 1; // already closed

    // Same address: back on by itself, same password, no flag.
    const b = await setup({ dataDir, secrets, host: 'first.example.test' });
    await until(async () => (await conn(b.t)).state === 'waiting');
    expect(await conn(b.t)).toMatchObject({ serverUrlChanged: false, autoStart: true, hasPassword: true });
    expect(await header(b.t)).toBe(token);
    await b.t.close();
    cleanups.length = cleanups.length - 1;

    // New address: flagged, with a notice, until a Grok Bot uses the new one.
    const c = await setup({ dataDir, secrets, host: 'second.example.test' });
    await until(async () => (await conn(c.t)).state === 'waiting');
    const v = await conn(c.t);
    expect(v).toMatchObject({ serverUrl: 'https://second.example.test/mcp', serverUrlChanged: true, previousServerUrl: 'https://first.example.test/mcp' });
    const notices = (await c.t.api<{ kind: string; text: string }[]>('GET', '/api/notices')).body;
    expect(notices.find((n) => n.kind === 'grokbot_connection')?.text).toMatch(/Server URL to https:\/\/second\.example\.test\/mcp/);
    expect(await header(c.t)).toBe(token);
    await viaTunnel(c.gwPort, c.host, { authorization: token }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect(await conn(c.t)).toMatchObject({ state: 'connected', serverUrlChanged: false, previousServerUrl: null });
  }, 60_000);

  it('stays off at the next start after the owner turned it off, and autoStart can be changed', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'grok-conn-data-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const secrets = new MemorySecretStore();
    const a = await setup({ dataDir, secrets });
    expect((await on(a.t, { autoStart: false })).body).toMatchObject({ state: 'waiting', autoStart: false });
    expect((await a.t.api<GrokBotConnection>('PATCH', '/api/grokbot/connection', { autoStart: true })).body.autoStart).toBe(true);
    expect((await a.t.api('PATCH', '/api/grokbot/connection', { autoStart: 'yes' })).status).toBe(400);
    await a.t.api('POST', '/api/grokbot/connection/off');
    await a.t.close();
    cleanups.length = cleanups.length - 1;
    const b = await setup({ dataDir, secrets });
    await new Promise((r) => setTimeout(r, 500));
    expect(await conn(b.t)).toMatchObject({ state: 'off', autoStart: false, hasPassword: true });
    expect(existsSync(b.argvFile)).toBe(false);
  }, 60_000);

  it('agents, turn tokens and the owner key cannot reach any of it', async () => {
    const s = await setup();
    const turn = s.t.app.hub.issueTurnToken('mock-a', 'none');
    const routes: [string, string][] = [
      ['GET', '/api/grokbot/connection'],
      ['POST', '/api/grokbot/connection/on'],
      ['POST', '/api/grokbot/connection/off'],
      ['POST', '/api/grokbot/connection/new-password'],
      ['PATCH', '/api/grokbot/connection'],
      ['GET', '/api/grokbot/connection/authorization'],
    ];
    for (const bearer of [s.t.ownerKey, turn, 'nonsense', '']) {
      for (const [method, p] of routes) {
        const res = await fetch(s.t.base + p, { method, headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, body: method === 'GET' ? undefined : '{}' });
        expect(res.status, `${method} ${p}`).toBe(401);
      }
    }
    expect(existsSync(s.argvFile)).toBe(false);
    expect(await s.t.secrets.get(CONNECTION_ACCOUNT)).toBeNull();
    // The main MCP server has no tool for it (mcp.test.ts checks the exact list).
    const res = await fetch(`${s.t.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.t.ownerKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(await res.text()).not.toMatch(/grokbot_connection|gateway_on|connection/i);
  });

  it('GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST keep working and take priority', async () => {
    const gwPort = await freePort();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'grok-conn-env-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const token = 'e'.repeat(40);
    const t = await startTestApp({
      dataDir,
      gateway: undefined,
      env: { GATEWAY_TOKEN: token, GATEWAY_PUBLIC_HOST: 'env.example.test', GATEWAY_PORT: String(gwPort) },
      grokConnection: { ngrok: () => null, apiPorts: [] },
    });
    cleanups.push(() => t.close());
    expect(await conn(t)).toMatchObject({ state: 'waiting', setBy: 'environment', serverUrl: 'https://env.example.test/mcp', tunnel: null, autoStart: false });
    expect(await header(t)).toBe(`Bearer ${token}`);
    for (const [m, p] of [['POST', '/api/grokbot/connection/on'], ['POST', '/api/grokbot/connection/off'], ['POST', '/api/grokbot/connection/new-password'], ['PATCH', '/api/grokbot/connection']] as const) {
      const r = await t.api<{ error: { code: string } }>(m, p, { autoStart: true });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('set_by_environment');
    }
    expect(await viaTunnel(gwPort, 'env.example.test', { authorization: `Bearer ${token}` }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).toBe(200);
    expect((await conn(t)).state).toBe('connected');
  });

  it('invalid environment settings fail with a plain reason', async () => {
    const t = await startTestApp({ gateway: undefined, env: { GATEWAY_TOKEN: 'short', GATEWAY_PUBLIC_HOST: 'x.example.test' }, grokConnection: { ngrok: () => null, apiPorts: [] } });
    cleanups.push(() => t.close());
    expect(await conn(t)).toMatchObject({ state: 'failed', setBy: 'environment', error: { code: 'environment_invalid' } });
    expect((await conn(t)).error!.message).not.toContain('short');
  });
});

describe('ngrok sign-in in the app', () => {
  const TOKEN = 'tok_' + 'A1b2C3d4'.repeat(4);
  it('stores a pasted token (alone or as the dashboard command), gives it to ngrok only through its environment, and never returns it', async () => {
    const s = await setup({ mode: 'require_token' });
    // Without a token, ngrok is not signed in yet.
    let r = await on(s.t);
    expect(r.body.error).toMatchObject({ code: 'ngrok_signed_out' });
    expect(r.body.error!.message).toMatch(/not signed in yet[\s\S]*paste it in the app/);
    expect(r.body.hasNgrokToken).toBe(false);

    for (const bad of ['', 'hello world', 'ngrok config add-authtoken', 'rm -rf x', 'short', 'ngrok config add-authtoken a b', 42]) {
      const x = await s.t.api<{ error: { code: string; message: string } }>('PUT', '/api/grokbot/connection/ngrok-token', { text: bad });
      expect(x.status, String(bad)).toBe(400);
      expect(x.body.error.code).toBe('invalid_ngrok_token');
      if (typeof bad === 'string' && bad && !bad.includes('add-authtoken')) expect(x.body.error.message).not.toContain(bad);
    }
    const put = await s.t.api<GrokBotConnection>('PUT', '/api/grokbot/connection/ngrok-token', { text: `  "C:\\Program Files\\ngrok.exe" config add-authtoken "${TOKEN}"\n` });
    expect(put.status).toBe(200);
    expect(put.body.hasNgrokToken).toBe(true);
    expect(JSON.stringify(put.body)).not.toContain(TOKEN);
    expect(await s.t.secrets.get('__ngrok_authtoken__')).toBe(TOKEN);

    r = await on(s.t);
    expect(r.body.state).toBe('waiting');
    const rec = JSON.parse(readFileSync(s.argvFile, 'utf8')) as { args: string[]; envToken: string | null };
    expect(rec.envToken).toBe(TOKEN);
    expect(rec.args.join(' ')).not.toContain(TOKEN);
    expect(s.logs.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(await conn(s.t))).not.toContain(TOKEN);
    expect(JSON.stringify((await s.t.api('GET', '/api/notices')).body)).not.toContain(TOKEN);
    for (const f of ['hub.sqlite', 'hub.sqlite-wal']) {
      const p = path.join(s.t.dataDir, f);
      if (existsSync(p)) expect(readFileSync(p).includes(Buffer.from(TOKEN))).toBe(false);
    }

    // The token alone works too, and DELETE removes it.
    expect((await s.t.api<GrokBotConnection>('PUT', '/api/grokbot/connection/ngrok-token', { text: TOKEN })).status).toBe(200);
    const del = await s.t.api<GrokBotConnection>('DELETE', '/api/grokbot/connection/ngrok-token');
    expect(del.body.hasNgrokToken).toBe(false);
    expect(await s.t.secrets.get('__ngrok_authtoken__')).toBeNull();
  });

  it('a stored token that ngrok refuses says the token was not accepted, without repeating it', async () => {
    const s = await setup({ mode: 'require_token' });
    const bad = 'bad' + 'x'.repeat(30);
    await s.t.api('PUT', '/api/grokbot/connection/ngrok-token', { text: bad });
    const r = await on(s.t);
    expect(r.body.error).toMatchObject({ code: 'ngrok_signed_out' });
    expect(r.body.error!.message).toMatch(/did not accept the token you pasted/);
    expect(JSON.stringify(r.body)).not.toContain(bad);
    expect(s.logs.join('\n')).not.toContain(bad);
  });

  it('agents and the owner key cannot set it, and agent CLIs never get NGROK_AUTHTOKEN', async () => {
    const s = await setup();
    for (const m of ['PUT', 'DELETE']) {
      const res = await fetch(`${s.t.base}/api/grokbot/connection/ngrok-token`, { method: m, headers: { authorization: `Bearer ${s.t.ownerKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: TOKEN }) });
      expect(res.status).toBe(401);
    }
    const { subscriptionEnv } = await import('../src/adapters/billing.js');
    expect(subscriptionEnv({ NGROK_AUTHTOKEN: 'x', ngrok_authtoken: 'y', PATH: 'p' })).toEqual({ PATH: 'p', NoDefaultCurrentDirectoryInExePath: '1' });
  });
});

describe('Connect Grok Bot command', () => {
  const run = async (t: TestApp) => {
    const lines: string[] = [];
    const copied: string[] = [];
    let error: string | null = null;
    try {
      await connectGrokBot({ port: t.port, dataDir: t.dataDir, say: (l = '') => lines.push(l), copy: (x) => (copied.push(x), true) });
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      error = e.message;
    }
    return { out: lines.join('\n'), copied, error };
  };

  it('turns it on, copies the Authorization value without printing it, and shows the steps', async () => {
    const s = await setup();
    const r = await run(s.t);
    expect(r.error).toBeNull();
    const token = (await s.t.secrets.get(CONNECTION_ACCOUNT))!;
    expect(r.copied).toEqual([`Bearer ${token}`]);
    expect(r.out).not.toContain(token);
    for (const w of ['Connect apps', 'Add a custom connector', 'Agent hub', 'Remote HTTPS', `https://${s.host}/mcp`, 'Authorization', 'Ctrl+V', 'Add plugin']) expect(r.out).toContain(w);
    expect(r.out).not.toMatch(/\bSave\b/);
    expect(await conn(s.t)).toMatchObject({ state: 'waiting', autoStart: true });
    const notices = (await s.t.api<{ kind: string }[]>('GET', '/api/notices')).body;
    expect(notices.some((n) => n.kind === 'grokbot_connection')).toBe(true);
  });

  it.each([
    [{ ngrok: null }, /ngrok is not installed[\s\S]*Microsoft Store/],
    [{ mode: 'signed_out' }, /not signed in[\s\S]*paste it in the app/],
    [{ mode: 'offline' }, /internet/],
  ] as const)('explains failures in plain words (%o)', async (opts, words) => {
    const s = await setup(opts as never);
    const r = await run(s.t);
    expect(r.error).toMatch(words);
    expect(r.copied).toEqual([]);
    expect(r.error).not.toContain('FAKE-AUTHTOKEN');
  });

  it('explains a busy gateway port', async () => {
    const s = await setup();
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(s.gwPort, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    expect((await run(s.t)).error).toMatch(/Another program is using the Grok Bot port/);
  });

  it('explains an app already running on settings set by hand, and still copies the value', async () => {
    const gwPort = await freePort();
    const token = 'h'.repeat(40);
    const t = await startTestApp({ gateway: undefined, env: { GATEWAY_TOKEN: token, GATEWAY_PUBLIC_HOST: 'hand.example.test', GATEWAY_PORT: String(gwPort) }, grokConnection: { ngrok: () => null, apiPorts: [] } });
    cleanups.push(() => t.close());
    const r = await run(t);
    expect(r.error).toBeNull();
    expect(r.out).toMatch(/GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST set by hand/);
    expect(r.out).toContain('https://hand.example.test/mcp');
    expect(r.copied).toEqual([`Bearer ${token}`]);
  });

  it('explains an older app that has no connection button', async () => {
    // A stand-in for an older hub: accepts the sign-in but has no /api/grokbot routes.
    const dataDir = mkdtempSync(path.join(tmpdir(), 'grok-old-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const old = http.createServer((req, res) => {
      res.writeHead(req.url === '/api/session' && req.method === 'POST' ? 200 : 404, { 'content-type': 'application/json' });
      res.end(req.url === '/api/session' && req.method === 'POST' ? JSON.stringify({ sessionToken: 'x'.repeat(43) }) : '{}');
    });
    await new Promise<void>((r) => old.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => old.close(() => r())));
    const lines: string[] = [];
    await expect(
      connectGrokBot({ port: (old.address() as { port: number }).port, dataDir, say: (l = '') => lines.push(l), copy: () => true }),
    ).rejects.toThrow(/older version[\s\S]*Close the window/);
  });

  it('refuses without a window where the owner types, so agents cannot use it', () => {
    const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'grok-connect.mjs');
    const r = spawnSync(process.execPath, [scripts], { input: 'connect\n', encoding: 'utf8', env: { ...process.env, PORT: '1' } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/needs a window where you can type/);
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'commands', 'grok-connect.ts');
    const tsx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const r2 = spawnSync(process.execPath, [tsx, dist], { input: 'connect\n', encoding: 'utf8', env: { ...process.env, PORT: '1', HUB_DATA_DIR: tmpdir() } });
    expect(r2.status).toBe(1);
    expect(r2.stderr).toMatch(/needs an interactive terminal/);
  }, 60_000);
});

describe('findNgrok', () => {
  it('finds NGROK_PATH, then PATH, then the Microsoft Store alias', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'find-ngrok-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const onPath = path.join(root, 'bin');
    const store = path.join(root, 'local', 'Microsoft', 'WindowsApps');
    mkdirSync(onPath, { recursive: true });
    mkdirSync(store, { recursive: true });
    expect(findNgrok({ PATH: onPath, LOCALAPPDATA: path.join(root, 'local') }, 'win32')).toBeNull();
    writeFileSync(path.join(store, 'ngrok.exe'), '');
    expect(findNgrok({ PATH: onPath, LOCALAPPDATA: path.join(root, 'local') }, 'win32')).toBe(path.join(store, 'ngrok.exe'));
    writeFileSync(path.join(onPath, 'ngrok.exe'), '');
    expect(findNgrok({ PATH: `${root};${onPath}`, LOCALAPPDATA: path.join(root, 'local') }, 'win32')).toBe(path.join(onPath, 'ngrok.exe'));
    const custom = path.join(root, 'custom.exe');
    writeFileSync(custom, '');
    expect(findNgrok({ NGROK_PATH: custom, PATH: onPath }, 'win32')).toBe(custom);
    expect(findNgrok({ NGROK_PATH: path.join(root, 'missing.exe'), PATH: onPath }, 'win32')).toBeNull();
  });
});

// createApp is imported so the type of AppOptions.grokConnection is checked here too.
void createApp;
