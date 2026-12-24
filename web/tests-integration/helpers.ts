import WebSocket from 'ws';
import { createApi, type Api } from '../src/api/client';
import type { HubEvent } from '../src/api/types';
import type { WebSocketCtor } from '../src/state/liveSocket';
import { memorySession, wsProtocols } from '../src/api/session';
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
  // Without requireSignIn the fake ignores the token, but the app still needs one to start.
  const api = createApi({ baseUrl: server.url, session: memorySession('unchecked-session-token-0000') });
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
export function rawSocket(url: string, token: string | null = null) {
  const events: HubEvent[] = [];
  const raw: string[] = [];
  let closeCode: number | null = null;
  const ws = new WebSocket(url, wsProtocols(token));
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

/** Start a fake hub that requires sign-in, with a signed-in API. Its session holds the token. */
export async function startSignedIn(opts: FakeServerOptions = {}) {
  const h = await startHarness({ requireSignIn: true, ...opts });
  const session = memorySession();
  let signedOut = 0;
  const api = createApi({ baseUrl: h.server.url, session, onSignedOut: () => signedOut++ });
  await api.signIn(codeOf(h.server.signInLink()));
  return { ...h, api, session, signedOutCalls: () => signedOut };
}

export function codeOf(link: string): string {
  return new URL(link).hash.replace(/^#signin=/, '');
}

/** A raw socket offering exactly these subprotocols, recording events and how it closed or failed. */
export function rawSocketWith(url: string, protocols: string[], headers: Record<string, string> = {}) {
  const events: HubEvent[] = [];
  let closeCode: number | null = null;
  let refused: number | null = null;
  let protocol = '';
  const ws = new WebSocket(url, protocols, { headers });
  ws.once('open', () => (protocol = ws.protocol));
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
    /** The subprotocol the server chose. */
    get protocol() {
      return protocol;
    },
    get closeCode() {
      return closeCode;
    },
    close: () => ws.close(),
  };
}
