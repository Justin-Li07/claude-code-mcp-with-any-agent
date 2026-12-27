// HTTP and WebSocket front for the fake hub: REST under /api, live events at /ws,
// the contract's Host/Origin/proxy checks, and /__fake controls for testing failures.

import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HubEvent } from '../src/api/types';
import { FAKE_FEATURES } from './features';
import type { FakeRoute } from './features/feature';
import { FakeHub, HubError, type EventScope, type HubOptions } from './hub';

export const CLOSE_ROOM_GONE = 4404;
/** The hub's WebSocket subprotocol, and the prefix of the one that carries the session token. */
export const WS_PROTOCOL = 'hub.v1';
export const WS_SESSION_PREFIX = 'hub-session.';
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
  /** Phase 2: a fresh sign-in link for this server, e.g. http://127.0.0.1:4317/#signin=... */
  signInLink: (base?: string) => string;
  close: () => Promise<void>;
}

interface Client {
  roomId: string | null;
  /** The session behind the socket, so it closes with 4401 when that session ends. */
  session?: string;
}

/** Close code when the browser session behind a socket ends. */
export const CLOSE_SIGNED_OUT = 4401;

const PROXY_HEADERS = ['forwarded', 'x-real-ip', 'cf-connecting-ip'];

export async function startFakeServer(options: FakeServerOptions = {}): Promise<FakeServer> {
  const host = options.host ?? '127.0.0.1';
  const log = options.log ?? ((line: string) => console.log(line));
  const hub = new FakeHub({ ...options, log });
  for (const make of FAKE_FEATURES) hub.addFeature(make);
  const controls = options.controls ?? true;
  const clients = new Map<WebSocket, Client>();
  const upgrades = new Map<string, number>();
  hub.sessionEnded = (session) => {
    for (const [ws, c] of [...clients]) {
      if (c.session !== session) continue;
      clients.delete(ws);
      ws.close(CLOSE_SIGNED_OUT, 'Signed out');
    }
  };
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

  const routes: FakeRoute[] = [
    ...hub.features.flatMap((f) => f.routes ?? []),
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
    // Phase 2
    [
      'POST',
      /^\/api\/session$/,
      (_m, b) => [200, { sessionToken: hub.exchangeSignInCode(b.code) }],
    ],
    [
      'DELETE',
      /^\/api\/session$/,
      (_m, _b, _q, _res, req) => {
        hub.signOut(sessionOf(req));
        return [204];
      },
    ],
    ['GET', /^\/api\/approvals$/, (_m, _b, q) => [200, hub.listApprovals(q.get('status'))]],
    ['POST', /^\/api\/approvals\/([^/]+)$/, async (m, b) => [200, await hub.decideApproval(dec(m[1]), b)]],
    ['GET', /^\/api\/approvals\/([^/]+)\/diff$/, (m) => [200, hub.approvalDiff(dec(m[1]))]],
    ['GET', /^\/api\/rooms\/([^/]+)\/notes$/, (m) => [200, hub.listNotes(dec(m[1]))]],
    ['PATCH', /^\/api\/notes\/([^/]+)$/, (m, b) => [200, hub.updateNote(dec(m[1]), b)]],
    ['DELETE', /^\/api\/notes\/([^/]+)$/, (m) => (hub.deleteNote(dec(m[1])), [204])],
    ['GET', /^\/api\/notices$/, () => [200, hub.listNotices()]],
    // Phase 3
    ['GET', /^\/api\/rooms\/([^/]+)\/afk$/, (m) => [200, hub.listAfk(dec(m[1]))]],
    ['POST', /^\/api\/rooms\/([^/]+)\/afk$/, (m, b) => [201, hub.startAfk(dec(m[1]), b)]],
    ['GET', /^\/api\/afk$/, (_m, _b, q) => [200, hub.listAllAfk(q.get('status'))]],
    ['POST', /^\/api\/afk\/([^/]+)\/stop$/, (m) => [200, hub.stopAfk(dec(m[1]))]],
    ['DELETE', /^\/api\/rooms\/([^/]+)\/lessons$/, (m) => (hub.clearLessons(dec(m[1])), [204])],
    // Contract v1.20: one-button agents.
    ['GET', /^\/api\/agent-options$/, () => [200, hub.agentOptions.list()]],
    [
      'POST',
      /^\/api\/agent-options\/refresh$/,
      async () => {
        if (hub.agentOptions.failRefreshNext) {
          hub.agentOptions.failRefreshNext = false;
          throw new HubError(500, 'internal', 'The check failed');
        }
        return [200, await hub.agentOptions.refresh()];
      },
    ],
    // Contract v1.19: Grok Bot connection. Browser session only; nothing here logs the password.
    ['GET', /^\/api\/grokbot\/connection$/, () => [200, hub.grokbot.view()]],
    ['PATCH', /^\/api\/grokbot\/connection$/, (_m, b) => [200, hub.grokbot.patch(b)]],
    ['POST', /^\/api\/grokbot\/connection\/on$/, async (_m, b) => [200, await hub.grokbot.on(b)]],
    ['POST', /^\/api\/grokbot\/connection\/off$/, () => [200, hub.grokbot.off()]],
    ['POST', /^\/api\/grokbot\/connection\/new-password$/, () => [200, hub.grokbot.newPassword()]],
    ['GET', /^\/api\/grokbot\/connection\/authorization$/, () => [200, hub.grokbot.authorization()]],
    ['PUT', /^\/api\/grokbot\/connection\/ngrok-token$/, (_m, b) => [200, hub.grokbot.setNgrokToken(b)]],
    ['DELETE', /^\/api\/grokbot\/connection\/ngrok-token$/, () => [200, hub.grokbot.deleteNgrokToken()]],
    // Contract v1.22: adding a Grok Bot by one message. Nothing here logs a pasted text or key.
    ['GET', /^\/api\/grokbot\/invite$/, () => [200, hub.pairing.inviteView()]],
    ['POST', /^\/api\/grokbot\/invite$/, () => [201, hub.pairing.openInvite()]],
    ['DELETE', /^\/api\/grokbot\/invite$/, () => (hub.pairing.closeInvite(), [204])],
    ['GET', /^\/api\/grokbot\/pending$/, () => [200, hub.pairing.listPending()]],
    ['POST', /^\/api\/grokbot\/pending\/([^/]+)\/paste$/, (m, b) => [200, hub.pairing.paste(dec(m[1]), b.text)]],
    ['POST', /^\/api\/grokbot\/pending\/([^/]+)\/allow$/, (m, b) => [201, hub.pairing.allow(dec(m[1]), b.name)]],
    ['DELETE', /^\/api\/grokbot\/pending\/([^/]+)$/, (m) => (hub.pairing.refuse(dec(m[1])), [204])],
  ];
  const controlRoutes: FakeRoute[] = [
    ...hub.features.flatMap((f) => f.controls ?? []),
    ['POST', /^\/__fake\/drop-sockets$/, (_m, b) => [200, { dropped: dropSockets(b.roomId as string | null | undefined) }]],
    ['POST', /^\/__fake\/fail-next$/, (_m, b) => (failNext(b as unknown as FailRule), [204])],
    ['POST', /^\/__fake\/lose-deltas$/, (_m, b) => (hub.loseNextDeltas(Number(b.count ?? 1)), [204])],
    ['POST', /^\/__fake\/grokbot-delay$/, (_m, b) => (hub.setGrokbotDelay(Number(b.ms ?? 0)), [204])],
    ['POST', /^\/__fake\/agent-options$/, (_m, b) => [200, hub.agentOptions.control(b)]],
    ['POST', /^\/__fake\/grokbot-connection$/, (_m, b) => [200, hub.grokbot.control(b)]],
    // A bot calling the gateway tool join_hub; and the pairing's clock and restarts.
    ['POST', /^\/__fake\/grokbot-join$/, (_m, b) => [200, hub.pairing.join(b)]],
    [
      'POST',
      /^\/__fake\/grokbot-pairing$/,
      (_m, b) => {
        const r = hub.pairing.control(b);
        if (b.restart) dropSockets();
        return [200, r];
      },
    ],
    ['POST', /^\/__fake\/credential-store$/, (_m, b) => (hub.setCredentialStoreDown(b.down === true), [204])],
    // Phase 2: what agents, MCP clients and server/ commands would do.
    ['POST', /^\/__fake\/sign-in-link$/, () => [200, { url: signInLink() }]],
    ['POST', /^\/__fake\/sign-out$/, () => (hub.signOutAll(), [204])],
    ['POST', /^\/__fake\/owner-key-shown$/, () => [200, hub.addNotice('owner_key_shown', 'The owner key was shown in the terminal to set up an MCP client.')]],
    ['POST', /^\/__fake\/recall$/, (_m, b) => [200, hub.recallUsed(String(b.roomId ?? ''))]],
    ['POST', /^\/__fake\/start-team$/, (_m, b) => [200, hub.startTeam(String(b.roomId ?? ''), b)]],
    ['POST', /^\/__fake\/finish-team$/, (_m, b) => [200, hub.finishTeam(String(b.roomId ?? ''), b)]],
    ['POST', /^\/__fake\/uncommitted$/, (_m, b) => (hub.setUncommitted(String(b.roomId ?? ''), b.dirty === true), [204])],
    [
      'POST',
      /^\/__fake\/request-approval$/,
      (_m, b) => [200, hub.requestApproval(String(b.roomId ?? ''), String(b.agentId ?? ''), { title: String(b.title ?? ''), details: String(b.details ?? '') })],
    ],
    ['POST', /^\/__fake\/share-branch$/, (_m, b) => [200, hub.shareBranch(String(b.roomId ?? ''), String(b.agentId ?? ''), String(b.message ?? ''))]],
    [
      'POST',
      /^\/__fake\/remember$/,
      (_m, b) => {
        const id = String(b.agentId ?? '');
        const a = hub.getAgent(id);
        return [200, hub.remember(String(b.roomId ?? ''), { kind: 'agent', id, name: a.name }, b.text)];
      },
    ],
    // Phase 3: what the session's agents would do through MCP tools, and endings that take long to reach.
    ['POST', /^\/__fake\/afk-note$/, (_m, b) => [200, hub.afkNote(String(b.roomId ?? ''), String(b.agentId ?? ''), b.kind, b.text)]],
    ['POST', /^\/__fake\/record-lesson$/, (_m, b) => [200, hub.recordLesson(String(b.roomId ?? ''), b.agentId === undefined ? undefined : String(b.agentId), b.text)]],
    ['POST', /^\/__fake\/fail-push$/, (_m, b) => [200, hub.failPush(String(b.approvalId ?? ''), b.how === 'unconfirmed' ? 'unconfirmed' : 'failed')]],
    ['POST', /^\/__fake\/record-review$/, (_m, b) => [200, hub.recordReview(String(b.roomId ?? ''), String(b.agentId ?? ''), b.summary, b.commit)]],
    ['POST', /^\/__fake\/finish-afk$/, (_m, b) => [200, hub.finishAfk(String(b.roomId ?? ''), b.agentId === undefined ? undefined : String(b.agentId), b.report)]],
    ['POST', /^\/__fake\/afk-rest$/, (_m, b) => (hub.restAgent(String(b.roomId ?? ''), String(b.agentId ?? ''), typeof b.until === 'string' ? b.until : null), [204])],
    ['POST', /^\/__fake\/afk-end$/, (_m, b) => [200, hub.endAfkForTest(String(b.roomId ?? ''), b.status, b.reason)]],
    ['GET', /^\/__fake\/state$/, () => [200, { sockets: clients.size, idle: hub.idle(), upgrades: Object.fromEntries(upgrades) }]],
  ];

  function signInLink(base = `http://${host}:${port}`) {
    // The code is only in this return value and the startup line main.ts prints for the owner.
    return `${base}/#signin=${hub.createSignInCode(true)}`;
  }

  /** The session token: `Authorization: Bearer <token>` on requests. Cookies are ignored. */
  function sessionOf(req: IncomingMessage): string | undefined {
    const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? '');
    return m?.[1];
  }

  /** The subprotocols a WebSocket offered. */
  function offeredProtocols(req: IncomingMessage): string[] {
    return (req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  }

  /** The session token on a WebSocket: the subprotocol `hub-session.<token>`. */
  function wsSessionOf(req: IncomingMessage): string | undefined {
    const p = offeredProtocols(req).find((x) => x.startsWith(WS_SESSION_PREFIX));
    return p ? p.slice(WS_SESSION_PREFIX.length) : undefined;
  }

  /** /api except health and session, and /ws, need the owner's browser session when sign-in is on. */
  function needsSession(path: string) {
    return hub.opts.requireSignIn && path !== '/api/health' && path !== '/api/session';
  }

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
    // Outside /api an address may hold a ticket, which is a key: only the first part of it is logged.
    const loggedPath = isApi || isControl ? path : `/${path.split('/')[1]}/…`;
    let status = 500;
    const raw = hub.features.find((f) => f.raw?.path.test(path))?.raw;
    if (!raw && !isApi && !isControl && options.staticDir && (method === 'GET' || method === 'HEAD')) {
      status = await serveStatic(options.staticDir, path, res, contentSecurityPolicy(port));
      log(`${method} ${path} ${status}`);
      return;
    }
    try {
      if (!raw && !isApi && !isControl) throw new HubError(404, 'not_found', 'Not found');
      const bad = headerCheck(req);
      if (bad) throw bad;
      if (raw) {
        if (isApi && needsSession(path) && !hub.hasSession(sessionOf(req))) throw new HubError(401, 'not_signed_in', 'Sign in with the link the hub opened');
        const injected = takeFailure(method, path);
        if (injected) throw injected;
        await raw.handle(req, res, url);
        log(`${method} ${loggedPath} ${res.statusCode}`);
        return;
      }
      const table = isApi ? routes : controlRoutes;
      let matched: [FakeRoute[2], RegExpExecArray] | null = null;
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
      if (isApi && needsSession(path) && !hub.hasSession(sessionOf(req)))
        throw new HubError(401, 'not_signed_in', 'Sign in with the link the hub opened, or open a new one from the terminal');
      if (isApi) {
        const injected = takeFailure(method, path);
        if (injected) throw injected;
      }
      const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);
      const [st, out] = await matched[0](matched[1], body, url.searchParams, res, req);
      status = st;
      send(res, st, out);
    } catch (err) {
      const e = err instanceof HubError ? err : new HubError(500, 'internal', 'Internal error in the fake server');
      if (!(err instanceof HubError)) log(`error: ${err instanceof Error ? err.message : String(err)}`);
      status = e.status;
      if (res.headersSent) res.destroy();
      else sendError(res, e);
    }
    // Only method, path and status: never bodies, so no key or webhook URL is ever logged.
    if (!path.startsWith('/__fake/state')) log(`${method} ${loggedPath} ${status}`);
  });

  // Answers with hub.v1 only, never with the session subprotocol.
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (offered) => (offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false) });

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
    if (!offeredProtocols(req).includes(WS_PROTOCOL)) return reject(400, 'bad_protocol');
    if (needsSession('/ws') && !hub.hasSession(wsSessionOf(req))) return reject(401, 'not_signed_in');
    const roomId = url.searchParams.get('roomId');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const key = roomId ?? '';
      upgrades.set(key, (upgrades.get(key) ?? 0) + 1);
      if (roomId !== null && !hub.hasRoom(roomId)) {
        log(`WS /ws?roomId=${roomId} closed 4404`);
        ws.close(CLOSE_ROOM_GONE, 'Room not found');
        return;
      }
      clients.set(ws, { roomId, session: wsSessionOf(req) });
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
      // Room, approval, AFK, command and turn events go to the app-wide sockets and that room's; notices only app-wide.
      const isRoomEvent = e.type === 'room.updated' || e.type === 'room.deleted' || e.type === 'approval.updated' || e.type === 'afk.updated' || e.type === 'command-request.updated' || e.type === 'turn.ended';
      if (e.type === 'notice') {
        if (c.roomId === null) deliver(ws, e);
      } else if (!isRoomEvent || c.roomId === null || c.roomId === scope.roomId) deliver(ws, e);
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
    signInLink,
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

/**
 * The policy the built app runs under, the same as the hub's: no inline or eval'd scripts, no
 * inline styles, nothing from other origins, connections only to this address, no frames.
 */
export function contentSecurityPolicy(port: number): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "manifest-src 'self'",
    `connect-src http://127.0.0.1:${port} ws://127.0.0.1:${port} http://localhost:${port} ws://localhost:${port}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Serve a file from `dir`, never outside it. Unknown paths get index.html (hash routes need no fallback, but it is harmless). */
async function serveStatic(dir: string, path: string, res: ServerResponse, csp: string): Promise<number> {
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
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
      'Referrer-Policy': 'no-referrer',
    });
    res.end(body);
    return 200;
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    return 404;
  }
}
