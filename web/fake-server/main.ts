// Run the fake hub alone: `npm run fake-server`.
// Environment: PORT (default 4317), FAKE_CHUNK_MS, FAKE_SLOW_MS, FAKE_GROKBOT_DELAY_MS,
// FAKE_GROKBOT_TIMEOUT_MS, FAKE_MOCK_AGENTS (default 1), FAKE_GATEWAY (default 1), FAKE_QUIET=1,
// FAKE_STATIC=<folder> to serve a built app (e.g. dist) from the hub's own address.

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

const quiet = process.env.FAKE_QUIET === '1';
const server = await startFakeServer({
  port: num('PORT') ?? 4317,
  chunkMs: num('FAKE_CHUNK_MS'),
  slowMs: num('FAKE_SLOW_MS'),
  grokbotDelayMs: num('FAKE_GROKBOT_DELAY_MS'),
  grokbotTimeoutMs: num('FAKE_GROKBOT_TIMEOUT_MS'),
  mockAgents: process.env.FAKE_MOCK_AGENTS !== '0',
  gatewayOn: process.env.FAKE_GATEWAY !== '0',
  staticDir: process.env.FAKE_STATIC || undefined,
  log: quiet ? () => {} : (line) => console.log(`[fake-hub] ${line}`),
}).catch((err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${num('PORT') ?? 4317} is in use. Is the real hub running? Set PORT to use another.`);
  else console.error(err);
  process.exit(1);
});

console.log(`[fake-hub] listening on ${server.url} (REST /api, live /ws, test controls /__fake)`);

const stop = () => {
  void server.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
