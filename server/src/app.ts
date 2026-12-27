import { mkdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockDriver } from './adapters/mock.js';
import type { Detection, Driver } from './adapters/types.js';
import { ClaudeAdapter, GeminiAdapter, GptAdapter, GrokAdapter } from './adapters/vendors.js';
import { Store } from './db.js';
import type { FeatureFactory } from './features/feature.js';
import { GrokBotConnectionManager } from './grokbot/connection.js';
import { GrokBotPairing } from './grokbot/pairing.js';
import type { GatewayHandle } from './grokbot/gateway.js';
import type { NgrokCommand } from './grokbot/ngrok.js';
import { GrokBotDriver } from './grokbot/driver.js';
import { TurnTokens } from './grokbot/tokens.js';
import { OwnerAuth } from './auth.js';
import { createMainHandler } from './http.js';
import { Hub } from './hub.js';
import { createMcpHttpHandler } from './mcp/http.js';
import { KeyringStore, type SecretStore } from './secrets.js';
import type { Provider } from './types.js';
import { attachWebSocket } from './ws.js';
import { noKeepAwake, systemKeepAwake, type KeepAwake } from './awake.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(here, '..');

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(path.join(SERVER_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

export const MIN_GATEWAY_TOKEN = 32;

export interface GatewayConfig {
  port: number;
  token: string;
  publicHost: string;
}

export interface AppOptions {
  /** 0 picks a free port. */
  port: number;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  mockAgents?: boolean;
  /** Delay between mock chunks. */
  mockChunkMs?: number;
  /** Length of a `[mock:slow]` reply. */
  mockSlowMs?: number;
  /** False replaces the vendor CLIs and APIs with an unavailable stub (tests). */
  realAgents?: boolean;
  /** Tests only: drivers that replace the built-in ones. */
  drivers?: Partial<Record<Provider, Driver>>;
  secrets?: SecretStore;
  /** Gateway settings, or a string saying why it is off. */
  gateway?: GatewayConfig | string;
  grokBotTimeoutMs?: number;
  webhookTimeoutMs?: number;
  /**
   * Tests only: also accept http://127.0.0.1:<port> webhooks. Has no effect without mockAgents;
   * index.ts sets it only when both MOCK_AGENTS=1 and TEST_ALLOW_LOCAL_WEBHOOKS=1.
   */
  allowUnsafeWebhooks?: boolean;
  /** Gateway rate limits (tests can lower them). */
  gatewayLimits?: { perMinute?: number; perToken?: number; failedAuth?: number; recall?: number };
  log?: (line: string) => void;
  maxActiveTeams?: number;
  /** Tests only: team remotes need not be on GitHub. */
  allowNonGitHubRemotes?: boolean;
  /** How often to look for notices written by the server's commands. */
  noticePollMs?: number;
  /** Grok Bot connection settings for tests: fake ngrok, its API ports, the address check. */
  grokConnection?: {
    ngrok?: NgrokCommand | (() => NgrokCommand | null);
    apiPorts?: number[];
    port?: number;
    selfCheck?: (host: string, nonce: string) => Promise<void>;
    startTimeoutMs?: number;
    watchMs?: number;
  };
  /** Built web app to serve. Default: ../web/dist next to server/, if it exists. null turns it off. */
  webDist?: string | null;
  /** Keeps the computer awake during AFK sessions. Default: the system's own way with real agents, nothing otherwise. */
  keepAwake?: KeepAwake;
  /** Tests only: features instead of the built-in ones (src/features). */
  features?: FeatureFactory[];
}

export interface App {
  hub: Hub;
  store: Store;
  auth: OwnerAuth;
  server: Server;
  port: number;
  /** The gateway while it listens. */
  readonly gateway: GatewayHandle | null;
  connection: GrokBotConnectionManager;
  pairing: GrokBotPairing;
  tokens: TurnTokens;
  /** The mock driver when mock agents are on (tests read the turn inputs it saw). */
  mock: MockDriver | null;
  close(): Promise<void>;
}

class DisabledDriver implements Driver {
  constructor(readonly provider: Provider) {}
  async detect(): Promise<Detection> {
    return { available: false, reason: 'Real agents are turned off for this run', model: null };
  }
  async run(): Promise<never> {
    throw new Error('Real agents are turned off for this run');
  }
}

/** Reads gateway settings from the environment. Returns a reason string when it stays off. */
export function gatewayFromEnv(env: NodeJS.ProcessEnv): GatewayConfig | string {
  const token = env.GATEWAY_TOKEN ?? '';
  const publicHost = (env.GATEWAY_PUBLIC_HOST ?? '').trim();
  if (!token && !publicHost) return 'The Grok Bot gateway is off. Set GATEWAY_TOKEN (at least 32 characters) and GATEWAY_PUBLIC_HOST';
  if (!token || !publicHost) return 'The Grok Bot gateway is off: GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST must both be set';
  if (token.length < MIN_GATEWAY_TOKEN)
    return `The Grok Bot gateway is off: GATEWAY_TOKEN must be at least ${MIN_GATEWAY_TOKEN} characters`;
  const port = env.GATEWAY_PORT ? Number(env.GATEWAY_PORT) : 4318;
  if (!Number.isInteger(port) || port < 0 || port > 65535) return 'The Grok Bot gateway is off: GATEWAY_PORT is not a valid port';
  return { port, token, publicHost };
}

export async function createApp(opts: AppOptions): Promise<App> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((l: string) => console.log(l));
  mkdirSync(opts.dataDir, { recursive: true });
  const store = new Store(path.join(opts.dataDir, 'hub.sqlite'));
  const secrets = opts.secrets ?? new KeyringStore();
  const tokens = new TurnTokens();
  const allowUnsafeWebhooks = !!opts.allowUnsafeWebhooks && !!opts.mockAgents;
  const real = opts.realAgents ?? true;
  const drivers: Partial<Record<Provider, Driver>> = {
    claude: real ? new ClaudeAdapter(env) : new DisabledDriver('claude'),
    gemini: real ? new GeminiAdapter(env) : new DisabledDriver('gemini'),
    grok: real ? new GrokAdapter(env) : new DisabledDriver('grok'),
    gpt: real ? new GptAdapter(env) : new DisabledDriver('gpt'),
    grokbot: new GrokBotDriver({
      tokens,
      timeoutMs: opts.grokBotTimeoutMs,
      webhookTimeoutMs: opts.webhookTimeoutMs,
      allowUnsafeWebhooks,
    }),
  };
  Object.assign(drivers, opts.drivers ?? {});
  if (opts.mockAgents) drivers.mock = new MockDriver(opts.mockChunkMs ?? 40, opts.mockSlowMs ?? 30_000);

  // GATEWAY_TOKEN / GATEWAY_PUBLIC_HOST (or a config from the caller) win over the app's button.
  const envSet = !!(env.GATEWAY_TOKEN || env.GATEWAY_PUBLIC_HOST);
  const gatewayCfg = opts.gateway ?? gatewayFromEnv(env);
  const hub = new Hub({
    store,
    secrets,
    drivers,
    dataDir: opts.dataDir,
    mockAgents: !!opts.mockAgents,
    gatewayEnabled: false,
    gatewayOffReason: typeof gatewayCfg === 'string' ? gatewayCfg : undefined,
    allowUnsafeWebhooks,
    maxActiveTeams: opts.maxActiveTeams ?? (Number(env.MAX_ACTIVE_TEAMS) > 0 ? Math.floor(Number(env.MAX_ACTIVE_TEAMS)) : undefined),
    allowNonGitHubRemotes: opts.allowNonGitHubRemotes,
    features: opts.features,
    keepAwake: opts.keepAwake ?? (real ? systemKeepAwake : noKeepAwake),
  });
  await hub.init();
  hub.watchNotices(opts.noticePollMs);
  const expiry = setInterval(() => hub.expireOldApprovals(), 60 * 60_000);
  expiry.unref();
  const auth = new OwnerAuth(store, secrets, (kind, text) => hub.addNotice(kind, text));
  await auth.init();
  if (auth.problem) log(auth.problem);

  let port = opts.port;
  const mcp = createMcpHttpHandler(hub);
  const webDist = opts.webDist === undefined ? (env.WEB_DIST ? path.resolve(env.WEB_DIST) : path.resolve(SERVER_ROOT, '..', 'web', 'dist')) : opts.webDist;
  const handler = createMainHandler({ hub, auth, connection: () => connection, pairing: () => pairing, version: packageVersion(), port: () => port, mcp: mcp.handle, webDist });
  const server = createServer((req, res) => void handler(req, res));
  server.requestTimeout = 0; // ask_agent can wait up to 10 minutes
  const ws = attachWebSocket(server, hub, () => port, auth);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  hub.setMcpUrl(`http://127.0.0.1:${port}/mcp`);

  if (typeof gatewayCfg === 'string' && envSet && opts.gateway === undefined) log(gatewayCfg);
  const fixed =
    typeof gatewayCfg !== 'string' ? gatewayCfg : envSet && opts.gateway === undefined ? { invalid: gatewayCfg } : null;
  const gc = opts.grokConnection ?? {};
  const envPort = env.GATEWAY_PORT ? Number(env.GATEWAY_PORT) : 4318;
  const pairing: GrokBotPairing = new GrokBotPairing({
    connection: (): { on: boolean; serverUrl: string | null } => {
      const v = connection.view();
      return { on: v.state === 'waiting' || v.state === 'connected', serverUrl: v.serverUrl };
    },
    checkUrl: (u) => hub.checkGrokBotWebhook(u),
    createAgent: (body) => hub.createAgent(body),
    onInvite: (invite) => hub.emit('event', { type: 'grokbot.invite', invite }, { roomId: null }),
    onPending: (pending) => hub.emit('event', { type: 'grokbot.pending', pending }, { roomId: null }),
    onPendingDeleted: (id) => hub.emit('event', { type: 'grokbot.pending.deleted', id }, { roomId: null }),
  });
  const connection: GrokBotConnectionManager = new GrokBotConnectionManager({
    store,
    secrets,
    env,
    gateway: { hub, tokens, limits: opts.gatewayLimits, join: (args): Promise<string> => pairing.join(args) },
    port: gc.port ?? (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 4318),
    fixed,
    onGateway: (on, reason) => {
      hub.setGateway(on, reason || undefined);
      for (const a of hub.listAgents()) if (a.provider === 'grokbot') hub.emit('event', { type: 'agent.updated', agent: a }, { roomId: null });
    },
    onChange: (c) => hub.emit('event', { type: 'grokbot.connection', connection: c }, { roomId: null }),
    notify: (text) => hub.addNotice('grokbot_connection', text),
    ngrok: gc.ngrok,
    apiPorts: gc.apiPorts,
    selfCheck: gc.selfCheck,
    startTimeoutMs: gc.startTimeoutMs,
    watchMs: gc.watchMs,
  });
  await connection.init();

  return {
    hub,
    store,
    auth,
    server,
    port,
    get gateway() {
      return connection.handle;
    },
    connection,
    pairing,
    tokens,
    mock: (drivers.mock as MockDriver | undefined) ?? null,
    async close() {
      pairing.close();
      clearInterval(expiry);
      hub.stopAll();
      tokens.clear();
      ws.close();
      await mcp.close();
      await connection.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await hub.closeFeatures();
      store.close();
    },
  };
}
