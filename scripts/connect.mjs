#!/usr/bin/env node
// Registers the hub's stdio MCP server with Claude Code and Codex, using each
// app's own "mcp add" command. Asks before each change, skips apps that are
// not installed, never adds a second entry, and says how to undo it.
// Uses only Node built-ins. Run it with "Connect my apps.cmd" or "node scripts/connect.mjs".

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STDIO = path.join(ROOT, 'server', 'dist', 'mcp-stdio.js');
const NAME = 'agent-hub';
const PORT = process.env.PORT && process.env.PORT !== '4317' ? process.env.PORT : null;
const isWindows = process.platform === 'win32';

class ConnectError extends Error {}

/** Asks questions one line at a time. Lines typed early are kept; end of input counts as no. */
function createAsker() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const lines = [];
  const waiting = [];
  let closed = false;
  rl.on('line', (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
  rl.on('close', () => {
    closed = true;
    while (waiting.length) waiting.shift()('');
  });
  return {
    ask(prompt) {
      process.stdout.write(prompt);
      if (lines.length) {
        const line = lines.shift();
        process.stdout.write(`${line}\n`);
        return Promise.resolve(line);
      }
      if (closed) {
        process.stdout.write('\n');
        return Promise.resolve('');
      }
      return new Promise((resolve) => waiting.push(resolve));
    },
    close: () => rl.close(),
  };
}

/** Finds a command on PATH, the way the shell would. */
function findOnPath(command) {
  const exts = isWindows ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir.replace(/^"|"$/g, ''), command + ext.toLowerCase());
      if (existsSync(full)) return full;
      const upper = path.join(dir.replace(/^"|"$/g, ''), command + ext);
      if (existsSync(upper)) return upper;
    }
  }
  return null;
}

/**
 * How to run an app without a shell. On Windows, npm's .cmd launchers are
 * unwrapped to "node <script>", so no path is ever parsed by cmd.exe.
 */
function resolveApp(command) {
  const found = findOnPath(command);
  if (!found) return null;
  if (!isWindows || /\.exe$/i.test(found)) return { file: found, pre: [], shown: found };
  if (/\.cmd$/i.test(found)) {
    const text = readFileSync(found, 'utf8');
    const match = /"%dp0%\\([^"]+\.js)"/i.exec(text);
    if (match) {
      const script = path.join(path.dirname(found), match[1]);
      const localNode = path.join(path.dirname(found), 'node.exe');
      if (existsSync(script)) return { file: existsSync(localNode) ? localNode : process.execPath, pre: [script], shown: found };
    }
  }
  return { unsupported: found };
}

function run(app, args) {
  const result = spawnSync(app.file, [...app.pre, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  return { code: result.status ?? 1, out: `${result.stdout || ''}${result.stderr || ''}`.trim(), error: result.error };
}

const APPS = [
  {
    label: 'Claude Code',
    command: 'claude',
    where: 'your Claude Code user settings (.claude.json in your home folder), so it works in every folder',
    exists: (app) => run(app, ['mcp', 'get', NAME]).code === 0,
    addArgs: () => ['mcp', 'add', '--scope', 'user', ...(PORT ? ['-e', `PORT=${PORT}`] : []), NAME, '--', process.execPath, STDIO],
    undo: `claude mcp remove ${NAME} --scope user`,
  },
  {
    label: 'Codex',
    command: 'codex',
    where: 'your Codex settings (config.toml in the .codex folder in your home folder)',
    exists: (app) => run(app, ['mcp', 'get', NAME, '--json']).code === 0,
    addArgs: () => ['mcp', 'add', ...(PORT ? ['--env', `PORT=${PORT}`] : []), NAME, '--', process.execPath, STDIO],
    undo: `codex mcp remove ${NAME}`,
  },
];

async function main() {
  console.log('Connect my apps');
  console.log('This lets Claude Code and Codex read and post in the hub\'s rooms, through the');
  console.log(`hub's MCP server ("${NAME}"). It changes nothing without asking you first.\n`);

  if (!existsSync(STDIO)) {
    throw new ConnectError('The hub has not been built yet. Double-click "Start app.cmd" once, then run this again.');
  }

  const asker = createAsker();
  const summary = [];
  try {
    for (const spec of APPS) {
      console.log(`--- ${spec.label} ---`);
      const app = resolveApp(spec.command);
      if (!app) {
        console.log(`${spec.label} is not installed on this computer. Skipping it.\n`);
        summary.push(`${spec.label}: not installed, skipped`);
        continue;
      }
      if (app.unsupported) {
        console.log(`${spec.label} was found at ${app.unsupported}, but it is started in a way this script cannot run safely. Skipping it.\n`);
        summary.push(`${spec.label}: skipped (unusual install)`);
        continue;
      }
      if (spec.exists(app)) {
        console.log(`${spec.label} already has a server named "${NAME}". Leaving it as it is.`);
        console.log(`(To replace it, run: ${spec.undo}  then run this again.)\n`);
        summary.push(`${spec.label}: already connected, unchanged`);
        continue;
      }
      const args = spec.addArgs();
      console.log(`This will add the server "${NAME}" to ${spec.where}.`);
      console.log(`Command: ${spec.command} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
      const answer = (await asker.ask('Add it? Type y for yes, anything else to skip: ')).trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        console.log('Skipped.\n');
        summary.push(`${spec.label}: skipped by you`);
        continue;
      }
      const result = run(app, args);
      if (result.code !== 0) {
        console.log(`${spec.label} could not add it:${result.error ? ` ${result.error.message}` : ''}\n${result.out}\n`);
        summary.push(`${spec.label}: FAILED (see above)`);
        process.exitCode = 1;
        continue;
      }
      console.log(`Added. To undo it later, run: ${spec.undo}\n`);
      summary.push(`${spec.label}: connected (undo: ${spec.undo})`);
    }
  } finally {
    asker.close();
  }

  console.log('Summary');
  for (const line of summary) console.log(`  ${line}`);
  console.log('\nThe hub must be running (Start app.cmd) when Claude Code or Codex uses it.');
}

main().catch((error) => {
  console.error(`\nCould not finish: ${error instanceof ConnectError ? error.message : error?.stack || error}`);
  process.exitCode = 1;
});
