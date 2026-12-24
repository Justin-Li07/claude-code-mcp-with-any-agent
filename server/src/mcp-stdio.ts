#!/usr/bin/env node
// The stdio MCP server. It is a thin client of the RUNNING hub: each tool call is forwarded to
// the hub's /mcp endpoint, so both transports share one hub and one database.
// stdout carries only MCP protocol; every log line goes to stderr.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { OWNER_KEY_ACCOUNT } from './auth.js';
import { KeyringStore } from './secrets.js';
import {
  ASK_MAX_SECONDS,
  errorResult,
  MCP_INSTRUCTIONS,
  MCP_SERVER_NAME,
  mcpServerVersion,
  registerTools,
  type McpBackend,
} from './mcp/tools.js';

const port = process.env.PORT || '4317';
const hubUrl = `http://127.0.0.1:${port}/mcp`;
const version = mcpServerVersion();
/** ask_agent waits up to 600 s in the hub; allow a little more for the round trip. */
const ASK_TIMEOUT_MS = (ASK_MAX_SECONDS + 10) * 1000;
const CALL_TIMEOUT_MS = 60_000;

const log = (...parts: unknown[]) => console.error('[agent-hub-mcp]', ...parts);

function notRunning(): CallToolResult {
  return errorResult(
    `The agent hub is not running at ${hubUrl}. Start it with \`npm start\` in the server/ folder` +
      (port !== '4317' ? ` (with PORT=${port})` : '') +
      ', then try again.',
  );
}

/** Whether an error means nothing answered at the hub's address. */
function isConnectionError(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) return true;
    const msg = (e as Error).message ?? '';
    if (/fetch failed|ECONNREFUSED|socket hang up/i.test(msg)) return true;
  }
  return false;
}

/** Whether the hub forgot our session (for example after it restarted). */
function isSessionGone(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === 404 || /session not found/i.test((err as Error)?.message ?? '');
}

/**
 * The owner key, read from the credential store like the hub does. AGENT_HUB_OWNER_KEY overrides
 * it for tests; avoid putting the key in configuration files.
 */
async function ownerKey(): Promise<string> {
  if (process.env.AGENT_HUB_OWNER_KEY) return process.env.AGENT_HUB_OWNER_KEY;
  const key = await new KeyringStore().get(OWNER_KEY_ACCOUNT);
  if (!key) throw new NoOwnerKey();
  return key;
}

class NoOwnerKey extends Error {
  constructor() {
    super('The owner key is not in the credential store yet. Start the hub once with `npm start` in the server/ folder, then try again.');
  }
}

let client: Client | null = null;
let connecting: Promise<Client> | null = null;

function connect(clientName: string): Promise<Client> {
  if (client) return Promise.resolve(client);
  if (!connecting) {
    connecting = (async () => {
      // Same clientInfo name as our own client, so messages carry the same author name.
      const c = new Client({ name: clientName, version });
      c.onclose = () => {
        if (client === c) client = null;
      };
      try {
        const key = await ownerKey();
        await c.connect(new StreamableHTTPClientTransport(new URL(hubUrl), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
      } catch (err) {
        await c.close().catch(() => {});
        throw err;
      }
      client = c;
      return c;
    })().finally(() => {
      connecting = null;
    });
  }
  return connecting;
}

async function dropClient(): Promise<void> {
  const c = client;
  client = null;
  if (c) await c.close().catch(() => {});
}

const backend: McpBackend = {
  async call(tool, args, ctx) {
    for (let attempt = 0; ; attempt++) {
      let c: Client;
      try {
        c = await connect(ctx.clientName);
      } catch (err) {
        if (err instanceof NoOwnerKey) return errorResult(`not_signed_in: ${err.message}`);
        if (!isConnectionError(err) && /\b401\b|not_signed_in/.test((err as Error).message ?? ''))
          return errorResult('not_signed_in: The hub refused the owner key. Run `npm run owner-key` in server/ to check it');
        log('Could not reach the hub:', (err as Error).message);
        return notRunning();
      }
      try {
        const isAsk = tool === 'ask_agent';
        return (await c.callTool({ name: tool, arguments: args }, undefined, {
          signal: ctx.signal,
          timeout: isAsk ? ASK_TIMEOUT_MS : CALL_TIMEOUT_MS,
          // The hub sends progress while ask_agent waits; each one restarts the timeout.
          ...(isAsk ? { onprogress: () => {}, resetTimeoutOnProgress: true, maxTotalTimeout: ASK_TIMEOUT_MS } : {}),
        })) as CallToolResult;
      } catch (err) {
        if (ctx.signal.aborted) return errorResult('cancelled: the call was cancelled');
        if (isConnectionError(err)) {
          await dropClient();
          return notRunning();
        }
        if (isSessionGone(err) && attempt === 0) {
          await dropClient();
          continue;
        }
        log(`Tool ${tool} failed:`, (err as Error).message);
        return errorResult(`hub_error: ${(err as Error).message}`);
      }
    }
  },
};

async function main(): Promise<void> {
  const server = new McpServer({ name: MCP_SERVER_NAME, version }, { instructions: MCP_INSTRUCTIONS });
  registerTools(server, backend);
  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await dropClient();
    await server.close().catch(() => {});
    process.exit(0);
  };
  transport.onclose = () => void shutdown();
  process.stdin.on('end', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  await server.connect(transport);
  log(`Ready. Forwarding to ${hubUrl}`);
}

main().catch((err) => {
  log('Failed to start:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
