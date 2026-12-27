import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createApp } from '../src/app.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { subscriptionEnv } from '../src/adapters/billing.js';
import { CODE_TTL_MS, createSignInCode, OWNER_KEY_ACCOUNT } from '../src/auth.js';
import { newId, nowIso } from '../src/db.js';
import { MemorySecretStore } from '../src/secrets.js';
import type { Notice } from '../src/types.js';
import { CLOSE_SIGNED_OUT } from '../src/ws.js';
import { openSocket, startTestApp, type TestApp } from './helpers.js';

/** Signs in another browser and returns its session token. */
async function createSession(t: TestApp): Promise<string> {
  const code = t.app.auth.newSignInCode();
  const r = await fetch(t.base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  return ((await r.json()) as { sessionToken: string }).sessionToken;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const wsSession = (token: string) => ['hub.v1', `hub-session.${token}`];

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const post = (code: unknown) =>
  fetch(`${t!.base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });

/** Status of a /ws upgrade offering these subprotocols and headers; 101 when it opens. */
function socketStatus(protocols: string[], headers: Record<string, string> = {}, onOpen?: (ws: WebSocket) => void): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${t!.port}/ws`, protocols, { headers });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('open', () => {
      onOpen?.(ws);
      ws.close();
      resolve(101);
    });
    ws.on('error', () => {});
  });
}

describe('owner session', () => {
  it('requires the session token for /api and /ws, except health and sign-in', async () => {
    t = await startTestApp();
    for (const [method, p] of [['GET', '/api/agents'], ['GET', '/api/rooms'], ['POST', '/api/rooms'], ['GET', '/api/notices'], ['GET', '/api/nope']] as const) {
      const r = await t.api(method, p, method === 'POST' ? { name: 'x', agentIds: ['mock-a'] } : undefined, { authorization: '' });
      expect(r.status, `${method} ${p}`).toBe(401);
      expect(r.body).toMatchObject({ error: { code: 'not_signed_in' } });
    }
    expect((await t.api('GET', '/api/agents', undefined, bearer('forged-session-value-xxxxxxxx'))).status).toBe(401);
    expect((await t.api('GET', '/api/health', undefined, { authorization: '' })).status).toBe(200);
    expect((await t.api('GET', '/api/agents')).status).toBe(200);
    // The owner key is for /mcp only; it does not open /api or /ws.
    expect((await t.api('GET', '/api/agents', undefined, bearer(t.ownerKey))).status).toBe(401);
    expect(await socketStatus(['hub.v1'])).toBe(401);
    expect(await socketStatus(wsSession('nope'))).toBe(401);
    expect(await socketStatus(wsSession(t.ownerKey))).toBe(401);
    // The token alone, without hub.v1, is refused; with it, the server answers hub.v1 only.
    expect(await socketStatus([`hub-session.${t.session}`])).toBe(401);
    let chosen = '';
    expect(await socketStatus(wsSession(t.session), {}, (ws) => (chosen = ws.protocol))).toBe(101);
    expect(chosen).toBe('hub.v1');
    // A session token is not accepted on /mcp.
    const mcp = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { ...bearer(t.session), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }) });
    expect(mcp.status).toBe(401);
  });

  it('never sets or accepts a cookie, and clears the old hub_session cookie', async () => {
    t = await startTestApp();
    const r = await post(t.app.auth.newSignInCode());
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('cache-control')).toBe('no-store');
    const { sessionToken } = (await r.json()) as { sessionToken: string };
    // 32 random bytes in base64url: 256 bits.
    expect(sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(sessionToken, 'base64url')).toHaveLength(32);
    // The token as a cookie, under the old or any other name, does nothing.
    for (const cookie of [`hub_session=${sessionToken}`, `session=${sessionToken}`, `sessionToken=${sessionToken}`]) {
      const res = await fetch(`${t.base}/api/agents`, { headers: { cookie } });
      expect(res.status).toBe(401);
      expect(await socketStatus(['hub.v1'], { cookie })).toBe(401);
    }
    // A browser that still has the old cookie is told to delete it, on the API and on pages.
    for (const p of ['/api/health', '/api/agents', '/']) {
      const res = await fetch(`${t.base}${p}`, { headers: { cookie: 'hub_session=old-value', ...bearer(sessionToken) } });
      expect(res.headers.get('set-cookie'), p).toMatch(/^hub_session=; .*Max-Age=0/);
    }
    // No response sets a cookie otherwise.
    for (const [m, p] of [['GET', '/api/agents'], ['GET', '/api/health'], ['DELETE', '/api/session']] as const) {
      const res = await fetch(`${t.base}${p}`, { method: m, headers: bearer(t.session) });
      expect(res.headers.get('set-cookie'), p).toBeNull();
    }
  });

  it('keeps sessions only in memory: an old token fails after a restart, and nothing is stored', async () => {
    const secrets = new MemorySecretStore();
    t = await startTestApp({ secrets });
    const token = t.session;
    const tables = (t.app.store as unknown as { db: { prepare(s: string): { all(): { name: string }[] } } }).db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    expect(tables).not.toContain('sessions');
    const dataDir = t.dataDir;
    await t.app.close();
    const again = await startTestApp({ secrets, dataDir });
    try {
      expect((await again.api('GET', '/api/agents', undefined, bearer(token))).status).toBe(401);
      expect((await again.api('GET', '/api/agents')).status).toBe(200);
    } finally {
      await again.app.close();
      rmSync(dataDir, { recursive: true, force: true });
      t = undefined;
    }
  });

  it('a page on another port cannot use the API, even with a token', async () => {
    t = await startTestApp();
    const other = `http://127.0.0.1:${t.port + 1}`;
    const r = await fetch(`${t.base}/api/agents`, { headers: { ...bearer(t.session), origin: other } });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: { code: 'forbidden_origin' } });
    // No CORS: a browser's preflight gets no permission to send the Authorization header.
    const pre = await fetch(`${t.base}/api/agents`, { method: 'OPTIONS', headers: { origin: other, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    expect(pre.headers.get('access-control-allow-headers')).toBeNull();
    expect(await socketStatus(wsSession(t.session), { origin: other })).toBe(403);
  });

  it('never puts the token in a log, an error or a URL', async () => {
    const lines: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn };
    for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => lines.push(a.map(String).join(' '));
    try {
      t = await startTestApp({ log: (...a: unknown[]) => lines.push(a.map(String).join(' ')) });
      const token = await createSession(t);
      const bodies: string[] = [];
      for (const [m, p, b] of [['GET', '/api/agents'], ['GET', '/api/nope'], ['POST', '/api/rooms', { name: '' }], ['PATCH', '/api/agents/nobody', {}], ['DELETE', '/api/session']] as const) {
        const res = await fetch(`${t.base}${p}`, { method: m, headers: { ...bearer(token), 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
        bodies.push(await res.text(), JSON.stringify([...res.headers]));
      }
      bodies.push(await (await fetch(`${t.base}/api/agents`, { headers: bearer(token) })).text());
      await socketStatus(wsSession(token));
      const all = [...lines, ...bodies].join('\n');
      expect(all).not.toContain(token);
      expect(all).not.toContain(t.session);
    } finally {
      Object.assign(console, orig);
    }
  });

  it('signing out ends the session and closes its sockets at once; other sessions keep theirs', async () => {
    t = await startTestApp();
    const room = (await t.api<{ id: string }>('POST', '/api/rooms', { name: 'R', agentIds: ['mock-a'] })).body;
    const other = await createSession(t);
    const appSock = await openSocket(t);
    const roomSock = await openSocket(t, room.id);
    const otherSock = await openSocket({ ...t, session: other });
    const out = await fetch(t.base + '/api/session', { method: 'DELETE', headers: bearer(t.session) });
    expect(out.status).toBe(204);
    expect(await appSock.closeCode).toBe(CLOSE_SIGNED_OUT);
    expect(await roomSock.closeCode).toBe(CLOSE_SIGNED_OUT);
    expect((await t.api('GET', '/api/agents')).status).toBe(401);
    expect(await socketStatus(wsSession(t.session))).toBe(401);
    // Another browser's session is untouched.
    expect(otherSock.ws.readyState).toBe(WebSocket.OPEN);
    expect((await t.api('GET', '/api/agents', undefined, bearer(other))).status).toBe(200);
    // Signing out without a session is harmless.
    expect((await t.api('DELETE', '/api/session', undefined, { authorization: '' })).status).toBe(204);
    otherSock.close();
  });

  it('accepts each code once, within 5 minutes; codes are stored only as hashes', async () => {
    t = await startTestApp();
    const code = t.app.auth.newSignInCode();
    const ok = await post(code);
    expect(ok.status).toBe(200);
    const { sessionToken } = (await ok.json()) as { sessionToken: string };
    expect((await t.api('GET', '/api/rooms', undefined, bearer(sessionToken))).status).toBe(200);

    const used = await post(code);
    const expired = createSignInCode(t.app.store, Date.now() - CODE_TTL_MS - 1000);
    const bodies = [];
    for (const r of [used, await post(expired), await post('unknown-code-' + 'x'.repeat(30)), await post(42)]) {
      expect(r.status).toBe(401);
      bodies.push(await r.json());
    }
    // No difference between unknown, used and expired codes.
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(bodies[0]).toMatchObject({ error: { code: 'invalid_code' } });
    const raw = JSON.stringify((t.app.store as unknown as { db: { prepare(s: string): { all(): unknown[] } } }).db.prepare('SELECT * FROM sign_in_codes').all());
    expect(raw).not.toContain(code);
    expect(raw).not.toContain(sessionToken);
  });

  it('shows a notice for each sign-in, and notices written by the commands', async () => {
    t = await startTestApp({ noticePollMs: 50 });
    const sock = await openSocket(t);
    expect((await post(t.app.auth.newSignInCode())).status).toBe(200);
    const ev = (await sock.waitFor((e) => e.type === 'notice')) as { notice: Notice };
    expect(ev.notice).toMatchObject({ kind: 'sign_in' });
    // A command writes straight to the database while the hub runs.
    t.app.store.insertNotice({ id: newId('ntc'), kind: 'owner_key_shown', text: 'The owner key was shown.', createdAt: nowIso() });
    await sock.waitFor((e) => e.type === 'notice' && e.notice.kind === 'owner_key_shown');
    const list = (await t.api<Notice[]>('GET', '/api/notices')).body;
    expect(list.map((n) => n.kind).slice(0, 2)).toEqual(['owner_key_shown', 'sign_in']);
    sock.close();
  });
});

describe('owner key', () => {
  it('is made once, kept in the credential store, and survives a restart', async () => {
    const secrets = new MemorySecretStore();
    t = await startTestApp({ secrets });
    const key = t.ownerKey;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secrets.values.get(OWNER_KEY_ACCOUNT)).toBe(key);
    const dataDir = t.dataDir;
    await t.app.close();
    const again = await startTestApp({ secrets, dataDir });
    try {
      expect(again.ownerKey).toBe(key);
    } finally {
      await again.app.close();
    }
    t = undefined;
  });

  it('without a credential store, the hub still starts and /mcp refuses everyone', async () => {
    const secrets = new MemorySecretStore();
    secrets.failing = true;
    const logs: string[] = [];
    const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-hub-nokey-'));
    const app = await createApp({ port: 0, dataDir, secrets, mockAgents: true, realAgents: false, webDist: null, gateway: 'off', log: (l) => logs.push(l) });
    try {
      expect(logs.join('\n')).toMatch(/owner key could not be loaded/);
      for (const authorization of ['', 'Bearer ', 'Bearer undefined', 'Bearer null']) {
        const r = await fetch(`http://127.0.0.1:${app.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: '{}' });
        expect(r.status).toBe(401);
      }
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('is never passed to an agent CLI', () => {
    const env = subscriptionEnv({ PATH: 'x', AGENT_HUB_OWNER_KEY: 'k', agent_hub_other: 'k', GATEWAY_TOKEN: 'g' });
    expect(env).toEqual({ PATH: 'x', NoDefaultCurrentDirectoryInExePath: '1' });
  });
});

describe('owner commands', () => {
  it('refuse without an interactive terminal', () => {
    execFileSync(process.execPath, [path.join(SERVER_DIR, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], { cwd: SERVER_DIR });
    for (const cmd of ['sign-in-link', 'owner-key']) {
      const r = spawnSync(process.execPath, [path.join(SERVER_DIR, 'dist', 'commands', `${cmd}.js`)], {
        input: 'sign-in\nshow\n',
        encoding: 'utf8',
        env: { ...process.env, HUB_DATA_DIR: path.join(SERVER_DIR, 'data-should-not-exist') },
      });
      expect(r.status, cmd).toBe(1);
      expect(r.stderr).toMatch(/interactive terminal/);
      expect(r.stdout).toBe('');
    }
  }, 120_000);
});
