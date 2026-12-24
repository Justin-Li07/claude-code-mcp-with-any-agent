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
