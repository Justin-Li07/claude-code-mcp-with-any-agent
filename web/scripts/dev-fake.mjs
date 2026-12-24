// `npm run dev:fake`: the fake hub and the Vite dev server together.
// The fake hub listens on 127.0.0.1:$PORT (default 4317) and Vite proxies /api and /ws to it.
// Ctrl+C stops both. If either exits, the other is stopped too.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const port = process.env.PORT || '4317';

function bin(pkg, rel) {
  return join(dirname(require.resolve(`${pkg}/package.json`)), rel);
}

const children = [];
let stopping = false;

function run(name, args, env) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.log(`[dev:fake] ${name} exited (${signal ?? code}); stopping the rest`);
      stopAll(code ?? 1);
    }
  });
  children.push(child);
  return child;
}

function stopAll(code = 0) {
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 300).unref();
}

run('fake hub', [bin('tsx', 'dist/cli.mjs'), 'fake-server/main.ts'], { PORT: port });
run('vite', [bin('vite', 'bin/vite.js')], { HUB_URL: `http://127.0.0.1:${port}` });

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
