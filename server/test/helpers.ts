import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createApp, type App, type AppOptions } from '../src/app.js';
import { MemorySecretStore } from '../src/secrets.js';
import type { HubEvent, Message, Room } from '../src/types.js';

export interface TestApp {
  app: App;
  base: string;
  port: number;
  dataDir: string;
  secrets: MemorySecretStore;
  /** The owner's session token (sent as a bearer token) and owner key, for raw requests. */
  session: string;
  ownerKey: string;
  api<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T }>;
  close(): Promise<void>;
}

/** Starts the hub on a free port with mock agents, real agents off and an in-memory key store. */
export async function startTestApp(opts: Partial<AppOptions> = {}): Promise<TestApp> {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(tmpdir(), 'agent-hub-test-'));
  const secrets = (opts.secrets as MemorySecretStore | undefined) ?? new MemorySecretStore();
  const app = await createApp({
    port: 0,
    mockAgents: true,
    mockChunkMs: 5,
    mockSlowMs: 30_000,
    realAgents: false,
    gateway: 'The Grok Bot gateway is off for this test',
    log: () => {},
    webDist: null,
    ...opts,
    dataDir,
    secrets,
  });
  const base = `http://127.0.0.1:${app.port}`;
  // Sign in as the owner's browser would.
  const code = app.auth.newSignInCode();
  const signIn = await fetch(base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  if (signIn.status !== 200) throw new Error(`sign-in failed: ${signIn.status}`);
  const { sessionToken: session } = (await signIn.json()) as { sessionToken: string };
  const ownerKey = (await secrets.get('__owner_key__'))!;
  return {
    app,
    base,
    port: app.port,
    dataDir,
    secrets,
    session,
    ownerKey,
    async api(method, p, body, headers) {
      const res = await fetch(base + p, {
        method,
        headers: { authorization: `Bearer ${session}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as never };
    },
    async close() {
      await app.close();
      if (!opts.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface EventSocket {
  ws: WebSocket;
  events: HubEvent[];
  closeCode: Promise<number>;
  waitFor<T extends HubEvent>(pred: (e: HubEvent) => e is T, timeoutMs?: number): Promise<T>;
  waitFor(pred: (e: HubEvent) => boolean, timeoutMs?: number): Promise<HubEvent>;
  close(): void;
}

/** Opens /ws (or /ws?roomId=) and records every event. */
export async function openSocket(t: TestApp, roomId?: string): Promise<EventSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${t.port}/ws${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ''}`, ['hub.v1', `hub-session.${t.session}`]);
  const events: HubEvent[] = [];
  const listeners = new Set<() => void>();
  ws.on('message', (d) => {
    events.push(JSON.parse(String(d)) as HubEvent);
    for (const l of listeners) l();
  });
  const closeCode = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return {
    ws,
    events,
    closeCode,
    waitFor(pred: (e: HubEvent) => boolean, timeoutMs = 10_000): Promise<HubEvent> {
      return new Promise((resolve, reject) => {
        let seen = 0;
        const check = () => {
          for (; seen < events.length; seen++) {
            if (pred(events[seen]!)) {
              cleanup();
              resolve(events[seen]!);
              return;
            }
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('Timed out waiting for an event'));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          listeners.delete(check);
        };
        listeners.add(check);
        check();
      }) as never;
    },
    close() {
      ws.close();
    },
  };
}

export async function createRoom(t: TestApp, body: Partial<Room> & Record<string, unknown> = {}): Promise<Room> {
  const r = await t.api<Room>('POST', '/api/rooms', { name: 'Test room', agentIds: ['mock-a', 'mock-b'], ...body });
  if (r.status !== 201) throw new Error(`createRoom failed: ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function messages(t: TestApp, roomId: string): Promise<Message[]> {
  return (await t.api<Message[]>('GET', `/api/rooms/${roomId}/messages?limit=200`)).body;
}

/** Polls until fn returns a truthy value. */
export async function until<T>(fn: () => T | Promise<T>, timeoutMs = 10_000, everyMs = 20): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('Timed out');
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Waits until no turn is running or queued in the room. */
export async function idle(t: TestApp, roomId: string, timeoutMs = 10_000): Promise<void> {
  await until(() => !t.app.hub.isActive(roomId), timeoutMs);
}
