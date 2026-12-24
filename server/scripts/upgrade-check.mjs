#!/usr/bin/env node
// Upgrade check: a data folder made by version 1 must keep its rooms, messages, agents, tasks
// and stored webhook keys under this build, the database must be backed up before its structure
// changes, and the stdio MCP server that "Connect my apps.cmd" registers must work unchanged.
//
//   node scripts/upgrade-check.mjs [v1-commit ...]     (default: c41aad1 8bedff0)
//
// Build this server first (npm run build). Each old commit is checked out in a temporary Git
// worktree and built there. Every hub here uses a temporary data folder, ports 4471, 4472 and 4476 (it stops if one is in use),
// mock agents and a credential-store service named for this run only, whose entries are deleted
// at the end, so the owner's data, ports and stored keys are never touched.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SERVER, '..');
const commits = process.argv.slice(2).length ? process.argv.slice(2) : ['c41aad1', '8bedff0'];
const OLD_PORT = 4471;
const NEW_PORT = 4472;
const GATEWAY_PORT = 4476;
const SERVICE = `agent-hub-upgrade-check-${randomBytes(4).toString('hex')}`;
const tsc = path.join(SERVER, 'node_modules', 'typescript', 'bin', 'tsc');

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

function baseEnv(port, dataDir) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|XAI|GROK)_/i.test(k) || /^AGENT_HUB_/i.test(k)) delete env[k];
  return {
    ...env,
    PORT: String(port),
    HUB_DATA_DIR: dataDir,
    HUB_NO_BROWSER: '1',
    HUB_KEYRING_SERVICE: SERVICE,
    MOCK_AGENTS: '1',
    TEST_ALLOW_LOCAL_WEBHOOKS: '1',
    GATEWAY_TOKEN: 'upgrade-check-gateway-token-' + 'x'.repeat(20),
    GATEWAY_PUBLIC_HOST: `127.0.0.1:${GATEWAY_PORT}`,
    GATEWAY_PORT: String(GATEWAY_PORT),
  };
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function startHub(serverDir, port, dataDir) {
  for (const p of [port, GATEWAY_PORT]) if (!(await portFree(p))) throw new Error(`Port ${p} is in use by another program; stop it or change the ports at the top of this script.`);
  const child = spawn(process.execPath, [path.join(serverDir, 'dist', 'index.js')], { cwd: serverDir, env: baseEnv(port, dataDir), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`hub exited: ${log}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return { child, log: () => log };
    } catch {
      /* not yet */
    }
    if (Date.now() - started > 60_000) throw new Error(`hub did not start: ${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function stopHub(h) {
  if (h.child.exitCode !== null) return;
  const exited = new Promise((r) => h.child.once('exit', r));
  if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(h.child.pid), '/T', '/F'], { stdio: 'ignore' });
  else h.child.kill('SIGTERM');
  await exited;
}

function api(port, session) {
  return async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { ...(session ? { authorization: `Bearer ${session}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
}

async function idle(call, roomId) {
  for (let i = 0; i < 100; i++) {
    const msgs = await call('GET', `/api/rooms/${roomId}/messages`);
    const list = Array.isArray(msgs) ? msgs : msgs.messages;
    if (!list.some((m) => m.status === 'streaming')) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Everything the owner would miss, from the REST API. */
async function snapshot(call) {
  const agents = (await call('GET', '/api/agents')).map((a) => ({ id: a.id, name: a.name, provider: a.provider, model: a.model, instructions: a.instructions, webhookHost: a.webhookHost, hasWebhookKey: a.hasWebhookKey }));
  const rooms = await call('GET', '/api/rooms');
  const out = { agents, rooms: [] };
  for (const r of rooms) {
    const msgs = await call('GET', `/api/rooms/${r.id}/messages?limit=200`);
    const list = Array.isArray(msgs) ? msgs : msgs.messages;
    out.rooms.push({
      id: r.id, name: r.name, agentIds: r.agentIds, access: r.access, recall: r.recall, paused: r.paused, projectPath: r.projectPath,
      messages: list.map((m) => ({ id: m.id, author: m.author, text: m.text, status: m.status, replyTo: m.replyTo, createdAt: m.createdAt })),
      tasks: (await call('GET', `/api/rooms/${r.id}/tasks`)).map((t) => ({ id: t.id, title: t.title, status: t.status, assigneeId: t.assigneeId ?? null })),
      usage: await call('GET', `/api/rooms/${r.id}/usage`),
    });
  }
  return out;
}

async function keyring(account, action, value) {
  const { AsyncEntry } = await import(pathToUrl(path.join(SERVER, 'node_modules', '@napi-rs', 'keyring', 'index.js')));
  const e = new AsyncEntry(SERVICE, account);
  if (action === 'get') return (await e.getPassword().catch(() => null)) ?? null;
  if (action === 'set') return e.setPassword(value);
  return e.deleteCredential().catch(() => {});
}

function pathToUrl(p) {
  return new URL(`file:///${p.replace(/\\/g, '/')}`).href;
}

/** Signs a browser in the way the page does, with a code made by this build's own code. */
async function signIn(dataDir, port) {
  const { Store } = await import(pathToUrl(path.join(SERVER, 'dist', 'db.js')));
  const { createSignInCode } = await import(pathToUrl(path.join(SERVER, 'dist', 'auth.js')));
  const store = new Store(path.join(dataDir, 'hub.sqlite'));
  const code = createSignInCode(store);
  store.close();
  const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  if (r.status !== 200) throw new Error(`sign-in failed: ${r.status}`);
  return (await r.json()).sessionToken;
}

/** Runs the stdio server exactly as "Connect my apps.cmd" registers it: node <server>/dist/mcp-stdio.js. */
async function stdioListRooms(port) {
  const { Client } = await import(pathToUrl(path.join(SERVER, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'index.js')));
  const { StdioClientTransport } = await import(pathToUrl(path.join(SERVER, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'stdio.js')));
  const env = baseEnv(port, '');
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(SERVER, 'dist', 'mcp-stdio.js')], env: { PATH: env.PATH ?? '', SystemRoot: env.SystemRoot ?? '', PORT: String(port), HUB_KEYRING_SERVICE: SERVICE }, stderr: 'pipe' });
  const client = new Client({ name: 'upgrade-check', version: '1.0.0' });
  await client.connect(transport);
  try {
    const r = await client.callTool({ name: 'list_rooms', arguments: {} });
    return { isError: !!r.isError, text: r.content.map((c) => c.text).join('') };
  } finally {
    await client.close();
  }
}

async function checkCommit(commit) {
  console.log(`\n=== Version 1 at ${commit} ===`);
  const tmp = mkdtempSync(path.join(tmpdir(), 'hub-upgrade-'));
  const wt = path.join(tmp, 'v1');
  const dataDir = path.join(tmp, 'data');
  const webhookAccounts = [];
  execFileSync('git', ['-C', REPO, 'worktree', 'add', '--detach', wt, commit], { stdio: 'ignore' });
  try {
    const v1 = path.join(wt, 'server');
    // Same packages; the old build uses this run's credential-store service instead of agent-hub.
    execFileSync('cmd', ['/c', 'mklink', '/J', path.join(v1, 'node_modules'), path.join(SERVER, 'node_modules')], { stdio: 'ignore' });
    const secrets = path.join(v1, 'src', 'secrets.ts');
    writeFileSync(secrets, readFileSync(secrets, 'utf8').replace("SECRET_SERVICE = 'agent-hub'", `SECRET_SERVICE = '${SERVICE}'`));
    execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: v1, stdio: 'inherit' });

    // 1. Make a data folder with version 1.
    let hub = await startHub(v1, OLD_PORT, dataDir);
    let call = api(OLD_PORT);
    const custom = await call('POST', '/api/agents', { name: 'Researcher', provider: 'claude', instructions: 'Find sources.' });
    const bot = await call('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'http://127.0.0.1:9/hook', webhookKey: 'webhook-key-from-v1' });
    webhookAccounts.push(bot.id);
    const room = await call('POST', '/api/rooms', { name: 'Plans', agentIds: ['mock-a', 'mock-b', custom.id, bot.id] });
    const other = await call('POST', '/api/rooms', { name: 'Other', agentIds: ['mock-a'], access: 'edit', recall: false });
    await call('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-a [mock:say first reply] hello' });
    await idle(call, room.id);
    await call('POST', `/api/rooms/${other.id}/messages`, { text: 'no mention here' });
    await idle(call, other.id);
    await call('POST', `/api/rooms/${room.id}/tasks`, { title: 'Write the plan' });
    const before = await snapshot(call);
    await stopHub(hub);
    check((await keyring(bot.id, 'get')) === 'webhook-key-from-v1', 'version 1 stored the webhook key');

    // 2. Start this build on the same folder.
    hub = await startHub(SERVER, NEW_PORT, dataDir);
    const backups = readdirSync(dataDir).filter((f) => /^hub\.sqlite\.before-schema-2-.*\.bak$/.test(f));
    check(backups.length === 1, `the database was backed up before the upgrade (${backups[0] ?? 'none'})`);
    check(/The database was upgraded\. A copy from before the upgrade is at /.test(hub.log()), 'the console says where the backup is');
    const session = await signIn(dataDir, NEW_PORT);
    call = api(NEW_PORT, session);
    const after = await snapshot(call);
    check(JSON.stringify(after) === JSON.stringify(before), `rooms, messages, agents, tasks and usage are unchanged (${before.rooms.length} rooms, ${before.rooms.reduce((n, r) => n + r.messages.length, 0)} messages, ${before.agents.length} agents)`);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      writeFileSync(path.join(tmp, 'before.json'), JSON.stringify(before, null, 2));
      writeFileSync(path.join(tmp, 'after.json'), JSON.stringify(after, null, 2));
      console.log(`     compare ${tmp}\\before.json and after.json`);
    }
    const rooms = await call('GET', '/api/rooms');
    check(rooms.every((r) => r.webAccess === true && r.shareToGitHub === false && r.team === null), 'old rooms get webAccess on, sharing off and no team');
    check(after.agents.find((a) => a.id === bot.id)?.hasWebhookKey === true && (await keyring(bot.id, 'get')) === 'webhook-key-from-v1', 'the Grok Bot still has its webhook key');
    const ownerKey = await keyring('__owner_key__', 'get');
    check(!!ownerKey && ownerKey.length >= 32, 'an owner key was created in the credential store');
    // New features work on the old data.
    const note = await call('PATCH', `/api/rooms/${room.id}`, { webAccess: false });
    check(note.webAccess === false, 'an old room can change webAccess');
    // 3. The stdio server registered by "Connect my apps.cmd" works without being added again.
    const listed = await stdioListRooms(NEW_PORT);
    check(!listed.isError && listed.text.includes(room.id), 'the stdio MCP server (as Connect my apps registers it) lists the rooms with the stored owner key');
    await stopHub(hub);

    // 4. Restarting does not back up again, and the old build can still open the database.
    hub = await startHub(SERVER, NEW_PORT, dataDir);
    await stopHub(hub);
    check(readdirSync(dataDir).filter((f) => f.endsWith('.bak')).length === 1, 'a second start makes no second backup');
    hub = await startHub(v1, OLD_PORT, dataDir);
    const back = await snapshot(api(OLD_PORT));
    await stopHub(hub);
    check(back.rooms.length === before.rooms.length && back.rooms[0].messages.length === before.rooms[0].messages.length, 'version 1 still opens the upgraded database (going back works)');
    // 5. The backup is the version 1 database.
    const { default: Database } = await import(pathToUrl(path.join(SERVER, 'node_modules', 'better-sqlite3', 'lib', 'index.js')));
    const db = new Database(path.join(dataDir, backups[0]), { readonly: true });
    const v = db.pragma('user_version', { simple: true });
    const n = db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const hasNotes = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'notes'").get();
    db.close();
    check(v === 0 && !hasNotes && n === before.rooms.reduce((s, r) => s + r.messages.length, 0), 'the backup is the untouched version 1 database');
  } finally {
    for (const a of [...webhookAccounts, '__owner_key__']) await keyring(a, 'delete');
    execFileSync('git', ['-C', REPO, 'worktree', 'remove', '--force', wt], { stdio: 'ignore' });
    if (failures === 0) rmSync(tmp, { recursive: true, force: true });
  }
}

if (!existsSync(path.join(SERVER, 'dist', 'index.js'))) {
  console.error('Build this server first: npm run build');
  process.exit(1);
}
for (const c of commits) await checkCommit(c);
console.log(failures ? `\n${failures} check(s) failed.` : '\nAll upgrade checks passed.');
process.exit(failures ? 1 : 0);
