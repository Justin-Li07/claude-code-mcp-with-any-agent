// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, createApi } from '../src/api/client';
import { memorySession } from '../src/api/session';
import { GROKBOT_CONNECTION_ERRORS, type GrokBotConnection } from '../src/api/types';
import { AppController } from '../src/state/appController';
import { GrokConnectionController, copyAuthorization } from '../src/features/grokbot/connectionController';
import { grokConnectionDeps } from '../src/features/grokbot/ConnectedGrokBot';
import { rawSocket, startHarness, startSignedIn, waitFor, WS, type Harness } from './helpers';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function control(body: object): Promise<GrokBotConnection> {
  const res = await fetch(`${h.server.url}/__fake/grokbot-connection`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as GrokBotConnection;
}

async function errorOf(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected an error');
}

/** The password, read through the only route that returns it, for the leak checks. */
async function password(): Promise<string> {
  return (await h.api.grokbotAuthorization()).value.slice('Bearer '.length);
}

describe('Grok Bot connection (fake hub, contract v1.19)', () => {
  it('turns on with progress events, then waits for Grok; Grok Bots become ready', async () => {
    h = await startHarness({ grokbotConnection: 'off', grokbotConnectMs: 150 });
    const s = rawSocket(h.server.wsUrl());
    await s.opened;
    const off = await h.api.grokbotConnection();
    expect(off).toMatchObject({ state: 'off', serverUrl: null, headerName: 'Authorization', hasPassword: false, setBy: 'app' });
    expect((await h.api.agents()).find((a) => a.id === 'grok-bot')).toMatchObject({
      status: 'unavailable',
      statusReason: expect.not.stringMatching(/[A-Z]+_[A-Z_]+/),
    });

    const on = await h.api.grokbotConnectionOn({ autoStart: true });
    expect(on).toMatchObject({ state: 'waiting', hasPassword: true, autoStart: true, tunnel: 'hub', error: null });
    expect(on.serverUrl).toMatch(/^https:\/\/[^/]+\.invalid\/mcp$/);
    const states = s.events.filter((e) => e.type === 'grokbot.connection').map((e) => (e.type === 'grokbot.connection' ? e.connection.state : ''));
    expect(states).toEqual(['starting', 'waiting']);
    expect((await h.api.agents()).find((a) => a.id === 'grok-bot')?.status).toBe('ready');

    // Connected only after a Grok Bot really used it.
    const connected = await control({ connect: true });
    expect(connected.state).toBe('connected');
    expect(connected.lastConnectedAt).not.toBeNull();

    // The password never appears in events, logs, or GrokBotConnection.
    const pw = await password();
    expect(pw.length).toBeGreaterThanOrEqual(40);
    expect(s.raw.join('\n')).not.toContain(pw);
    expect(h.logs.join('\n')).not.toContain(pw);
    expect(JSON.stringify(await h.api.grokbotConnection())).not.toContain(pw);
    s.close();
  });

  it('a second on while starting waits for the same attempt; on while waiting returns the state', async () => {
    h = await startHarness({ grokbotConnection: 'off', grokbotConnectMs: 200 });
    const [a, b] = await Promise.all([h.api.grokbotConnectionOn(), h.api.grokbotConnectionOn()]);
    expect(a.serverUrl).toBe(b.serverUrl);
    const c = await h.api.grokbotConnectionOn();
    expect(c.serverUrl).toBe(a.serverUrl);
  });

  it.each(GROKBOT_CONNECTION_ERRORS.filter((c) => c !== 'environment_invalid' && c !== 'tunnel_lost'))(
    'reaches failed with %s (200, not an HTTP error), and can try again',
    async (code) => {
      h = await startHarness({ grokbotConnection: 'off', grokbotConnectMs: 10 });
      await control({ nextError: code });
      const failed = await h.api.grokbotConnectionOn();
      expect(failed).toMatchObject({ state: 'failed', error: { code }, serverUrl: null });
      expect(typeof failed.error?.message).toBe('string');
      const again = await h.api.grokbotConnectionOn();
      expect(again.state).toBe('waiting');
    },
  );

  it('tunnel_lost while on, and a restart at a new address sets serverUrlChanged until Grok uses it', async () => {
    h = await startHarness({ grokbotConnection: 'connected', grokbotConnectMs: 10 });
    const first = await h.api.grokbotConnection();
    const lost = await control({ lose: true });
    expect(lost).toMatchObject({ state: 'failed', error: { code: 'tunnel_lost' } });
    await h.api.grokbotConnectionOn();
    const changed = await h.api.grokbotConnection();
    expect(changed).toMatchObject({ state: 'waiting', serverUrlChanged: true, previousServerUrl: first.serverUrl });
    expect(changed.serverUrl).not.toBe(first.serverUrl);
    await control({ connect: true });
    expect(await h.api.grokbotConnection()).toMatchObject({ state: 'connected', serverUrlChanged: false, previousServerUrl: null });

    // A restart with auto-start on comes back by itself at a new address.
    await control({ restart: true });
    const restarted = await (async () => {
      for (let i = 0; i < 100; i++) {
        const c = await h.api.grokbotConnection();
        if (c.state === 'waiting') return c;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('did not restart');
    })();
    expect(restarted.serverUrlChanged).toBe(true);
  });

  it('off keeps the password, turns auto-start off, and leaves a notice for an owner tunnel', async () => {
    h = await startHarness({ grokbotConnection: 'off', grokbotConnectMs: 10 });
    await control({ ownerTunnel: true });
    expect((await h.api.grokbotConnectionOn()).tunnel).toBe('owner');
    const pw = await password();
    const off = await h.api.grokbotConnectionOff();
    expect(off).toMatchObject({ state: 'off', autoStart: false, hasPassword: true, tunnel: null });
    expect(off.notice).toMatch(/ngrok window is still open/);
    expect(await password()).toBe(pw);
    expect((await h.api.agents()).find((a) => a.id === 'grok-bot')?.status).toBe('unavailable');
  });

  it('new-password replaces it and goes back to waiting; PATCH changes auto-start', async () => {
    h = await startHarness({ grokbotConnection: 'connected' });
    const pw = await password();
    const next = await h.api.grokbotNewPassword();
    expect(next.state).toBe('waiting');
    expect(await password()).not.toBe(pw);
    expect((await h.api.grokbotSetAutoStart(false)).autoStart).toBe(false);
    expect((await errorOf(h.api.grokbotSetAutoStart('yes' as unknown as boolean))).status).toBe(400);
  });

  it('no password yet: the authorization route gives 404 no_password', async () => {
    h = await startHarness({ grokbotConnection: 'off' });
    const e = await errorOf(h.api.grokbotAuthorization());
    expect([e.status, e.code]).toEqual([404, 'no_password']);
  });

  it('set by environment: 409 set_by_environment for every change; authorization still works', async () => {
    h = await startHarness({ grokbotConnection: 'environment' });
    const c = await h.api.grokbotConnection();
    expect(c).toMatchObject({ setBy: 'environment', state: 'waiting', tunnel: null, autoStart: false });
    for (const p of [h.api.grokbotConnectionOn(), h.api.grokbotConnectionOff(), h.api.grokbotNewPassword(), h.api.grokbotSetAutoStart(true)]) {
      const e = await errorOf(p);
      expect([e.status, e.code]).toEqual([409, 'set_by_environment']);
    }
    expect((await h.api.grokbotAuthorization()).value).toMatch(/^Bearer /);
  });

  it('invalid environment settings give failed with environment_invalid', async () => {
    h = await startHarness({ grokbotConnection: 'environment_invalid' });
    expect(await h.api.grokbotConnection()).toMatchObject({ setBy: 'environment', state: 'failed', error: { code: 'environment_invalid' } });
  });

  it('needs the owner’s browser session', async () => {
    const s = await startSignedIn({ grokbotConnection: 'connected' });
    h = s;
    const anon = createApi({ baseUrl: h.server.url, session: memorySession() });
    for (const p of [anon.grokbotConnection(), anon.grokbotAuthorization(), anon.grokbotConnectionOn()]) {
      expect((await errorOf(p)).code).toBe('not_signed_in');
    }
    expect((await s.api.grokbotConnection()).state).toBe('connected');
  });

  it('the controller follows live events through the app-wide socket, and copy keeps nothing', async () => {
    h = await startHarness({ grokbotConnection: 'off', grokbotConnectMs: 100 });
    const app = new AppController(h.api, h.server.wsUrl(), WS, [20, 40], 0);
    app.start();
    const ctl = new GrokConnectionController(grokConnectionDeps(h.api, app));
    ctl.start();
    try {
      await waitFor(() => ctl.store.get().conn?.state === 'off', 4000, 'off');
      await waitFor(() => app.store.get().conn === 'live', 4000, 'live');
      // Turned on from elsewhere (as Connect Grok Bot.cmd does): the part sees it live.
      void createApi({ baseUrl: h.server.url, session: memorySession('unchecked-session-token-0000') }).grokbotConnectionOn();
      await waitFor(() => ctl.store.get().conn?.state === 'starting', 4000, 'starting');
      await waitFor(() => ctl.store.get().conn?.state === 'waiting', 4000, 'waiting');
      await control({ connect: true });
      await waitFor(() => ctl.store.get().conn?.state === 'connected', 4000, 'connected');

      let clip = '';
      const r = await copyAuthorization(ctl.authorizationSource, { writeText: async (t) => void (clip = t) });
      expect(r).toBe('copied');
      const pw = await password();
      expect(clip).toBe(`Bearer ${pw}`);
      expect(JSON.stringify(ctl.store.get())).not.toContain(pw);
      expect(JSON.stringify(app.store.get())).not.toContain(pw);
    } finally {
      ctl.stop();
      app.dispose();
    }
  });
});
