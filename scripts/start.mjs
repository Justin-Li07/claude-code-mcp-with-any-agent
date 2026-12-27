#!/usr/bin/env node
// Starts the app: checks Node, installs and builds only what is needed,
// starts the server, waits until it answers, and opens the browser.
// Uses only Node built-ins. Run it with "Start app.cmd" or "node scripts/start.mjs".

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server');
const WEB = path.join(ROOT, 'web');
const PORT = Number(process.env.PORT || 4317);
const PREVIEW_PORT = 5173;
const HOST = '127.0.0.1';
const MIN_NODE = 20;
const isWindows = process.platform === 'win32';

/** Errors that the owner can act on. The message is shown as is. */
class StartError extends Error {}

const children = new Set();

function say(text = '') {
  console.log(text);
}

function step(text) {
  console.log(`\n> ${text}`);
}

// ---------------------------------------------------------------------------
// Node and npm

function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) {
    throw new StartError(
      `This app needs Node.js ${MIN_NODE} or newer, but this computer has Node.js ${process.versions.node}.\n` +
        'Install the current "LTS" version from https://nodejs.org, then start the app again.',
    );
  }
}

/** npm's own script, run with this Node, so no shell is involved. */
function npmCommand() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (c && c.endsWith('.js') && existsSync(c)) return { cmd: process.execPath, pre: [c] };
  }
  throw new StartError(
    'Could not find npm, which comes with Node.js. Reinstall Node.js from https://nodejs.org (keep "npm package manager" selected), then try again.',
  );
}

function runNpm(cwd, args, what) {
  const npm = npmCommand();
  const result = spawnSync(npm.cmd, [...npm.pre, ...args], { cwd, stdio: 'inherit', windowsHide: false });
  if (result.error) throw new StartError(`Could not run npm to ${what}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new StartError(
      `npm could not ${what} (exit code ${result.status}). The messages above say why.\n` +
        'Check your internet connection if it was installing, then start the app again.',
    );
  }
}

// ---------------------------------------------------------------------------
// Install and build only when needed

function hashFiles(base, entries) {
  const hash = createHash('sha256');
  hash.update(`node ${process.versions.modules}\n`);
  const walk = (p) => {
    if (!existsSync(p)) return;
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const name of readdirSync(p).sort()) {
        if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
        walk(path.join(p, name));
      }
    } else {
      hash.update(path.relative(base, p).replace(/\\/g, '/'));
      hash.update('\0');
      hash.update(readFileSync(p));
      hash.update('\0');
    }
  };
  for (const e of entries) walk(path.join(base, e));
  return hash.digest('hex');
}

function readStamp(file) {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function writeStamp(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value + '\n');
}

function ensureInstalled(dir, label) {
  if (!existsSync(path.join(dir, 'package.json'))) {
    throw new StartError(`The ${label} folder is missing (${dir}). Download the whole project again.`);
  }
  if (!existsSync(path.join(dir, 'package-lock.json'))) {
    throw new StartError(`${label}/package-lock.json is missing, so the exact packages cannot be installed. Download the whole project again.`);
  }
  const stampFile = path.join(dir, 'node_modules', '.start-install-stamp');
  const want = hashFiles(dir, ['package-lock.json']);
  if (readStamp(stampFile) === want) {
    say(`  ${label}: packages are up to date`);
    return;
  }
  step(`Installing packages for ${label} (only needed the first time or after an update)...`);
  runNpm(dir, ['ci', '--no-audit', '--no-fund', '--loglevel=error'], `install the ${label} packages`);
  writeStamp(stampFile, want);
}

function ensureBuilt(dir, label, inputs, output) {
  const stampFile = path.join(dir, 'node_modules', '.start-build-stamp');
  const want = hashFiles(dir, inputs);
  if (readStamp(stampFile) === want && existsSync(path.join(dir, output))) {
    say(`  ${label}: build is up to date`);
    return;
  }
  step(`Building ${label}...`);
  runNpm(dir, ['run', 'build', '--silent'], `build ${label}`);
  if (!existsSync(path.join(dir, output))) throw new StartError(`Building ${label} finished but ${output} is missing.`);
  writeStamp(stampFile, want);
}

// ---------------------------------------------------------------------------
// Ports and health

function get(port, pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: pathname, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
  });
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

function serverVersion() {
  try {
    return JSON.parse(readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** The version a hub on this port reports, or null if no hub answers there. */
async function hubVersion(port) {
  const res = await get(port, '/api/health');
  if (!res || res.status !== 200) return null;
  try {
    const body = JSON.parse(res.body);
    return body.ok === true ? String(body.version ?? '') : null;
  } catch {
    return null;
  }
}

/** True only for this project's own server, not a test hub or another copy. */
async function isOurServer(port) {
  const version = await hubVersion(port);
  return version !== null && version === serverVersion();
}

/** Best effort: the name of the program listening on a port (Windows only). */
function programOnPort(port) {
  if (!isWindows) return null;
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true }).stdout || '';
    const line = out.split(/\r?\n/).find((l) => new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(l));
    const pid = line?.trim().split(/\s+/).pop();
    if (!pid || !/^\d+$/.test(pid)) return null;
    const task = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout || '';
    const name = task.split(',')[0]?.replace(/"/g, '').trim();
    return name ? `${name} (process id ${pid})` : `process id ${pid}`;
  } catch {
    return null;
  }
}

async function servesInterface(port) {
  const res = await get(port, '/');
  return !!res && res.status === 200 && res.type.includes('text/html');
}

function openBrowser(url) {
  say(`\nOpening ${url} in your browser...`);
  const [cmd, args] = isWindows
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => say(`Could not open the browser. Open ${url} yourself.`));
    child.unref();
  } catch {
    say(`Could not open the browser. Open ${url} yourself.`);
  }
}

/**
 * For a hub that is already running: if the page says you are signed out, the server's own
 * sign-in-link command opens a new single-use link after you type the confirmation word here.
 * The code is never printed. Closing the window or pressing Enter skips it.
 */
function offerSignInLink() {
  const command = path.join(SERVER, 'dist', 'commands', 'sign-in-link.js');
  if (!existsSync(command) || !process.stdin.isTTY) return;
  say('\nIf the page says you are signed out, you can open a new sign-in link from here:');
  say('type the word  sign-in  below and press Enter. Otherwise just close this window.');
  spawnSync(process.execPath, [command], { cwd: SERVER, stdio: 'inherit', env: { ...process.env, PORT: String(PORT) } });
}

// ---------------------------------------------------------------------------
// Running processes

function startChild(label, args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  const prefix = (stream, out) => {
    let buffered = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buffered += d;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? '';
      for (const l of lines) out.write(`[${label}] ${l}\n`);
    });
  };
  prefix(child.stdout, process.stdout);
  prefix(child.stderr, process.stderr);
  child.on('exit', () => children.delete(child));
  return child;
}

function stopChildren() {
  for (const child of children) {
    if (child.exitCode !== null || child.pid === undefined) continue;
    try {
      if (isWindows) {
        // The whole tree at once. On Windows a kill() first would end only the child itself, and
        // taskkill could then no longer find the programs it started.
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // already gone
    }
  }
}

function waitForExitOrHealth(child, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let done = false;
    child.once('exit', (code) => {
      if (done) return;
      done = true;
      reject(new StartError(`The server stopped while starting (exit code ${code}). The lines marked [server] above say why.`));
    });
    const poll = async () => {
      if (done) return;
      if (await isOurServer(port)) {
        done = true;
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        done = true;
        reject(new StartError(`The server did not answer within ${Math.round(timeoutMs / 1000)} seconds. The lines marked [server] above may say why.`));
        return;
      }
      setTimeout(poll, 300);
    };
    void poll();
  });
}

// ---------------------------------------------------------------------------

async function main() {
  say('Agent hub: starting up');
  say(`Folder: ${ROOT}`);
  checkNode();

  const appUrl = `http://${HOST}:${PORT}`;
  if (await isOurServer(PORT)) {
    say('\nThe app is already running. Opening it in your browser.');
    say('(To restart it, close the window it is running in first.)');
    const serves = await servesInterface(PORT);
    openBrowser(serves ? appUrl : `http://${HOST}:${PREVIEW_PORT}`);
    // The page stays signed in while this app keeps running. If it shows "You are signed out"
    // (for example in another browser), the owner can ask for a new link here, with the same
    // typed word as npm run sign-in-link.
    if (serves) offerSignInLink();
    return 'already-running';
  }
  if (await portInUse(PORT)) {
    const other = await hubVersion(PORT);
    if (other !== null) {
      throw new StartError(
        `Port ${PORT} is already used by a different copy of the hub (version ${other || 'unknown'}; this one is ${serverVersion()}).\n` +
          'If it is the earlier version of this app, close the window it runs in, then start the app again; your rooms, messages and agents carry over.\n' +
          'Otherwise, such as for a test hub, close it the same way.',
      );
    }
    const who = programOnPort(PORT);
    throw new StartError(
      `Another program is already using port ${PORT}${who ? `: ${who}` : ''}.\n` +
        'Close that program and start the app again.',
    );
  }

  step('Checking packages and builds');
  ensureInstalled(SERVER, 'server');
  ensureInstalled(WEB, 'web');
  ensureBuilt(SERVER, 'server', ['src', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json'], path.join('dist', 'index.js'));
  ensureBuilt(WEB, 'web', ['src', 'public', 'index.html', 'package-lock.json', 'vite.config.ts', 'tsconfig.json', 'tsconfig.node.json'], path.join('dist', 'index.html'));

  step('Starting the server');
  const server = startChild('server', [path.join(SERVER, 'dist', 'index.js')], SERVER, { ...process.env, PORT: String(PORT) });
  await waitForExitOrHealth(server, PORT, 60_000);

  let url = appUrl;
  if (!(await servesInterface(PORT))) {
    // Older servers answer only /api and /mcp. Serve the built interface with
    // Vite's preview server, which forwards /api and /ws to the hub.
    if (await portInUse(PREVIEW_PORT)) {
      const who = programOnPort(PREVIEW_PORT);
      throw new StartError(`Another program is already using port ${PREVIEW_PORT}${who ? `: ${who}` : ''}. Close it and start the app again.`);
    }
    const vite = path.join(WEB, 'node_modules', 'vite', 'bin', 'vite.js');
    const preview = startChild('web', [vite, 'preview', '--host', HOST, '--port', String(PREVIEW_PORT), '--strictPort'], WEB, {
      ...process.env,
      HUB_URL: appUrl,
    });
    url = `http://${HOST}:${PREVIEW_PORT}`;
    const started = Date.now();
    while (!(await servesInterface(PREVIEW_PORT))) {
      if (preview.exitCode !== null) throw new StartError('The web interface stopped while starting. The lines marked [web] above say why.');
      if (Date.now() - started > 30_000) throw new StartError('The web interface did not start within 30 seconds.');
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  say('\n============================================================');
  say(` The app is running at ${url}`);
  say(' Keep this window open while you use it.');
  say(' Close this window (or press Ctrl+C) to stop the app.');
  say(' Stopping the app signs every browser out; the next start signs you in again by itself.');
  say('============================================================');
  // The server itself opens a single-use sign-in page when it serves the interface (see the
  // [server] lines), so a second, plain page would only show the sign-in screen.
  if (url !== appUrl || process.env.HUB_NO_BROWSER === '1') openBrowser(url);

  await new Promise((resolve) => server.once('exit', resolve));
  if (!stopping) throw new StartError('The server stopped unexpectedly. The lines marked [server] above say why.');
  return 'stopped';
}

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  say('\nStopping the app...');
  stopChildren();
  setTimeout(() => process.exit(code), 200);
}
// Ctrl+C, Ctrl+Break, and the window being closed (SIGHUP on Windows).
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => shutdown(0));
  } catch {
    // signal not supported on this platform
  }
}
process.on('exit', stopChildren);

main().then(
  (result) => {
    if (result === 'already-running') setTimeout(() => process.exit(0), 3000);
    else if (!stopping) process.exit(0);
  },
  (error) => {
    stopChildren();
    console.error('\n------------------------------------------------------------');
    console.error(' The app could not start.');
    console.error('------------------------------------------------------------');
    console.error(error instanceof StartError ? error.message : `Unexpected problem: ${error?.stack || error}`);
    setTimeout(() => process.exit(1), 100);
  },
);
