// Stands in for the hub in ngrok-process.test.ts: starts the fake ngrok and waits to be killed.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { startNgrok } from '../../src/grokbot/ngrok.js';

const [how, fake, api, argvFile] = process.argv.slice(2) as [string, string, string, string];
const pre = [fake, `--api-port=${api}`, '--host=fake.example.test', `--argv-file=${argvFile}`];
if (how === 'kept') await startNgrok({ file: process.execPath, pre, detached: true }, 1, 20_000);
else {
  spawn(process.execPath, [...pre, 'http', '127.0.0.1:1'], { stdio: 'ignore', windowsHide: true, detached: true });
  while (!existsSync(argvFile)) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 500));
}
console.log('ready');
setInterval(() => {}, 1000);
