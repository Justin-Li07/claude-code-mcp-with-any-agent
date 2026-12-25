// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApi } from '../src/api/client';
import { AppController } from '../src/state/appController';
import { EXPIRED_SIGN_IN_CODE } from '../fake-server/seed2';
import { memorySession, WS_PROTOCOL, WS_SESSION_PREFIX } from '../src/api/session';
import { codeOf, rawSocketWith, startHarness, startSignedIn, waitFor, WS, type Harness } from './helpers';

let h: Harness | null = null;
let app: AppController | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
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
    const ws = rawSocketWith(h.server.wsUrl(), [WS_PROTOCOL]);
    expect(await ws.settled).toBe('refused');
    expect(ws.refused).toBe(401);
  });

  it('exchanges a code once for a token that goes in the Authorization header and the subprotocol, with no cookie', async () => {
    h = await startHarness({ requireSignIn: true });
    const session = memorySession();
    const seen: { url: string; auth: string | null; cookie: string | null; credentials?: RequestCredentials }[] = [];
    let setCookie = false;
    const spy = async (url: string, init: RequestInit = {}) => {
      const hd = new Headers(init.headers);
      seen.push({ url, auth: hd.get('authorization'), cookie: hd.get('cookie'), credentials: init.credentials });
      const res = await fetch(url, init);
      if (res.headers.get('set-cookie')) setCookie = true;
      return res;
    };
    let signedOut = 0;
    const api = createApi({ baseUrl: h.server.url, fetch: spy, session, onSignedOut: () => signedOut++ });
    const code = codeOf(h.server.signInLink());
    await api.signIn(code);
    const token = session.get()!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(setCookie).toBe(false);
    expect((await api.agents()).length).toBeGreaterThan(0);
    await api.health();
    // POST /session and health go without the token; everything else carries it. Never a cookie, never in a URL.
    expect(seen.find((x) => x.url.endsWith('/api/session'))!.auth).toBeNull();
    expect(seen.find((x) => x.url.endsWith('/api/health'))!.auth).toBeNull();
    expect(seen.find((x) => x.url.endsWith('/api/agents'))!.auth).toBe(`Bearer ${token}`);
    for (const x of seen) {
      expect(x.cookie).toBeNull();
      expect(x.credentials).toBe('omit');
      expect(x.url).not.toContain(token);
    }
    // Single use: the same code again is refused, and the session still works.
    expect(await errorOf(api.signIn(code))).toMatchObject({ status: 401, code: 'invalid_code' });
    expect(signedOut).toBe(0); // a failed sign-in is the caller's to report, not a sign-out
    expect(session.get()).toBe(token);
    // The socket: both subprotocols offered, the server answers hub.v1 only.
    const ws = rawSocketWith(h.server.wsUrl(), [WS_PROTOCOL, WS_SESSION_PREFIX + token]);
    expect(await ws.settled).toBe('open');
    expect(ws.protocol).toBe(WS_PROTOCOL);
    ws.close();
    // The token alone, without hub.v1, is refused; so is a token in a cookie or in the URL.
    const noProto = rawSocketWith(h.server.wsUrl(), [WS_SESSION_PREFIX + token]);
    expect(await noProto.settled).toBe('refused');
    const cookieOnly = rawSocketWith(h.server.wsUrl(), [WS_PROTOCOL], { Cookie: `hub_session=${token}` });
    expect(await cookieOnly.settled).toBe('refused');
    expect(cookieOnly.refused).toBe(401);
    const res = await fetch(`${h.server.url}/api/agents`, { headers: { Cookie: `hub_session=${token}` } });
    expect(res.status).toBe(401);
  });

  it('gives the same error for an unknown, a used and an expired code', async () => {
    h = await startHarness({ requireSignIn: true, signInCodeMs: 60_000 });
    const api = createApi({ baseUrl: h.server.url });
    const used = codeOf(h.server.signInLink());
    await api.signIn(used);
    const expiring = codeOf(h.server.signInLink());
    // Move the hub's clock past the code's lifetime instead of waiting: a short real lifetime could
    // also run out before the first sign-in above on a busy computer.
    const later = Date.now() + 60_001;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const errors = await Promise.all([
      errorOf(api.signIn('never-issued')),
      errorOf(api.signIn(used)),
      errorOf(api.signIn(EXPIRED_SIGN_IN_CODE)),
      errorOf(api.signIn(expiring)),
    ]);
    for (const e of errors) expect(e).toEqual(errors[0]);
    expect(errors[0]).toMatchObject({ status: 401, code: 'invalid_code' });
  });

  it('never logs a code or a token, and errors never carry the token', async () => {
    h = await startHarness({ requireSignIn: true });
    const session = memorySession();
    const api = createApi({ baseUrl: h.server.url, session });
    const code = codeOf(h.server.signInLink());
    await api.signIn(code);
    await api.signIn('wrong-code').catch(() => {});
    const token = session.get()!;
    h.server.hub.signOutAll();
    const err = await errorOf(api.agents());
    const all = h.logs.join('\n');
    expect(all).not.toContain(code);
    expect(all).not.toContain(token);
    expect(all).not.toContain('wrong-code');
    expect(JSON.stringify(err)).not.toContain(token);
  });

  it('a 401 removes the token; a late 401 from an older token leaves a newer one alone', async () => {
    const s = await startSignedIn();
    h = s;
    const old = s.session.get()!;
    // Hold a request with the old token, sign in again (new token), then let the old request fail.
    s.server.hub.signOut(old);
    const late = errorOf(s.api.agents());
    await s.api.signIn(codeOf(s.server.signInLink()));
    const fresh = s.session.get()!;
    expect(fresh).not.toBe(old);
    await late;
    expect(s.session.get()).toBe(fresh);
    // With the current token ended, a 401 removes it and reports the sign-out.
    const before = s.signedOutCalls();
    s.server.hub.signOut(fresh);
    expect(await errorOf(s.api.agents())).toMatchObject({ status: 401 });
    expect(s.session.get()).toBeNull();
    expect(s.signedOutCalls()).toBe(before + 1);
  });

  it('sign-out ends the session on the hub and removes the token', async () => {
    const s = await startSignedIn();
    h = s;
    const token = s.session.get()!;
    await s.api.signOut();
    expect(s.session.get()).toBeNull();
    const res = await fetch(`${s.server.url}/api/agents`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  it('sends a sign_in notice to the app-wide socket only', async () => {
    const s = await startSignedIn();
    h = s;
    const p = [WS_PROTOCOL, WS_SESSION_PREFIX + s.session.get()!];
    const appWs = rawSocketWith(s.server.wsUrl(), p);
    const roomWs = rawSocketWith(s.server.wsUrl('scratchpad'), p);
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
    const session = memorySession();
    const api = createApi({ baseUrl: h.server.url, session, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, h.server.wsUrl(), WS, [20]);
    app.start({ signInCode: codeOf(h.server.signInLink()) });
    expect(app.store.get().auth).toBe('signingIn');
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    const s = app.store.get();
    expect(s.auth).toBe('signedIn');
    expect(s.signInFailed).toBeNull();
    expect(s.loaded).toBe(true);
    expect(s.approvals.length).toBeGreaterThan(0);
    expect(s.notices.length).toBeGreaterThan(0);
    // Neither the code nor the token is in the state.
    const json = JSON.stringify(s);
    expect(json).not.toMatch(/signin=/);
    expect(json).not.toContain(session.get()!);
  });

  it('shows signed out for an expired link and opens no socket', async () => {
    h = await startHarness({ requireSignIn: true });
    const api = createApi({ baseUrl: h.server.url, session: memorySession(), onSignedOut: () => app?.signedOut() });
    app = new AppController(api, h.server.wsUrl(), WS, [20]);
    app.start({ signInCode: EXPIRED_SIGN_IN_CODE });
    await waitFor(() => app!.store.get().auth === 'signedOut', 2000, 'signed out');
    expect(app.store.get().signInFailed).toBe('invalid_code');
    await new Promise((r) => setTimeout(r, 100));
    expect(h.server.socketCount()).toBe(0);
  });

  it('shows signed out without a token, and recheck signs in once a session exists', async () => {
    h = await startHarness({ requireSignIn: true });
    const session = memorySession();
    const api = createApi({ baseUrl: h.server.url, session, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, h.server.wsUrl(), WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().auth === 'signedOut', 2000, 'signed out');
    expect(app.store.get().signInFailed).toBeNull();
    // The owner opens a new link (here, in the same browser).
    await api.signIn(codeOf(h.server.signInLink()));
    await app.recheck();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    expect(app.store.get().auth).toBe('signedIn');
  });

  it('after the hub restarts (all sessions gone), an open tab shows signed out and drops the token', async () => {
    const s = await startSignedIn();
    h = s;
    const api = createApi({ baseUrl: s.server.url, session: s.session, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, s.server.wsUrl(), WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    // A restart forgets every session; the sockets drop and come back to a hub that refuses the token.
    s.server.hub.signOutAll();
    await waitFor(() => app!.store.get().auth === 'signedOut', 3000, 'signed out');
    expect(s.session.get()).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    expect(s.server.socketCount()).toBe(0);
  });

  it('follows another tab: a sign-out there signs this tab out, a sign-in there signs it back in', async () => {
    const s = await startSignedIn();
    h = s;
    const api = createApi({ baseUrl: s.server.url, session: s.session, onSignedOut: () => app?.signedOut() });
    app = new AppController(api, s.server.wsUrl(), WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    s.session.emitOtherTab(null);
    expect(app.store.get().auth).toBe('signedOut');
    // The other tab signs in again: a new token appears in shared storage.
    const other = memorySession();
    await createApi({ baseUrl: s.server.url, session: other }).signIn(codeOf(s.server.signInLink()));
    s.session.emitOtherTab(other.get());
    await waitFor(() => app!.store.get().auth === 'signedIn', 3000, 'signed in again');
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live again');
    expect(app.store.get().loaded).toBe(true);
  });
});
