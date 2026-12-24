import WebSocket from 'ws';
import { createApi, type Api } from '../src/api/client';
import type { HubEvent } from '../src/api/types';
import type { WebSocketCtor } from '../src/state/liveSocket';
import { startFakeServer, type FakeServer, type FakeServerOptions } from '../fake-server/server';

/** The `ws` client has the browser WebSocket's onopen/onmessage/onclose shape. */
export const WS = WebSocket as unknown as WebSocketCtor;

export interface Harness {
  server: FakeServer;
  api: Api;
  logs: string[];
  close: () => Promise<void>;
}

/** Start a fake hub on a free port with short timings. */
export async function startHarness(opts: FakeServerOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const server = await startFakeServer({
    port: 0,
    chunkMs: 10,
    chunks: 4,
    slowMs: 800,
    grokbotDelayMs: 150,
    log: (l) => logs.push(l),
    ...opts,
  });
  const api = createApi({ baseUrl: server.url });
  return { server, api, logs, close: () => server.close() };
}

export async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 4000, label = 'condition'): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A raw socket that records every event and how it closed. */
export function rawSocket(url: string) {
  const events: HubEvent[] = [];
  const raw: string[] = [];
  let closeCode: number | null = null;
  const ws = new WebSocket(url);
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (d) => {
    raw.push(d.toString());
    events.push(JSON.parse(d.toString()) as HubEvent);
  });
  ws.on('close', (code) => {
    closeCode = code;
  });
  return {
    events,
    raw,
    opened,
    get closeCode() {
      return closeCode;
    },
    close: () => ws.close(),
  };
}

/**
 * A fetch that keeps cookies like a browser tab on one origin, for the phase 2 session cookie.
 * Tests can read the raw Set-Cookie header to check its flags.
 */
export function cookieJar() {
  const cookies = new Map<string, string>();
  const setCookies: string[] = [];
  const header = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const doFetch = async (input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.size) headers.set('Cookie', header());
    const res = await fetch(input, { ...init, headers });
    for (const c of res.headers.getSetCookie()) {
      setCookies.push(c);
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
    return res;
  };
  /** A WebSocket class that sends this jar's cookies, as a browser would. */
  const WSWithCookies = class extends WebSocket {
    constructor(url: string) {
      super(url, { headers: cookies.size ? { Cookie: header() } : {} });
    }
  } as unknown as WebSocketCtor;
  return { fetch: doFetch, cookies, setCookies, header, WS: WSWithCookies };
}

/** Start a fake hub that requires sign-in, with a signed-in API and cookie-aware sockets. */
export async function startSignedIn(opts: FakeServerOptions = {}) {
  const h = await startHarness({ requireSignIn: true, ...opts });
  const jar = cookieJar();
  let signedOut = 0;
  const api = createApi({ baseUrl: h.server.url, fetch: jar.fetch, onSignedOut: () => signedOut++ });
  await api.signIn(codeOf(h.server.signInLink()));
  return { ...h, api, jar, signedOutCalls: () => signedOut };
}

export function codeOf(link: string): string {
  return new URL(link).hash.replace(/^#signin=/, '');
}

/** A raw socket with extra headers (e.g. a cookie), recording events and how it closed or failed. */
export function rawSocketWith(url: string, headers: Record<string, string>) {
  const events: HubEvent[] = [];
  let closeCode: number | null = null;
  let refused: number | null = null;
  const ws = new WebSocket(url, { headers });
  const settled = new Promise<'open' | 'refused'>((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('unexpected-response', (_req, res) => {
      refused = res.statusCode ?? 0;
      resolve('refused');
    });
    ws.once('error', () => resolve('refused'));
  });
  ws.on('message', (d) => events.push(JSON.parse(d.toString()) as HubEvent));
  ws.on('close', (code) => (closeCode = code));
  return {
    events,
    settled,
    get refused() {
      return refused;
    },
    get closeCode() {
      return closeCode;
    },
    close: () => ws.close(),
  };
}
