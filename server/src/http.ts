import { bearerToken, hashSecret, OLD_SESSION_COOKIE, readCookie, type OwnerAuth } from './auth.js';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { RouteContext } from './features/feature.js';
import type { Caller, Hub } from './hub.js';
import type { GrokBotConnectionManager } from './grokbot/connection.js';
import type { GrokBotPairing } from './grokbot/pairing.js';
import { checkMainRequest } from './security.js';
import { serveMissingApp, serveStatic } from './static.js';
import { HubError } from './types.js';

const MAX_BODY = 1024 * 1024;

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

export function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

/** Reads a JSON body up to a size limit. Returns undefined for an empty body. */
export function readJson(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new HubError(413, 'too_large', 'The request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HubError(400, 'invalid_json', 'The request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function objectBody(v: unknown): Record<string, unknown> {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HubError(400, 'invalid_request', 'The body must be a JSON object');
  return v as Record<string, unknown>;
}

type Handler = (ctx: RouteContext) => unknown;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  /** Status of a result; default 201 for POST, 200 otherwise. */
  status?: number;
  /** The body is not read, and the handler answers by itself. */
  raw?: boolean;
}

export interface MainHandlerOptions {
  auth: OwnerAuth;
  hub: Hub;
  version: string;
  port: () => number;
  /** Handles /mcp after the security checks. */
  mcp: (req: IncomingMessage, res: ServerResponse, caller: Caller, callerKey: string) => Promise<void>;
  /** The Grok Bot connection (made after the handler, so a getter). */
  connection?: () => GrokBotConnectionManager;
  pairing?: () => GrokBotPairing;
  /** Folder of the built web app, or null. */
  webDist?: string | null;
}

/** Builds the request handler for REST under /api and MCP at /mcp. */
export function createMainHandler(opts: MainHandlerOptions) {
  const { hub } = opts;
  const routes: Route[] = [];
  const add = (method: string, path: string, handler: Handler, more: { status?: number; raw?: boolean } = {}) =>
    routes.push({ method, pattern: new RegExp('^' + path.replace(/:\w+/g, '([^/]+)') + '$'), handler, ...more });

  add('GET', '/api/health', () => ({ ok: true, version: opts.version }));
  // Sign-in: the page sends the single-use code and keeps the token in localStorage. 200, not
  // 201, and never cached (sendJson sends Cache-Control: no-store).
  add('POST', '/api/session', ({ res, body }) => {
    sendJson(res, 200, { sessionToken: opts.auth.signIn(body.code) });
    return undefined;
  });
  // Sign out: ends this session (its bearer token) and closes its sockets at once.
  add('DELETE', '/api/session', ({ req }) => {
    opts.auth.signOut(req);
    return null;
  });
  add('GET', '/api/notices', () => hub.listNotices());
  add('GET', '/api/rooms/:id/notes', ({ params }) => hub.listNotes(params[0]!));
  add('PATCH', '/api/notes/:id', ({ params, body }) => hub.updateNote(params[0]!, body));
  add('DELETE', '/api/notes/:id', ({ params }) => {
    hub.deleteNote(params[0]!);
    return null;
  });
  add('GET', '/api/approvals', ({ url }) => hub.listApprovals(url.searchParams.get('status')));
  add('POST', '/api/approvals/:id', ({ params, body }) => hub.decideApproval(params[0]!, body));
  add('GET', '/api/approvals/:id/diff', ({ params }) => hub.approvalDiff(params[0]!));

  // The Grok Bot connection: browser session only, like everything under /api.
  const conn = () => {
    const c = opts.connection?.();
    if (!c) throw new HubError(503, 'not_ready', 'The Grok Bot connection is not ready');
    return c;
  };
  add('GET', '/api/grokbot/connection', () => conn().view());
  add('PATCH', '/api/grokbot/connection', ({ body }) => conn().setAutoStart(body.autoStart));
  add('POST', '/api/grokbot/connection/on', async ({ res, body }) => {
    if (body.autoStart !== undefined && typeof body.autoStart !== 'boolean') throw new HubError(400, 'invalid_request', 'autoStart must be true or false');
    sendJson(res, 200, await conn().on(body.autoStart !== false));
  });
  add('POST', '/api/grokbot/connection/off', async ({ res }) => sendJson(res, 200, await conn().off()));
  add('POST', '/api/grokbot/connection/new-password', async ({ res }) => sendJson(res, 200, await conn().newPassword()));
  // The owner's ngrok authtoken: write-only.
  add('PUT', '/api/grokbot/connection/ngrok-token', async ({ res, body }) => sendJson(res, 200, await conn().setNgrokToken(body.text)));
  add('DELETE', '/api/grokbot/connection/ngrok-token', async ({ res }) => {
    sendJson(res, 200, await conn().deleteNgrokToken());
  });
  // Adding a Grok Bot by one message.
  const pairing = () => {
    const p = opts.pairing?.();
    if (!p) throw new HubError(503, 'not_ready', 'Adding Grok Bots is not ready');
    return p;
  };
  add('GET', '/api/grokbot/invite', () => pairing().inviteView());
  add('POST', '/api/grokbot/invite', () => pairing().openInvite());
  add('DELETE', '/api/grokbot/invite', () => {
    pairing().closeInvite();
    return null;
  });
  add('GET', '/api/grokbot/pending', () => pairing().listPending());
  add('POST', '/api/grokbot/pending/:id/paste', async ({ res, params, body }) => sendJson(res, 200, await pairing().paste(params[0]!, body.text)));
  add('POST', '/api/grokbot/pending/:id/allow', ({ params, body }) => pairing().allow(params[0]!, body.name));
  add('DELETE', '/api/grokbot/pending/:id', ({ params }) => {
    pairing().refuse(params[0]!);
    return null;
  });
  // The only place the password leaves the hub: for the owner's Copy button. Never cached.
  add('GET', '/api/grokbot/connection/authorization', async () => conn().authorization());

  add('GET', '/api/agents', () => hub.listAgents());
  add('POST', '/api/agents', async ({ res, body }) => {
    // { provider } alone returns the existing agent of that provider with 200 and creates nothing.
    const r = await hub.createAgentFull(body);
    sendJson(res, r.created ? 201 : 200, r.agent);
  });
  add('GET', '/api/agent-options', () => hub.agentOptions());
  add('POST', '/api/agent-options/refresh', async ({ res }) => sendJson(res, 200, await hub.refreshAgentOptions()));
  add('PATCH', '/api/agents/:id', ({ params, body }) => hub.updateAgent(params[0]!, body));
  add('DELETE', '/api/agents/:id', async ({ params }) => {
    await hub.deleteAgent(params[0]!);
    return null;
  });

  add('GET', '/api/rooms', () => hub.listRooms());
  add('POST', '/api/rooms', ({ body }) => hub.createRoom(body));
  add('PATCH', '/api/rooms/:id', ({ params, body }) => hub.updateRoom(params[0]!, body));
  add('DELETE', '/api/rooms/:id', async ({ params }) => {
    await hub.deleteRoom(params[0]!);
    return null;
  });
  add('GET', '/api/rooms/:id/messages', ({ params, url }) => {
    const before = url.searchParams.get('before');
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw === null ? 50 : Number(limitRaw);
    return hub.listMessages(params[0]!, before || null, limit);
  });
  add('POST', '/api/rooms/:id/messages', ({ params, body }) => hub.postUserMessage(params[0]!, body));
  add('POST', '/api/rooms/:id/stop', ({ params }) => {
    hub.stopRoom(params[0]!);
    return null;
  });
  add('GET', '/api/rooms/:id/tasks', ({ params }) => hub.listTasks(params[0]!));
  add('POST', '/api/rooms/:id/tasks', ({ params, body }) => hub.createTask(params[0]!, body));
  add('PATCH', '/api/tasks/:id', ({ params, body }) => hub.updateTask(params[0]!, body));
  add('GET', '/api/rooms/:id/usage', ({ params }) => hub.listUsage(params[0]!));
  // AFK mode: only the signed-in browser reaches these routes.
  add('POST', '/api/rooms/:id/afk', ({ params, body }) => hub.startAfk(params[0]!, body));
  add('GET', '/api/rooms/:id/afk', ({ params }) => hub.listAfk(params[0]!));
  add('POST', '/api/afk/:id/stop', ({ params }) => hub.stopAfk(params[0]!));
  add('GET', '/api/afk', ({ url }) => hub.listAllAfk(url.searchParams.get('status')));
  add('DELETE', '/api/rooms/:id/lessons', ({ params }) => {
    hub.deleteLessons(params[0]!);
    return null;
  });

  for (const f of hub.features) f.routes?.(add);

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    const isMcp = url.pathname === '/mcp';
    // Earlier builds used a session cookie, which browsers also send to other ports. It is never
    // accepted; a browser that still has one is told to delete it.
    if (readCookie(req, OLD_SESSION_COOKIE) !== null) res.setHeader('set-cookie', opts.auth.clearOldCookie());
    if (!isApi && !isMcp) {
      // Host and proxy checks apply to every request; this server serves nothing else.
      const bad = checkMainRequest(req, opts.port());
      if (bad) return sendError(res, bad.status, bad.code, bad.message);
      try {
        for (const f of hub.features) if (f.open && (await f.open(req, res, url))) return;
      } catch (err) {
        if (res.headersSent) return void res.destroy();
        if (err instanceof HubError) return sendError(res, err.status, err.code, err.message);
        console.error('Request failed:', (err as Error).message);
        return sendError(res, 500, 'internal', 'Internal error');
      }
      if (serveStatic(opts.webDist ?? null, req, res, opts.port())) return;
      if (url.pathname !== '/ws' && !existsSync(path.join(opts.webDist ?? '', 'index.html')) && serveMissingApp(req, res, opts.port())) return;
      return sendError(res, 404, 'not_found', 'Not found');
    }
    const bad = checkMainRequest(req, opts.port());
    if (bad) return sendError(res, bad.status, bad.code, bad.message);
    if (isMcp) {
      // /mcp accepts the owner key, or an agent's token while its turn runs.
      const token = bearerToken(req);
      const caller = opts.auth.isOwnerKey(token) ? ({ kind: 'owner' } as const) : hub.turnCaller(token);
      if (!caller)
        return sendError(res, 401, 'not_signed_in', 'Send the owner key as a bearer token. Run `npm run owner-key` in server/ to see it');
      const callerKey = caller.kind === 'owner' ? 'owner' : `turn:${hashSecret(token!)}`;
      try {
        await opts.mcp(req, res, caller, callerKey);
      } catch (err) {
        if (!res.headersSent) sendError(res, 500, 'internal', (err as Error).message);
      }
      return;
    }
    // Everything under /api except health and sign-in needs the owner's session token, as a bearer
    // token. The owner key and turn tokens are not sessions.
    if (url.pathname !== '/api/health' && url.pathname !== '/api/session' && !opts.auth.hasSession(req))
      return sendError(res, 401, 'not_signed_in', 'Sign in from the link the hub opened, or run `npm run sign-in-link` in server/');
    try {
      let matchedPath = false;
      for (const r of routes) {
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        matchedPath = true;
        if (r.method !== req.method) continue;
        const body = r.raw || req.method === 'GET' || req.method === 'DELETE' ? {} : objectBody(await readJson(req));
        const params = m.slice(1).map((p) => decodeURIComponent(p));
        const out = await r.handler({ req, res, params, url, body });
        if (r.raw || res.writableEnded) return;
        if (out === null) {
          res.writeHead(204).end();
        } else {
          // POST creates (201), except deciding an approval or stopping a session, which change one (200).
          const created = req.method === 'POST' && !url.pathname.startsWith('/api/approvals/') && !url.pathname.startsWith('/api/afk/');
          sendJson(res, r.status ?? (created ? 201 : 200), out);
        }
        return;
      }
      if (matchedPath) return sendError(res, 405, 'method_not_allowed', 'Method not allowed');
      return sendError(res, 404, 'not_found', 'Not found');
    } catch (err) {
      if (res.headersSent) return void res.destroy(); // a raw route failed halfway
      if (err instanceof HubError) return sendError(res, err.status, err.code, err.message);
      console.error('Request failed:', (err as Error).message);
      return sendError(res, 500, 'internal', 'Internal error');
    }
  };
}
