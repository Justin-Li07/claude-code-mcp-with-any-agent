// MCP over Streamable HTTP at /mcp, with one session per client so that each client's
// clientInfo.name is known. The main handler has already done the Host, Origin and proxy checks.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Caller, Hub } from '../hub.js';
import { readJson } from '../http.js';
import { HubError } from '../types.js';
import { hubBackend, MCP_INSTRUCTIONS, MCP_SERVER_NAME, mcpServerVersion, registerTools } from './tools.js';

const MAX_BODY = 1024 * 1024;
/** Oldest sessions are closed beyond this many, so abandoned clients cannot grow memory forever. */
const MAX_SESSIONS = 500;

interface Session {
  /** Who opened it: 'owner' or 'turn:<token hash>'. Every request must come from the same caller. */
  callerKey: string;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

function rpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

export function createMcpHttpHandler(hub: Hub): {
  handle(req: IncomingMessage, res: ServerResponse, caller: Caller, callerKey: string): Promise<void>;
  close(): Promise<void>;
} {
  const sessions = new Map<string, Session>();
  const backend = hubBackend(hub);
  const version = mcpServerVersion();
  let closed = false;

  async function closeSession(id: string): Promise<void> {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.server.close().catch(() => {});
  }

  return {
    async handle(req, res, caller, callerKey) {
      if (closed) return rpcError(res, 503, -32000, 'The server is shutting down');
      const method = req.method ?? 'GET';
      if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
        res.setHeader('allow', 'GET, POST, DELETE');
        return rpcError(res, 405, -32000, 'Method not allowed');
      }

      let body: unknown;
      if (method === 'POST') {
        try {
          body = await readJson(req, MAX_BODY);
        } catch (err) {
          if (err instanceof HubError && err.status === 413) return rpcError(res, 413, -32600, err.message);
          return rpcError(res, 400, -32700, 'Parse error: the request body is not valid JSON');
        }
      }

      const header = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(header) ? header[0] : header;
      if (sessionId) {
        const s = sessions.get(sessionId);
        // A session belongs to the caller that opened it; to anyone else it does not exist.
        if (!s || s.callerKey !== callerKey) return rpcError(res, 404, -32001, 'Session not found');
        await s.transport.handleRequest(req, res, body);
        return;
      }

      const isInit = method === 'POST' && (Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body));
      if (!isInit) return rpcError(res, 400, -32000, 'Bad Request: no valid session id; send an initialize request first');

      const server = new McpServer({ name: MCP_SERVER_NAME, version }, { instructions: MCP_INSTRUCTIONS });
      registerTools(server, backend, caller, hub.features.flatMap((f) => f.tools?.() ?? []));
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server, callerKey });
          if (sessions.size > MAX_SESSIONS) {
            const oldest = sessions.keys().next().value;
            if (oldest !== undefined && oldest !== id) void closeSession(oldest);
          }
        },
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id && sessions.get(id)?.transport === transport) sessions.delete(id);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    },

    async close() {
      closed = true;
      await Promise.all([...sessions.keys()].map((id) => closeSession(id)));
    },
  };
}
