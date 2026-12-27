import { WS_PROTOCOL, type OwnerAuth } from './auth.js';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { EventScope, Hub } from './hub.js';
import { checkMainRequest } from './security.js';
import type { HubEvent } from './types.js';

export const CLOSE_NO_ROOM = 4404;
/** Close code when the browser session behind a socket ends. */
export const CLOSE_SIGNED_OUT = 4401;

const STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' };

function reject(socket: Duplex, status: number, code: string, message: string): void {
  const body = JSON.stringify({ error: { code, message } });
  socket.write(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

/** Live events at /ws (app-wide) and /ws?roomId=<id> (one room). Server to client only. */
export function attachWebSocket(server: Server, hub: Hub, port: () => number, auth: OwnerAuth): { close(): void } {
  // The page offers hub.v1 and hub-session.<token>; the answer is hub.v1 only, so the token is
  // never echoed back.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false) });
  const roomSockets = new Map<string, Set<WebSocket>>();
  const appSockets = new Set<WebSocket>();
  /** Session hash behind each socket, so a socket closes when its session ends. */
  const sessionOf = new Map<WebSocket, string>();
  const closeSession = (hash: string) => {
    for (const [ws, h] of sessionOf) if (h === hash) ws.close(CLOSE_SIGNED_OUT, 'Signed out');
  };
  const offSessionEnd = auth.onSessionEnd(closeSession);

  const send = (ws: WebSocket, ev: HubEvent) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(ev));
  };

  const onEvent = (ev: HubEvent, scope: EventScope) => {
    const appWide = ev.type.startsWith('agent.') || ev.type.startsWith('room.') || ev.type.startsWith('approval.') || ev.type.startsWith('afk.') || ev.type.startsWith('bot-commits.') || ev.type === 'notice' || ev.type === 'agent-options.updated' || ev.type.startsWith('grokbot.');
    if (appWide) for (const ws of appSockets) send(ws, ev);
    if (ev.type.startsWith('agent.')) {
      // Room views show agent status too.
      for (const set of roomSockets.values()) for (const ws of set) send(ws, ev);
      return;
    }
    if (!scope.roomId) return;
    const set = roomSockets.get(scope.roomId);
    if (!set) return;
    for (const ws of set) send(ws, ev);
    if (ev.type === 'room.deleted') {
      for (const ws of set) ws.close(CLOSE_NO_ROOM, 'Room deleted');
      roomSockets.delete(scope.roomId);
    }
  };
  hub.on('event', onEvent);

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws') return reject(socket, 404, 'not_found', 'Not found');
    const bad = checkMainRequest(req, port());
    if (bad) return reject(socket, bad.status, bad.code, bad.message);
    const session = auth.wsSessionOf(req);
    if (!session) return reject(socket, 401, 'not_signed_in', 'Sign in first');
    wss.handleUpgrade(req, socket, head, (ws) => {
      sessionOf.set(ws, session);
      ws.on('close', () => sessionOf.delete(ws));
      ws.on('message', () => {
        /* server to client only */
      });
      ws.on('error', () => {});
      const roomId = url.searchParams.get('roomId');
      if (roomId === null) {
        appSockets.add(ws);
        ws.on('close', () => appSockets.delete(ws));
        return;
      }
      if (!hub.getRoom(roomId)) {
        ws.close(CLOSE_NO_ROOM, 'No such room');
        return;
      }
      let set = roomSockets.get(roomId);
      if (!set) roomSockets.set(roomId, (set = new Set()));
      set.add(ws);
      ws.on('close', () => set!.delete(ws));
    });
  });

  // Keep idle connections alive through sleep and proxies, and close those whose session expired.
  const ping = setInterval(() => {
    for (const [ws, h] of sessionOf) if (!auth.sessionLive(h)) ws.close(CLOSE_SIGNED_OUT, 'Session expired');
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.ping();
  }, 30_000);
  ping.unref();

  return {
    close() {
      clearInterval(ping);
      hub.off('event', onEvent);
      offSessionEnd();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
