// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, createApi } from '../src/api/client';
import { AppController } from '../src/state/appController';
import { EXPIRED_SIGN_IN_CODE } from '../fake-server/seed2';
import { codeOf, cookieJar, rawSocketWith, startHarness, startSignedIn, waitFor, type Harness } from './helpers';

let h: Harness | null = null;
let app: AppController | null = null;
afterEach(async () => {
  app?.dispose();
  app = null;
  await h?.close();
  h = null;
});

async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, code: e.code, message: e.message };
    throw e;
  }
  return null;
}

describe('sign-in (owner session)', () => {
  it('refuses /api and /ws without a session, but not /api/health', async () => {
    h = await startHarness({ requireSignIn: true });
    let signedOut = 0;
    const api = createApi({ baseUrl: h.server.url, onSignedOut: () => signedOut++ });
    expect((await api.health()).ok).toBe(true);
    expect(await errorOf(api.agents())).toMatchObject({ status: 401, code: 'not_signed_in' });
    expect(await errorOf(api.approvals())).toMatchObject({ status: 401, code: 'not_signed_in' });
    expect(signedOut).toBe(2);
    const ws = rawSocketWith(h.server.wsUrl(), {});
    expect(await ws.settled).toBe('refused');
    expect(ws.refused).toBe(401);
  });

  it('exchanges a code once for an HttpOnly, SameSite=Strict cookie, then works', async () => {
    h = await startHarness({ requireSignIn: true });
    const jar = cookieJar();
    let signedOut = 0;
    const api = createApi({ baseUrl: h.server.url, fetch: jar.fetch, onSignedOut: () => signedOut++ });
    const code = codeOf(h.server.signInLink());
    await api.signIn(code);
    expect(jar.setCookies).toHaveLength(1);
    expect(jar.setCookies[0]).toMatch(/HttpOnly/);
    expect(jar.setCookies[0]).toMatch(/SameSite=Strict/);
    expect((await api.agents()).length).toBeGreaterThan(0);
    // Single use: the same code again is refused, and the session still works.
    expect(await errorOf(api.signIn(code))).toMatchObject({ status: 401, code: 'invalid_code' });
    expect(signedOut).toBe(0); // a failed sign-in is the caller's to report, not a sign-out
    const ws = rawSocketWith(h.server.wsUrl(), { Cookie: jar.header() });
    expect(await ws.settled).toBe('open');
    ws.close();
  });

  it('gives the same error for an unknown, a used and an expired code', async () => {
    h = await startHarness({ requireSignIn: true, signInCodeMs: 30 });
    const api = createApi({ baseUrl: h.server.url });
    const used = codeOf(h.server.signInLink());
    await api.signIn(used);
    const expiring = codeOf(h.server.signInLink());
    await new Promise((r) => setTimeout(r, 60));
    const errors = await Promise.all([
      errorOf(api.signIn('never-issued')),
      errorOf(api.signIn(used)),
      errorOf(api.signIn(EXPIRED_SIGN_IN_CODE)),
      errorOf(api.signIn(expiring)),
    ]);
    for (const e of errors) expect(e).toEqual(errors[0]);
    expect(errors[0]).toMatchObject({ status: 401, code: 'invalid_code' });
  });

  it('never logs a code or a session id', async () => {
    h = await startHarness({ requireSignIn: true });
    const jar = cookieJar();
    const api = createApi({ baseUrl: h.server.url, fetch: jar.fetch });
    const code = codeOf(h.server.signInLink());
    await api.signIn(code);
    await api.signIn('wrong-code').catch(() => {});
    const session = [...jar.cookies.values()][0];
    const all = h.logs.join('\n');
    expect(all).not.toContain(code);
    expect(all).not.toContain(session);
    expect(all).not.toContain('wrong-code');
  });

  it('sends a sign_in notice to the app-wide socket only', async () => {
    const s = await startSignedIn();
    h = s;
    const appWs = rawSocketWith(s.server.wsUrl(), { Cookie: s.jar.header() });
    const roomWs = rawSocketWith(s.server.wsUrl('scratchpad'), { Cookie: s.jar.header() });
    await Promise.all([appWs.settled, roomWs.settled]);
    await createApi({ baseUrl: s.server.url }).signIn(codeOf(s.server.signInLink()));
    const n = await waitFor(() => appWs.events.find((e) => e.type === 'notice' && e.notice.kind === 'sign_in'), 2000, 'notice');
    expect(n).toBeTruthy();
    expect(roomWs.events.some((e) => e.type === 'notice')).toBe(false);
    expect((await s.api.notices())[0].kind).toBe('sign_in');
    appWs.close();
    roomWs.close();
  });
});

describe('AppController sign-in state', () => {
  it('signs in with the code from the link, then loads and goes live', async () => {
    h = await startHarness({ requireSignIn: true });
    const jar = cookieJar();
    const api = createApi({ baseUrl: h.server.url, fetch: jar.fetch, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, h.server.wsUrl(), jar.WS, [20]);
    app.start({ signInCode: codeOf(h.server.signInLink()) });
    expect(app.store.get().auth).toBe('signingIn');
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    const s = app.store.get();
    expect(s.auth).toBe('signedIn');
    expect(s.signInFailed).toBeNull();
    expect(s.loaded).toBe(true);
    expect(s.approvals.length).toBeGreaterThan(0);
    expect(s.notices.length).toBeGreaterThan(0);
    // The code is nowhere in the state.
    expect(JSON.stringify(s)).not.toMatch(/signin=/);
  });

  it('shows signed out for an expired link and opens no socket', async () => {
    h = await startHarness({ requireSignIn: true });
    const jar = cookieJar();
    const api = createApi({ baseUrl: h.server.url, fetch: jar.fetch, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, h.server.wsUrl(), jar.WS, [20]);
    app.start({ signInCode: EXPIRED_SIGN_IN_CODE });
    await waitFor(() => app!.store.get().auth === 'signedOut', 2000, 'signed out');
    expect(app.store.get().signInFailed).toBe('invalid_code');
    await new Promise((r) => setTimeout(r, 100));
    expect(h.server.socketCount()).toBe(0);
  });

  it('shows signed out without a link, and recheck signs in once a session exists', async () => {
    h = await startHarness({ requireSignIn: true });
    const jar = cookieJar();
    const api = createApi({ baseUrl: h.server.url, fetch: jar.fetch, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, h.server.wsUrl(), jar.WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().auth === 'signedOut', 2000, 'signed out');
    expect(app.store.get().signInFailed).toBeNull();
    // The owner opens a new link (here, in the same browser).
    await api.signIn(codeOf(h.server.signInLink()));
    await app.recheck();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    expect(app.store.get().auth).toBe('signedIn');
  });

  it('goes signed out when the session ends mid-use', async () => {
    const s = await startSignedIn();
    h = s;
    const api = createApi({ baseUrl: s.server.url, fetch: s.jar.fetch, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, s.server.wsUrl(), s.jar.WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    s.server.hub.signOutAll();
    s.server.dropSockets();
    await waitFor(() => app!.store.get().auth === 'signedOut', 3000, 'signed out');
    await new Promise((r) => setTimeout(r, 100));
    expect(s.server.socketCount()).toBe(0);
  });
});
