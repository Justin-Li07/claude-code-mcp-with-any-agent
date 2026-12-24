// `npm run serve:fake`: build, then serve web/dist and the fake hub from one address
// (http://127.0.0.1:4317 by default), as the real hub does in production.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const tsx = join(dirname(require.resolve('tsx/package.json')), 'dist/cli.mjs');
const child = spawn(process.execPath, [tsx, 'fake-server/main.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, FAKE_STATIC: join(root, 'dist') },
});
child.on('exit', (code) => process.exit(code ?? 0));
process.on('SIGINT', () => child.kill());
process.on('SIGTERM', () => child.kill());
