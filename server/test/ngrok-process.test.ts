// The ngrok the hub starts ends with the hub, and a leftover is stopped only when it is provably
// the hub's own. A fake ngrok only: no tunnel, no real ngrok, no port of the app.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROBE_HEADER } from '../src/grokbot/gateway.js';
import { identify, stopLeftover, type NgrokRecord } from '../src/grokbot/ngrok-process.js';
import type { GrokBotConnection } from '../src/types.js';
import { startTestApp, until } from './helpers.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FAKE = path.join(FIXTURES, 'fake-ngrok.mjs');

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const mine: number[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const pid of mine.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
/** A program of this test that runs until it is stopped. */
async function sleeper(): Promise<ChildProcess & { pid: number }> {
  const c = spawn(process.execPath, [FAKE, '--mode=hang'], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => c.once('spawn', r));
  mine.push(c.pid!);
  return c as ChildProcess & { pid: number };
}

describe('ngrok ends with the hub', () => {
  it.each([
    ['under the keeper', 'kept', false],
    ['without it, as before', 'direct', true],
  ])('when the hub process is killed, %s', async (_name, how, survives) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hub-ngrok-'));
    dirs.push(dir);
    const argvFile = path.join(dir, 'argv.json');
    // A process that starts ngrok as the hub does. The fake leaves the hub's job, like the Store's ngrok.
    const hub = spawn(process.execPath, ['--import', 'tsx', path.join(FIXTURES, 'ngrok-parent.ts'), how, FAKE, String(await freePort()), argvFile], {
      cwd: path.join(FIXTURES, '..', '..'),
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    mine.push(hub.pid!);
    let out = '';
    hub.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    await until(() => out.includes('ready'), 30_000);
    const { pid } = JSON.parse(readFileSync(argvFile, 'utf8')) as { pid: number };
    mine.push(pid);
    expect(alive(pid)).toBe(true);
    hub.kill('SIGKILL'); // this process only, with no chance to clean up
    await until(() => !alive(hub.pid!));
    if (survives) {
      await new Promise((r) => setTimeout(r, 1500));
      expect(alive(pid)).toBe(true);
    } else await until(() => !alive(pid), 10_000);
  });
});

describe('a leftover at the next start', () => {
  it('is stopped only when number, start time and command line match and its hub is gone', async () => {
    const [ngrok, otherHub] = [await sleeper(), await sleeper()];
    const ids = (await identify([ngrok.pid, otherHub.pid, process.pid]))!;
    const [n, h, me] = [ngrok.pid, otherHub.pid, process.pid].map((pid) => ids.find((x) => x.pid === pid)!);
    expect(n!.command).toContain('fake-ngrok.mjs');
    const gone = { ...h!, started: '2020-01-01T00:00:00.0000000Z' }; // that number is now another program
    const results = await Promise.all(
      (
        [
          [{ ngrok: n!, hub: h! }, 'in_use'], // the hub that started it still runs
          [{ ngrok: { ...n!, started: gone.started }, hub: gone }, 'gone'],
          [{ ngrok: { ...n!, command: 'ngrok http 127.0.0.1:1' }, hub: gone }, 'gone'],
          [{ ngrok: { ...n!, command: '' }, hub: gone }, 'gone'],
          [{ ngrok: { ...n!, pid: 999_999_999 }, hub: gone }, 'gone'],
        ] as [NgrokRecord, string][]
      ).map(async ([r, want]) => [await stopLeftover(r), want]),
    );
    for (const [got, want] of results) expect(got).toBe(want);
    expect(alive(ngrok.pid)).toBe(true);
    expect(await stopLeftover({ ngrok: n!, hub: me! })).toBe('stopped');
    await until(() => !alive(ngrok.pid));
    expect(alive(otherHub.pid)).toBe(true);
  });

  it('the app records its ngrok, stops a recorded leftover when it starts, and leaves another ngrok alone', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hub-ngrok-data-'));
    dirs.push(dataDir);
    const argvFile = path.join(dataDir, 'argv.json');
    const [port, api] = [await freePort(), await freePort()];
    const grokConnection = {
      port,
      apiPorts: [],
      ngrok: { file: process.execPath, pre: [FAKE, `--api-port=${api}`, '--host=fake.example.test', `--argv-file=${argvFile}`] },
      // The public address, answered by the gateway itself.
      selfCheck: (host: string, nonce: string) =>
        new Promise<void>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { host, 'content-type': 'application/json', [PROBE_HEADER]: nonce } }, (res) => {
            res.resume();
            res.on('end', () => resolve());
          });
          req.on('error', reject);
          req.end('{}');
        }),
      startTimeoutMs: 15_000,
    };
    const t = await startTestApp({ dataDir, grokConnection });
    const record = () => JSON.parse(t.app.store.getMeta('grokbot_ngrok_process') ?? 'null') as NgrokRecord | null;
    const turned = t.api<GrokBotConnection>('POST', '/api/grokbot/connection/on', {});
    const r = await until(record, 30_000);
    const { pid } = JSON.parse(readFileSync(argvFile, 'utf8')) as { pid: number };
    mine.push(pid);
    expect(r).toMatchObject({ ngrok: { pid }, hub: { pid: process.pid } });
    await turned;
    await t.api('POST', '/api/grokbot/connection/off');
    expect(alive(pid)).toBe(false); // gone when the call returns
    expect(record()).toBe(null);

    // A hub that was killed together with the keeper left its ngrok running.
    const [left, other] = [await sleeper(), await sleeper()];
    const n = (await identify([left.pid]))![0]!;
    t.app.store.setMeta('grokbot_ngrok_process', JSON.stringify({ ngrok: n, hub: { ...r.hub, pid: 999_999_998 } }));
    await t.close();
    const t2 = await startTestApp({ dataDir, grokConnection });
    await until(() => !alive(left.pid));
    expect(alive(other.pid)).toBe(true);
    expect(t2.app.store.getMeta('grokbot_ngrok_process')).toBe('null');
    await t2.close();
    expect(existsSync(dataDir)).toBe(true);
  });
});
