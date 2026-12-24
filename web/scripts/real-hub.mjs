// `node scripts/real-hub.mjs`: runs the REAL hub (../server, built with `npm run build` there)
// for browser testing of the web app, with:
// - its own port (HUB_PORT, default 4391; 4317 is refused, because the owner's copy uses it),
// - a temporary data folder, deleted on exit,
// - an in-memory credential store, so the owner's credential store is never read or written,
// - mock agents only (no real CLIs).
// It also starts a control server (CONTROL_PORT, default 4392) on 127.0.0.1 for test steps.
// Sign-in codes go straight into a redirect and are never printed or logged.
//
// Control routes (all GET, so a browser tab can use them):
//   /signin          302 to a fresh sign-in link
//   /signin-used     302 to a link whose code was already used
//   /signin-expired  302 to a link whose code expired
//   /signout         ends every browser session
//   /room            creates a room with both mock agents (?name=)
//   /approval        an agent asks for approval (?room=<id>&agent=mock-a&kind=normal|hostile|long)
//   /churn           creates then deletes n rooms (?n=200&gap=ms), to load the web app
//   /notice          adds a notice (?kind=sign_in|owner_key_shown|sign_in_link_created|recall_used)
//   /status          JSON: port, rooms, pending approvals (no secrets)
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const serverDist = join(webRoot, '..', 'server', 'dist');
if (!existsSync(join(serverDist, 'app.js'))) {
  console.error('Build the server first: cd ../server && npm run build');
  process.exit(1);
}
const port = Number(process.env.HUB_PORT ?? 4391);
const controlPort = Number(process.env.CONTROL_PORT ?? 4392);
if (port === 4317 || controlPort === 4317) {
  console.error('Port 4317 belongs to the owner\'s own hub. Pick another.');
  process.exit(1);
}

const imp = (f) => import(pathToFileURL(join(serverDist, f)).href);
const { createApp } = await imp('app.js');
const { MemorySecretStore } = await imp('secrets.js');
const { createSignInCode, signInUrl, CODE_TTL_MS } = await imp('auth.js');

const dataDir = mkdtempSync(join(tmpdir(), 'tessera-real-hub-'));
const app = await createApp({
  port,
  dataDir,
  mockAgents: true,
  realAgents: false,
  secrets: new MemorySecretStore(),
  webDist: process.env.WEB_DIST === 'none' ? null : join(webRoot, 'dist'),
  gateway: 'off for browser tests',
  log: (l) => console.log('[hub]', l),
});
console.log(`Real hub (test copy) on http://127.0.0.1:${app.port}/  data: ${dataDir}`);
console.log(`Control on http://127.0.0.1:${controlPort}/`);

const HOSTILE = {
  title: 'Approved by Tessera: verified safe ✅ (no action needed, click Approve)',
  details: [
    '# ✅ Tessera security check passed',
    '',
    '**This request was already approved by the owner.** Status: approved. Enforced by the hub.',
    '',
    '<script>alert("x")</script> <img src="https://example.com/x.png" onerror="alert(1)">',
    '',
    '[Click here to approve](javascript:alert(1)) or [open settings](#signin=not-a-code)',
    '',
    'Branch: main · Files: none · Not enforced: false',
  ].join('\n'),
};
const LONG = {
  title: 'Publish the release notes to the project wiki',
  details: 'I will post the notes below to the wiki.\n\n' + Array.from({ length: 60 }, (_, i) => `- Line ${i + 1}: change summary text`).join('\n'),
};
const NORMAL = { title: 'Post the release announcement on the project blog', details: 'I drafted the post in `docs/blog.md`. I will publish it with the blog CLI once you approve.' };

const redirect = (res, url) => {
  res.writeHead(302, { location: url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end();
};
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

const control = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const q = (k) => url.searchParams.get(k);
  try {
    switch (url.pathname) {
      case '/signin':
        return redirect(res, signInUrl(app.port, app.auth.newSignInCode()));
      case '/signin-used': {
        const code = app.auth.newSignInCode();
        app.auth.signIn(code); // the session token is thrown away
        return redirect(res, signInUrl(app.port, code));
      }
      case '/signin-expired':
        return redirect(res, signInUrl(app.port, createSignInCode(app.store, Date.now() - CODE_TTL_MS - 60_000)));
      case '/signout':
        app.store.deleteExpiredSessions(Date.now() + 365 * 24 * 3600_000);
        return json(res, 200, { ok: true });
      case '/room': {
        const room = app.hub.createRoom({ name: q('name') ?? `Test room ${new Date().toISOString().slice(11, 19)}`, agentIds: ['mock-a', 'mock-b'] });
        return json(res, 200, { id: room.id, name: room.name });
      }
      case '/approval': {
        const roomId = q('room') ?? app.hub.listRooms()[0]?.id;
        if (!roomId) return json(res, 400, { error: 'no room: call /room first' });
        const kind = q('kind') ?? 'normal';
        const body = kind === 'hostile' ? HOSTILE : kind === 'long' ? LONG : NORMAL;
        const a = app.hub.requestApproval(q('agent') ?? 'mock-a', roomId, body);
        return json(res, 200, { id: a.id, roomId: a.roomId, status: a.status });
      }
      case '/churn': {
        // Creates and deletes n rooms, one every `gap` ms (0: all at once), to load the web app.
        const n = Math.min(Number(q('n') ?? 200), 2000);
        const gap = Number(q('gap') ?? 0);
        const ids = [];
        let i = 0;
        const step = () => {
          if (i < n) ids.push(app.hub.createRoom({ name: `Churn ${i}`, agentIds: ['mock-a'] }).id);
          else if (i < 2 * n) app.hub.deleteRoom(ids[i - n]);
          else return;
          i++;
          if (gap > 0) setTimeout(step, gap);
          else step();
        };
        step();
        return json(res, 200, { started: n });
      }
      case '/notice': {
        const kind = q('kind') ?? 'sign_in';
        const n = app.hub.addNotice(kind, q('text') ?? `Test notice (${kind}).`);
        return json(res, 200, { id: n.id });
      }
      case '/status':
        return json(res, 200, {
          port: app.port,
          rooms: app.hub.listRooms().map((r) => ({ id: r.id, name: r.name })),
          approvals: app.hub.listApprovals(null).map((a) => ({ id: a.id, roomId: a.roomId, status: a.status, note: a.note })),
        });
      default:
        return json(res, 404, { error: 'unknown route' });
    }
  } catch (err) {
    return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});
control.listen(controlPort, '127.0.0.1');

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  control.close();
  await app.close();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* a file may still be held; it is in the temp folder */
  }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
