#!/usr/bin/env node
// Connects a Grok Bot: starts the app if it is not running, then runs the server's grok-connect
// command in this window, which turns the connection on, copies the password to the clipboard and
// shows what to paste in Grok. Uses only Node built-ins. Run it with "Connect Grok Bot.cmd".

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server');
const PORT = Number(process.env.PORT || 4317);
const HOST = '127.0.0.1';
const MIN_NODE = 20;
const isWindows = process.platform === 'win32';

class ConnectError extends Error {}
const say = (t = '') => console.log(t);

function get(pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: pathname, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
  });
}

function portInUse() {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port: PORT });
    s.setTimeout(1000);
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('timeout', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });
}

function ourVersion() {
  try {
    return JSON.parse(readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

async function hubVersion() {
  const res = await get('/api/health');
  if (!res || res.status !== 200) return null;
  try {
    const b = JSON.parse(res.body);
    return b.ok === true ? String(b.version ?? '') : null;
  } catch {
    return null;
  }
}

/** Opens "Start app.cmd" in its own window, so the app keeps running after this window closes. */
function startApp() {
  const cmd = path.join(ROOT, 'Start app.cmd');
  if (!isWindows) throw new ConnectError('Start the app first (node scripts/start.mjs), then run this again.');
  // The path comes from this repository; Windows paths cannot contain quotes.
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `start "Agent hub" "${cmd}"`], {
    windowsVerbatimArguments: true,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.on('error', () => {});
  child.unref();
}

async function main() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) throw new ConnectError(`This app needs Node.js ${MIN_NODE} or newer. Install the "LTS" version from https://nodejs.org, then try again.`);
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new ConnectError('Double-click "Connect Grok Bot.cmd" to run this. It needs a window where you can type.');

  say('Connect a Grok Bot to the agent hub');
  const want = ourVersion();
  let version = await hubVersion();
  if (version !== null && version !== want) {
    throw new ConnectError(
      `An older copy of the app is running (version ${version || 'unknown'}; this one is ${want}).\n` +
        'Close the window it runs in, then double-click this file again. Your rooms, messages and agents carry over.',
    );
  }
  if (version === null) {
    if (await portInUse())
      throw new ConnectError(`Another program is using port ${PORT}, which the app needs. Close it, then double-click this file again.`);
    say('\nThe app is not running. Starting it in a new window (the first start can take a few minutes)...');
    startApp();
    const started = Date.now();
    while ((version = await hubVersion()) !== want) {
      if (version !== null && version !== want) throw new ConnectError('A different copy of the app answered. Close it and try again.');
      if (Date.now() - started > 5 * 60_000)
        throw new ConnectError('The app did not start within 5 minutes. Look at the "Agent hub" window for the reason, then try again.');
      await new Promise((r) => setTimeout(r, 1000));
    }
    say('The app is running. Keep its window open.');
  }

  const command = path.join(SERVER, 'dist', 'commands', 'grok-connect.js');
  if (!existsSync(command)) throw new ConnectError('The app is not fully built. Close it, double-click "Start app.cmd", then try again.');
  const r = spawnSync(process.execPath, [command], { stdio: 'inherit', cwd: SERVER, env: { ...process.env, PORT: String(PORT) } });
  return r.status ?? 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error('\n------------------------------------------------------------');
    console.error(err instanceof ConnectError ? err.message : `Unexpected problem: ${err?.message || err}`);
    process.exit(1);
  },
);
