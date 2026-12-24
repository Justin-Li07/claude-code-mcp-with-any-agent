import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeServer, type FakeServer } from '../fake-server/server';

describe('fake hub serving the built app', () => {
  let dir: string;
  let server: FakeServer;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tessera-dist-'));
    await mkdir(join(dir, 'assets'));
    await writeFile(join(dir, 'index.html'), '<!doctype html><script src="./assets/app.js"></script>');
    await writeFile(join(dir, 'assets', 'app.js'), 'console.log(1)');
    server = await startFakeServer({ port: 0, staticDir: dir, log: () => {}, seed: false });
  });
  afterAll(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves index.html and assets with types, and still answers /api', async () => {
    const index = await fetch(server.url + '/');
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toContain('text/html');
    const js = await fetch(server.url + '/assets/app.js');
    expect(js.headers.get('content-type')).toContain('javascript');
    const health = await fetch(server.url + '/api/health');
    expect(health.status).toBe(200);
  });

  it('never serves files outside the folder', async () => {
    const res = await fetch(server.url + '/..%2f..%2fpackage.json');
    expect(res.status).toBe(404);
  });
});
