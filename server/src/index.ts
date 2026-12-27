#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createApp, SERVER_ROOT } from './app.js';
import { openBrowser, signInUrl } from './auth.js';
import { localWebhooksAllowed } from './webhook-url.js';

// Programs are never looked up in the current folder, for the hub's own child processes too.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

const port = process.env.PORT ? Number(process.env.PORT) : 4317;
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('PORT must be a port number');
  process.exit(1);
}
const dataDir = process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(SERVER_ROOT, 'data');

const allowLocalWebhooks = localWebhooksAllowed(process.env);
const app = await createApp({ port, dataDir, mockAgents: process.env.MOCK_AGENTS === '1', allowUnsafeWebhooks: allowLocalWebhooks });
if (allowLocalWebhooks)
  console.warn('WARNING: TEST_ALLOW_LOCAL_WEBHOOKS=1 and MOCK_AGENTS=1: Grok Bot webhooks at http://127.0.0.1:<port> are accepted. Use this for tests only.');
else if (process.env.TEST_ALLOW_LOCAL_WEBHOOKS === '1')
  console.warn('TEST_ALLOW_LOCAL_WEBHOOKS=1 is ignored without MOCK_AGENTS=1.');
if (app.store.backupPath) console.log(`The database was upgraded. A copy from before the upgrade is at ${app.store.backupPath}`);
console.log(`Agent hub listening on http://127.0.0.1:${app.port}`);
if (existsSync(path.join(SERVER_ROOT, '..', 'web', 'dist', 'index.html')) || process.env.WEB_DIST) console.log(`Web app: http://127.0.0.1:${app.port}/`);
console.log(`MCP (Streamable HTTP): http://127.0.0.1:${app.port}/mcp`);
if (app.gateway) console.log(`Grok Bot gateway listening on http://127.0.0.1:${app.gateway.port}/mcp`);
// Sign the owner's browser in with a single-use code. The code is never printed, so a program
// that started the hub cannot read it from the console.
if (process.env.HUB_NO_BROWSER !== '1') {
  openBrowser(signInUrl(app.port, app.auth.newSignInCode()));
  console.log('A sign-in page was opened in your browser. If it did not open, run `npm run sign-in-link`.');
}
if (app.auth.problem) console.log(app.auth.problem);
for (const a of app.hub.listAgents()) {
  const model = a.model ?? app.hub.providerModel(a.provider);
  console.log(`  @${a.id} (${a.provider}): ${a.status}${model ? ` [model ${model}${a.model ? '' : ', default'}]` : ''}${a.statusReason ? ' - ' + a.statusReason : ''}`);
}

// Re-check which CLIs are installed and signed in every few minutes.
const timer = setInterval(() => void app.hub.detect(), 5 * 60_000);
timer.unref();

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  void app.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
