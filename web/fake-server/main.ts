// Run the fake hub alone: `npm run fake-server`.
// Environment: PORT (default 4317), FAKE_CHUNK_MS, FAKE_SLOW_MS, FAKE_GROKBOT_DELAY_MS,
// FAKE_GROKBOT_TIMEOUT_MS, FAKE_MOCK_AGENTS (default 1), FAKE_GATEWAY (default 1), FAKE_QUIET=1,
// FAKE_STATIC=<folder> to serve a built app (e.g. dist) from the hub's own address.
// FAKE_GROKBOT_CONNECTION=off|waiting|connected|environment|environment_invalid, FAKE_GROKBOT_CONNECT_MS.
// FAKE_SIGN_IN=1 requires the owner's browser session (phase 2) and prints sign-in links.
// FAKE_AFK_GAP_MS and FAKE_AFK_FINISH_AFTER pace the scripted AFK lead (phase 3).
// FAKE_PUSH_MS: how long an approved push stays "pushing" (v1.21, default 1500).

import type { ConnectionStart } from './grokbotConnection';
import { startFakeServer } from './server';

function num(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`${name} must be a number of milliseconds, got "${v}"`);
    process.exit(1);
  }
  return n;
}

function connectionStart(v: string | undefined): ConnectionStart | undefined {
  if (v === undefined || v === '') return undefined;
  const ok: ConnectionStart[] = ['off', 'waiting', 'connected', 'environment', 'environment_invalid'];
  if (!(ok as string[]).includes(v)) {
    console.error(`FAKE_GROKBOT_CONNECTION must be one of ${ok.join(', ')}, got "${v}"`);
    process.exit(1);
  }
  return v as ConnectionStart;
}

const quiet = process.env.FAKE_QUIET === '1';
const server = await startFakeServer({
  port: num('PORT') ?? 4317,
  chunkMs: num('FAKE_CHUNK_MS'),
  slowMs: num('FAKE_SLOW_MS'),
  grokbotDelayMs: num('FAKE_GROKBOT_DELAY_MS'),
  grokbotTimeoutMs: num('FAKE_GROKBOT_TIMEOUT_MS'),
  afkTurnGapMs: num('FAKE_AFK_GAP_MS'),
  afkFinishAfter: num('FAKE_AFK_FINISH_AFTER'),
  pushMs: num('FAKE_PUSH_MS'),
  mockAgents: process.env.FAKE_MOCK_AGENTS !== '0',
  gatewayOn: process.env.FAKE_GATEWAY !== '0',
  grokbotConnection: connectionStart(process.env.FAKE_GROKBOT_CONNECTION),
  grokbotConnectMs: num('FAKE_GROKBOT_CONNECT_MS'),
  agentOptionsMs: num('FAKE_AGENT_OPTIONS_MS'),
  staticDir: process.env.FAKE_STATIC || undefined,
  requireSignIn: process.env.FAKE_SIGN_IN === '1',
  log: quiet ? () => {} : (line) => console.log(`[fake-hub] ${line}`),
}).catch((err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${num('PORT') ?? 4317} is in use. Is the real hub running? Set PORT to use another.`);
  else console.error(err);
  process.exit(1);
});

console.log(`[fake-hub] listening on ${server.url} (REST /api, live /ws, test controls /__fake)`);
if (server.hub.opts.requireSignIn) {
  // Like the real hub opening the browser. Each link works once, for 5 minutes; POST /__fake/sign-in-link makes another.
  console.log(`[fake-hub] sign in (Vite dev): ${server.signInLink('http://127.0.0.1:5173')}`);
  console.log(`[fake-hub] sign in (this server): ${server.signInLink()}`);
  console.log('[fake-hub] an expired link, to see the failure: /#signin=expired-sign-in-link');
}

const stop = () => {
  void server.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
