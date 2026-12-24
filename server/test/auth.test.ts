import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createApp } from '../src/app.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { subscriptionEnv } from '../src/adapters/billing.js';
import { CODE_TTL_MS, createSignInCode, OWNER_KEY_ACCOUNT, SESSION_COOKIE } from '../src/auth.js';
import { newId, nowIso } from '../src/db.js';
import { MemorySecretStore } from '../src/secrets.js';
import type { Notice } from '../src/types.js';
import { CLOSE_SIGNED_OUT } from '../src/ws.js';
import { openSocket, startTestApp, type TestApp } from './helpers.js';

/** Signs in a second browser and returns its cookie. */
async function createSession(t: TestApp): Promise<string> {
  const code = t.app.auth.newSignInCode();
  const r = await fetch(t.base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  return r.headers.get('set-cookie')!.split(';')[0]!;
}

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const post = (code: unknown) =>
  fetch(`${t!.base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });

function socketStatus(headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${t!.port}/ws`, { headers });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('error', () => {});
  });
}

describe('owner session', () => {
  it('requires the browser session for /api and /ws, except health and sign-in', async () => {
    t = await startTestApp();
    for (const [method, p] of [['GET', '/api/agents'], ['GET', '/api/rooms'], ['POST', '/api/rooms'], ['GET', '/api/notices'], ['GET', '/api/nope']] as const) {
      const r = await t.api(method, p, method === 'POST' ? { name: 'x', agentIds: ['mock-a'] } : undefined, { cookie: '' });
      expect(r.status, `${method} ${p}`).toBe(401);
      expect(r.body).toMatchObject({ error: { code: 'not_signed_in' } });
    }
    expect((await t.api('GET', '/api/agents', undefined, { cookie: `${SESSION_COOKIE}=forged-session-value-xxxxxxxx` })).status).toBe(401);
    expect((await t.api('GET', '/api/health', undefined, { cookie: '' })).status).toBe(200);
    expect((await t.api('GET', '/api/agents')).status).toBe(200);
    // The owner key is for /mcp only; it does not open /api.
    expect((await t.api('GET', '/api/agents', undefined, { cookie: '', authorization: `Bearer ${t.ownerKey}` })).status).toBe(401);
    expect(await socketStatus({})).toBe(401);
    expect(await socketStatus({ cookie: `${SESSION_COOKIE}=nope` })).toBe(401);
    expect(await socketStatus({ cookie: t.cookie })).toBe(101);
  });

  it('signing out ends the session and closes its sockets at once; other sessions keep theirs', async () => {
    t = await startTestApp();
    const room = (await t.api<{ id: string }>('POST', '/api/rooms', { name: 'R', agentIds: ['mock-a'] })).body;
    const other = await createSession(t);
    const appSock = await openSocket(t);
    const roomSock = await openSocket(t, room.id);
    const otherSock = await openSocket({ ...t, cookie: other });
    const out = await fetch(t.base + '/api/session', { method: 'DELETE', headers: { cookie: t.cookie } });
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toMatch(new RegExp(`^${SESSION_COOKIE}=; .*Max-Age=0`));
    expect(await appSock.closeCode).toBe(CLOSE_SIGNED_OUT);
    expect(await roomSock.closeCode).toBe(CLOSE_SIGNED_OUT);
    expect((await t.api('GET', '/api/agents')).status).toBe(401);
    expect(await socketStatus({ cookie: t.cookie })).toBe(401);
    // Another browser's session is untouched.
    expect(otherSock.ws.readyState).toBe(WebSocket.OPEN);
    expect((await t.api('GET', '/api/agents', undefined, { cookie: other })).status).toBe(200);
    // Signing out without a session is harmless.
    expect((await t.api('DELETE', '/api/session', undefined, { cookie: '' })).status).toBe(204);
    otherSock.close();
  });

  it('accepts each code once, within 5 minutes, and sets an HttpOnly SameSite=Strict cookie', async () => {
    t = await startTestApp();
    const code = t.app.auth.newSignInCode();
    const ok = await post(code);
    expect(ok.status).toBe(204);
    const cookie = ok.headers.get('set-cookie')!;
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{40,};`));
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    const session = cookie.split(';')[0]!;
    expect((await t.api('GET', '/api/rooms', undefined, { cookie: session })).status).toBe(200);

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
    // Codes and sessions are stored only as hashes.
    const raw = JSON.stringify((t.app.store as unknown as { db: { prepare(s: string): { all(): unknown[] } } }).db.prepare('SELECT * FROM sessions').all());
    expect(raw).not.toContain(session.split('=')[1]);
  });

  it('shows a notice for each sign-in, and notices written by the commands', async () => {
    t = await startTestApp({ noticePollMs: 50 });
    const sock = await openSocket(t);
    expect((await post(t.app.auth.newSignInCode())).status).toBe(204);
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
    expect(env).toEqual({ PATH: 'x' });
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
