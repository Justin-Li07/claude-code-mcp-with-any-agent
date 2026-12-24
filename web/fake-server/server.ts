// HTTP and WebSocket front for the fake hub: REST under /api, live events at /ws,
// the contract's Host/Origin/proxy checks, and /__fake controls for testing failures.

import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HubEvent } from '../src/api/types';
import { FakeHub, HubError, type EventScope, type HubOptions } from './hub';

export const CLOSE_ROOM_GONE = 4404;
const MAX_BODY = 1024 * 1024;

export interface FailRule {
  /** HTTP method to match, e.g. "POST". Any if omitted. */
  method?: string;
  /** Matches when the request path (without query) starts with this, e.g. "/api/rooms". */
  path: string;
  status?: number;
  code?: string;
  message?: string;
  /** How many matching requests fail. Default 1. */
  times?: number;
}

export interface FakeServerOptions extends HubOptions {
  /** Default 4317. Use 0 for a free port. */
  port?: number;
  /** Always a loopback address. Default 127.0.0.1. */
  host?: string;
  /** Serve /__fake test controls. Default true. */
  controls?: boolean;
  /** Serve this folder (e.g. web/dist) at `/`, as the real hub serves the built app. */
  staticDir?: string;
}

export interface FakeServer {
  hub: FakeHub;
  port: number;
  /** e.g. http://127.0.0.1:4317 */
  url: string;
  /** e.g. ws://127.0.0.1:4317/ws */
  wsUrl: (roomId?: string) => string;
  /** Cut sockets abruptly (close code 1006 at the client). All, or one room's, or only app-wide ones (null). */
  dropSockets: (roomId?: string | null) => number;
  /** Make the next matching REST requests fail. */
  failNext: (rule: FailRule) => void;
  /** Open sockets now, optionally for one room (null: app-wide sockets). */
  socketCount: (roomId?: string | null) => number;
  /** WebSocket upgrades accepted so far, per room id ("" for app-wide). */
  upgrades: Map<string, number>;
  close: () => Promise<void>;
}

interface Client {
  roomId: string | null;
}

const PROXY_HEADERS = ['forwarded', 'x-real-ip', 'cf-connecting-ip'];

export async function startFakeServer(options: FakeServerOptions = {}): Promise<FakeServer> {
  const host = options.host ?? '127.0.0.1';
  const log = options.log ?? ((line: string) => console.log(line));
  const hub = new FakeHub({ ...options, log });
  const controls = options.controls ?? true;
  const clients = new Map<WebSocket, Client>();
  const upgrades = new Map<string, number>();
  let failRules: (FailRule & { left: number })[] = [];
  let port = 0;

  function headerCheck(req: IncomingMessage): HubError | null {
    for (const h of Object.keys(req.headers)) {
      if (PROXY_HEADERS.includes(h) || h.startsWith('x-forwarded-'))
        return new HubError(403, 'forbidden_proxy', 'Requests through a proxy or tunnel are refused');
    }
    const hostHeader = req.headers.host ?? '';
    if (hostHeader !== `127.0.0.1:${port}` && hostHeader !== `localhost:${port}`)
      return new HubError(403, 'forbidden_host', 'Unexpected Host header');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const ok = [
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        'http://localhost:5173',
        'http://127.0.0.1:5173',
      ];
      if (!ok.includes(origin)) return new HubError(403, 'forbidden_origin', 'Unexpected Origin header');
    }
    return null;
  }

  function send(res: ServerResponse, status: number, body?: unknown) {
    if (status === 204 || body === undefined) {
      res.writeHead(status);
      res.end();
      return;
    }
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  }
  function sendError(res: ServerResponse, err: HubError) {
    send(res, err.status, { error: { code: err.code, message: err.message } });
  }

  function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HubError(413, 'too_large', 'Request body is too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return resolve({});
        try {
          const v = JSON.parse(text);
          if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
          resolve(v as Record<string, unknown>);
        } catch {
          reject(new HubError(400, 'invalid_json', 'The body must be a JSON object'));
        }
      });
      req.on('error', reject);
    });
  }

  type Handler = (m: RegExpExecArray, body: Record<string, unknown>, q: URLSearchParams) => [number, unknown?];
  const routes: [string, RegExp, Handler][] = [
    ['GET', /^\/api\/health$/, () => [200, { ok: true, version: 'fake-1.6.0' }]],
    ['GET', /^\/api\/agents$/, () => [200, hub.listAgents()]],
    ['POST', /^\/api\/agents$/, (_m, b) => [200, hub.createAgent(b)]],
    ['PATCH', /^\/api\/agents\/([^/]+)$/, (m, b) => [200, hub.updateAgent(dec(m[1]), b)]],
    ['DELETE', /^\/api\/agents\/([^/]+)$/, (m) => (hub.deleteAgent(dec(m[1])), [204])],
    ['GET', /^\/api\/rooms$/, () => [200, hub.listRooms()]],
    ['POST', /^\/api\/rooms$/, (_m, b) => [200, hub.createRoom(b)]],
    ['PATCH', /^\/api\/rooms\/([^/]+)$/, (m, b) => [200, hub.updateRoom(dec(m[1]), b)]],
    ['DELETE', /^\/api\/rooms\/([^/]+)$/, (m) => (hub.deleteRoom(dec(m[1])), [204])],
    [
      'GET',
      /^\/api\/rooms\/([^/]+)\/messages$/,
      (m, _b, q) => [200, hub.listMessages(dec(m[1]), { before: q.get('before'), limit: q.get('limit') })],
    ],
    ['POST', /^\/api\/rooms\/([^/]+)\/messages$/, (m, b) => [200, hub.postUserMessage(dec(m[1]), b)]],
    ['POST', /^\/api\/rooms\/([^/]+)\/stop$/, (m) => (hub.stopRoom(dec(m[1])), [204])],
    ['GET', /^\/api\/rooms\/([^/]+)\/tasks$/, (m) => [200, hub.listTasks(dec(m[1]))]],
    ['POST', /^\/api\/rooms\/([^/]+)\/tasks$/, (m, b) => [200, hub.createTask(dec(m[1]), b)]],
    ['PATCH', /^\/api\/tasks\/([^/]+)$/, (m, b) => [200, hub.updateTask(dec(m[1]), b)]],
    ['GET', /^\/api\/rooms\/([^/]+)\/usage$/, (m) => [200, hub.listUsage(dec(m[1]))]],
  ];
  const controlRoutes: [string, RegExp, Handler][] = [
    ['POST', /^\/__fake\/drop-sockets$/, (_m, b) => [200, { dropped: dropSockets(b.roomId as string | null | undefined) }]],
    ['POST', /^\/__fake\/fail-next$/, (_m, b) => (failNext(b as unknown as FailRule), [204])],
    ['POST', /^\/__fake\/lose-deltas$/, (_m, b) => (hub.loseNextDeltas(Number(b.count ?? 1)), [204])],
    ['POST', /^\/__fake\/grokbot-delay$/, (_m, b) => (hub.setGrokbotDelay(Number(b.ms ?? 0)), [204])],
    ['POST', /^\/__fake\/credential-store$/, (_m, b) => (hub.setCredentialStoreDown(b.down === true), [204])],
    ['GET', /^\/__fake\/state$/, () => [200, { sockets: clients.size, idle: hub.idle(), upgrades: Object.fromEntries(upgrades) }]],
  ];

  function dec(s: string) {
    return decodeURIComponent(s);
  }

  function failNext(rule: FailRule) {
    if (!rule || typeof rule.path !== 'string') throw new HubError(400, 'invalid_rule', 'path is required');
    failRules.push({ ...rule, left: rule.times ?? 1 });
  }

  function takeFailure(method: string, path: string) {
    const r = failRules.find((x) => x.left > 0 && (!x.method || x.method.toUpperCase() === method) && path.startsWith(x.path));
    if (!r) return null;
    r.left--;
    failRules = failRules.filter((x) => x.left > 0);
    return new HubError(r.status ?? 500, r.code ?? 'fake_failure', r.message ?? 'Injected failure from the fake server');
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake.invalid');
    const method = req.method ?? 'GET';
    const path = url.pathname;
    const isApi = path.startsWith('/api/') || path === '/api';
    const isControl = controls && path.startsWith('/__fake/');
    let status = 500;
    if (!isApi && !isControl && options.staticDir && (method === 'GET' || method === 'HEAD')) {
      status = await serveStatic(options.staticDir, path, res);
      log(`${method} ${path} ${status}`);
      return;
    }
    try {
      if (!isApi && !isControl) throw new HubError(404, 'not_found', 'Not found');
      const bad = headerCheck(req);
      if (bad) throw bad;
      const table = isApi ? routes : controlRoutes;
      let matched: [Handler, RegExpExecArray] | null = null;
      let pathKnown = false;
      for (const [m, re, h] of table) {
        const r = re.exec(path);
        if (!r) continue;
        pathKnown = true;
        if (m === method) {
          matched = [h, r];
          break;
        }
      }
      if (!matched) {
        throw pathKnown
          ? new HubError(405, 'method_not_allowed', 'Method not allowed')
          : new HubError(404, 'not_found', 'Not found');
      }
      if (isApi) {
        const injected = takeFailure(method, path);
        if (injected) throw injected;
      }
      const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);
      const [st, out] = matched[0](matched[1], body, url.searchParams);
      status = st;
      send(res, st, out);
    } catch (err) {
      const e = err instanceof HubError ? err : new HubError(500, 'internal', 'Internal error in the fake server');
      if (!(err instanceof HubError)) log(`error: ${err instanceof Error ? err.message : String(err)}`);
      status = e.status;
      sendError(res, e);
    }
    // Only method, path and status: never bodies, so no key or webhook URL is ever logged.
    if (!path.startsWith('/__fake/state')) log(`${method} ${path} ${status}`);
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://fake.invalid');
    const reject = (status: number, code: string) => {
      socket.write(`HTTP/1.1 ${status} ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      log(`WS ${url.pathname} ${status} ${code}`);
    };
    if (url.pathname !== '/ws') return reject(404, 'not_found');
    const bad = headerCheck(req);
    if (bad) return reject(bad.status, bad.code);
    const roomId = url.searchParams.get('roomId');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const key = roomId ?? '';
      upgrades.set(key, (upgrades.get(key) ?? 0) + 1);
      if (roomId !== null && !hub.hasRoom(roomId)) {
        log(`WS /ws?roomId=${roomId} closed 4404`);
        ws.close(CLOSE_ROOM_GONE, 'Room not found');
        return;
      }
      clients.set(ws, { roomId });
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
      // Server to client only: anything the client sends is ignored.
      ws.on('message', () => {});
    });
  });

  function deliver(ws: WebSocket, e: HubEvent) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(e));
  }

  hub.on((e: HubEvent, scope: EventScope) => {
    for (const [ws, c] of clients) {
      if (scope.kind === 'room') {
        if (c.roomId === scope.roomId) deliver(ws, e);
        continue;
      }
      const isRoomEvent = e.type === 'room.updated' || e.type === 'room.deleted';
      if (!isRoomEvent || c.roomId === null || c.roomId === scope.roomId) deliver(ws, e);
      if (e.type === 'room.deleted' && c.roomId === e.roomId) {
        clients.delete(ws);
        ws.close(CLOSE_ROOM_GONE, 'Room deleted');
      }
    }
  });

  function dropSockets(roomId?: string | null) {
    let n = 0;
    for (const [ws, c] of [...clients]) {
      if (roomId === undefined || c.roomId === roomId) {
        clients.delete(ws);
        ws.terminate();
        n++;
      }
    }
    if (n) log(`dropped ${n} socket(s)`);
    return n;
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4317, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  const base = `http://${host}:${port}`;

  return {
    hub,
    port,
    url: base,
    wsUrl: (roomId?: string) => `ws://${host}:${port}/ws` + (roomId ? `?roomId=${encodeURIComponent(roomId)}` : ''),
    dropSockets,
    failNext,
    socketCount: (roomId?: string | null) =>
      [...clients.values()].filter((c) => roomId === undefined || c.roomId === roomId).length,
    upgrades,
    close: async () => {
      hub.shutdown();
      for (const ws of clients.keys()) ws.terminate();
      clients.clear();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Serve a file from `dir`, never outside it. Unknown paths get index.html (hash routes need no fallback, but it is harmless). */
async function serveStatic(dir: string, path: string, res: ServerResponse): Promise<number> {
  const root = resolve(dir);
  let rel: string;
  try {
    rel = decodeURIComponent(path);
  } catch {
    rel = '/';
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = resolve(join(root, normalize(rel)));
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(404).end();
    return 404;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
    return 200;
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    return 404;
  }
}
