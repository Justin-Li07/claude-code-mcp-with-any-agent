#!/usr/bin/env node
// `npm run grok-connect`, and "Connect Grok Bot.cmd" in the repo root: turns on the Grok Bot
// connection of the running hub, copies the Authorization value to the clipboard and shows what to
// paste in Grok. It needs a person at an interactive window who types a word, so agents cannot use
// it. The password is never printed.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSignInCode } from '../auth.js';
import { newId, nowIso, Store } from '../db.js';
import { SERVER_ROOT } from '../app.js';
import type { GrokBotConnection } from '../types.js';
import { confirmAtTerminal } from './confirm.js';

export class Stop extends Error {}

export interface ConnectIo {
  port: number;
  dataDir: string;
  say: (line?: string) => void;
  /** Puts text on the clipboard; true when it worked. */
  copy: (text: string) => boolean;
}

async function call<T>(base: string, method: string, p: string, session: string | null, body?: unknown, timeoutMs = 15_000): Promise<{ status: number; body: T }> {
  let res: Response;
  try {
    res = await fetch(base + p, {
      method,
      headers: { ...(session ? { authorization: `Bearer ${session}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Stop('The app is not answering. Start it with "Start app.cmd" (or double-click this file again), then try again.');
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed as T };
}

export function copyToClipboard(text: string): boolean {
  if (process.platform !== 'win32') return false;
  // Through standard input, never the command line.
  const r = spawnSync('clip.exe', [], { input: text, windowsHide: true });
  return r.status === 0;
}

const EXTRA: Partial<Record<string, string[]>> = {
  ngrok_missing: [
    'How to fix it:',
    '  1. Open the Microsoft Store, search for "ngrok" and install it (or download it from https://ngrok.com/download).',
    '  2. Make a free account at https://ngrok.com and open "Your Authtoken" in its dashboard.',
    '  3. Copy the line that starts with "ngrok config add-authtoken", paste it in a Command Prompt and press Enter.',
    '  4. Double-click this file again.',
  ],
  ngrok_signed_out: [
    'How to fix it:',
    '  1. Sign in at https://ngrok.com (a free account is enough) and open "Your Authtoken"',
    '     (https://dashboard.ngrok.com/get-started/your-authtoken).',
    '  2. Copy the token and paste it in the app under Grok Bot connection.',
    '  3. Double-click this file again.',
  ],
  ngrok_busy: ['Close the other ngrok window (or stop the other program that uses ngrok), then double-click this file again.'],
  ngrok_inspecting: ['Close the ngrok window you opened yourself, then double-click this file again. The app starts ngrok for you.'],
  port_busy: [
    'Another program uses the Grok Bot port (4318 unless GATEWAY_PORT says otherwise).',
    'If another copy of this app is open, close its window. Then double-click this file again.',
  ],
  no_internet: ['Check that this computer is connected to the internet, then double-click this file again.'],
};

/**
 * Everything after the typed confirmation: signs in for a moment, turns the connection on, copies
 * the Authorization value and shows the steps. Throws Stop with plain words.
 */
export async function connectGrokBot(io: ConnectIo): Promise<void> {
  const { dataDir, say } = io;
  const base = `http://127.0.0.1:${io.port}`;
  // Sign in for a moment with a single-use code, as the browser does.
  const store = new Store(path.join(dataDir, 'hub.sqlite'));
  let code: string;
  try {
    code = createSignInCode(store);
  } finally {
    store.close();
  }
  const s = await call<{ sessionToken?: string }>(base, 'POST', '/api/session', null, { code });
  if (s.status !== 200 || !s.body?.sessionToken)
    throw new Stop('The app that is running did not accept this window. Close the app\'s window, start it again with "Start app.cmd", then try again.');
  const session = s.body.sessionToken;
  try {
    const first = await call<GrokBotConnection>(base, 'GET', '/api/grokbot/connection', session);
    if (first.status === 404)
      throw new Stop('The app that is running is an older version without this button. Close the window it runs in, then double-click this file again.');
    let c = first.body;
    if (c.setBy === 'environment') {
      say('\nThis app was started with GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST set by hand, so it uses those.');
      say('To let the app manage the connection instead, remove those two settings and restart the app.');
      if (c.state === 'failed') throw new Stop(c.error?.message ?? 'The connection is not working.');
    } else {
      say('\nTurning on the Grok Bot connection. This can take up to a minute...');
      const r = await call<GrokBotConnection>(base, 'POST', '/api/grokbot/connection/on', session, {}, 120_000);
      if (r.status !== 200) throw new Stop('The app could not turn the connection on.');
      c = r.body;
      if (c.state !== 'waiting' && c.state !== 'connected') {
        const lines = [c.error?.message ?? 'The connection could not be turned on.', ...(EXTRA[c.error?.code ?? ''] ?? [])];
        throw new Stop(lines.join('\n'));
      }
    }

    const h = await call<{ value?: string }>(base, 'GET', '/api/grokbot/connection/authorization', session);
    const copied = h.status === 200 && !!h.body?.value && io.copy(h.body.value);
    const store2 = new Store(path.join(dataDir, 'hub.sqlite'));
    try {
      store2.insertNotice({ id: newId('ntc'), kind: 'grokbot_connection', text: 'Connect Grok Bot.cmd turned on the Grok Bot connection and copied its password.', createdAt: nowIso() });
    } finally {
      store2.close();
    }

    say('\n============================================================');
    say(' The Grok Bot connection is on.');
    say('============================================================');
    if (c.serverUrlChanged) {
      say(`\n The address changed. In Grok, open Connect apps, edit the "Agent hub" connector,`);
      say(` and set its Server URL to:\n\n   ${c.serverUrl}\n`);
      say(' The password did not change.');
    } else {
      if (c.lastConnectedAt) say('\n A Grok Bot has connected before. If the "Agent hub" connector is still in Grok, you are done.');
      say('\n In Grok (the Grok Bot app or grok.com):');
      say('   1. Open  Connect apps');
      say('   2. Choose  Add a custom connector');
      say('   3. Name:        Agent hub');
      say('   4. Type:        Remote HTTPS');
      say(`   5. Server URL:  ${c.serverUrl}`);
      say('   6. Add a header. Header name:  Authorization');
      say(copied ? '      Header value: press Ctrl+V (it is already copied)' : '      Header value: open the app, Grok Bot connection, and press Copy');
      say('   7. Click  Add plugin.');
    }
    if (copied) say('\n The password is on your clipboard. Do not paste it anywhere except Grok.');
    say('\n Keep the app running. Grok Bots reach it only while the app is open.');
  } finally {
    await call(base, 'DELETE', '/api/session', session).catch(() => {});
  }
}

async function main(): Promise<void> {
  if (!(await confirmAtTerminal('turn on the Grok Bot connection: it opens a tunnel from the internet to the app\'s Grok Bot port (never the app itself), and copies the Grok Bot password to your clipboard', 'connect')))
    throw new Stop('Nothing was changed.');
  await connectGrokBot({
    port: process.env.PORT ? Number(process.env.PORT) : 4317,
    dataDir: process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(SERVER_ROOT, 'data'),
    say: (l = '') => console.log(l),
    copy: copyToClipboard,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().then(
  () => process.exit(0),
  (err) => {
    console.error('\n------------------------------------------------------------');
    console.error(err instanceof Stop ? err.message : 'Something went wrong. Close this window and try again.');
    process.exit(1);
  },
);
