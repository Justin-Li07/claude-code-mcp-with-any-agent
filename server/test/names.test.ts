// Names and invisible characters (contract v1.24), and the merge of PR 11 into phase 3:
// deleting an AFK session's lead, and both database changes working together.
// Mock agents, local repositories, a throwaway global Git config; no real agent runs.
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanName, firstUnsafeChar, showInvisible } from '../src/names.js';
import type { AfkSession, Agent, Approval, GrokBotConnection, GrokBotInvite, Message, Note, PendingGrokBot, Room } from '../src/types.js';
import { createRoom, messages, startTestApp, until, type TestApp } from './helpers.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const RLO = '\u202E';
const ZWSP = '\u200B';
const ENGLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';

const saved: Record<string, string | undefined> = {};
let base: string;
beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-names-'));
  const config = path.join(base, 'gitconfig');
  writeFileSync(config, '[user]\n\tname = Owner\n\temail = owner@example.com\n[credential]\n\thelper =\n');
  for (const [key, value] of Object.entries({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});
afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
});

let t: TestApp | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
});

async function connect(token: string, name = 'tester'): Promise<Client> {
  const c = new Client({ name, version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${t!.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content.map((p) => p.text).join('');
  return { isError: !!r.isError, text, json: r.isError ? null : JSON.parse(text) };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

let repos = 0;
/** A project folder with one commit, for AFK sessions. */
async function repo(): Promise<string> {
  const dir = path.join(base, `repo${++repos}`);
  await fs.mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), '# P\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hubOf = () => t!.app.hub as any;

describe('the shared name check', () => {
  it('keeps emoji and every script, and finds the characters that hide text or turn it around', () => {
    const fine = [
      'Ali علي', // Arabic
      'שלום עולם', // Hebrew
      'می\u200Cخواهم', // Persian with a zero-width non-joiner between letters
      '👩\u200D💻 Coder', // ZWJ between emoji
      '👨🏽\u200D🚀', // skin tone, then ZWJ
      '🏳\uFE0F\u200D🌈', // variation selector, then ZWJ
      `${ENGLAND} team`, // a flag made of tag characters
      '1\uFE0F\u20E3 first',
      'Café 日本語 Ελληνικά',
    ];
    for (const name of fine) {
      expect(firstUnsafeChar(name), JSON.stringify(name)).toBeNull();
      expect(cleanName(name)).toBe(name);
      expect(showInvisible(name)).toBe(name);
    }
    const bad: [string, string][] = [
      [`ab${RLO}c`, RLO],
      [`a${ZWSP}b`, ZWSP],
      ['a\u200Db', '\u200D'], // ZWJ between letters
      ['\u200Cab', '\u200C'], // ZWNJ with no letter before it
      ['a\u{E0041}b', '\u{E0041}'], // a tag outside a flag
      ['x\u2066y\u2069', '\u2066'],
      ['x\u061Cy', '\u061C'],
      ['x\u200Ey', '\u200E'],
      ['a\tb', '\t'],
      ['a\nb', '\n'],
      ['a\u0085b', '\u0085'],
      ['a\u2028b', '\u2028'],
      ['a\u3164b', '\u3164'], // Hangul filler
      ['a\u00ADb', '\u00AD'],
      ['a\uFEFFb', '\uFEFF'],
    ];
    for (const [name, ch] of bad) expect(firstUnsafeChar(name), JSON.stringify(name)).toBe(ch);
    expect(cleanName(`Evil${RLO}gnp.exe${ZWSP}`)).toBe('Evil gnp.exe');
    expect(cleanName(`  a\n\nb  `)).toBe('a b');
    // Cutting never splits an emoji into halves.
    expect(cleanName('😀'.repeat(70), 60)).toBe('😀'.repeat(60));
    expect(showInvisible(`report${RLO}fdp.exe`)).toBe('report[U+202E]fdp.exe');
    expect(showInvisible(`a${ZWSP}b 👩\u200D💻`)).toBe('a[U+200B]b 👩\u200D💻');
  });
});

describe('names set through the API', () => {
  it('agent and room names typed by the owner are refused in plain words; emoji and RTL names are kept', async () => {
    t = await startTestApp();
    const r1 = await t.api<{ error: { code: string; message: string } }>('POST', '/api/agents', { name: `Claude${RLO}`, provider: 'claude' });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toEqual({ code: 'invalid_name', message: 'The name contains U+202E (right-to-left override), an invisible character that can hide text or change its direction. Remove it.' });
    const ok = await t.api<Agent>('POST', '/api/agents', { name: '👩\u200D💻 مساعد', provider: 'claude', another: true });
    expect(ok.status).toBe(201);
    expect(ok.body.name).toBe('👩\u200D💻 مساعد');
    const rename = await t.api<{ error: { code: string; message: string } }>('PATCH', `/api/agents/${ok.body.id}`, { name: `x${ZWSP}y` });
    expect(rename.body.error).toMatchObject({ code: 'invalid_name', message: expect.stringContaining('U+200B (zero width space)') });

    const room = await t.api<{ error: { code: string; message: string } }>('POST', '/api/rooms', { name: `Room\u2066x`, agentIds: [] });
    expect(room.body.error).toMatchObject({ code: 'invalid_name', message: expect.stringMatching(/^The room name contains U\+2066 \(left-to-right isolate\)/) });
    const good = await createRoom(t, { name: `${ENGLAND} שלום` });
    expect(good.name).toBe(`${ENGLAND} שלום`);
    const renamed = await t.api<{ error: { code: string } }>('PATCH', `/api/rooms/${good.id}`, { name: 'a\nb' });
    expect(renamed.body.error.code).toBe('invalid_name');
  });

  it('team and helper names chosen through start_team are refused; a client name is cleaned', async () => {
    t = await startTestApp();
    const parent = await createRoom(t, { name: 'Parent' });
    const owner = await connect(t.ownerKey, `Tool${RLO}kcab`);
    const bad = await call(owner, 'start_team', { roomId: parent.id, name: `Crew${RLO}`, goal: 'go', members: [{ agentId: 'mock-a' }] });
    expect(bad.text).toBe('invalid_name: The name contains U+202E (right-to-left override), an invisible character that can hide text or change its direction. Remove it.');
    const r = await call(owner, 'start_team', { roomId: parent.id, name: 'Crew 🚀', goal: 'go', members: [{ agentId: 'mock-a' }] });
    expect(r.isError, r.text).toBe(false);
    expect((r.json as Room).team!.startedBy.name).toBe('Tool kcab (MCP)');
  });

  it('a Grok Bot name from join_hub is cleaned; the owner name on Allow is checked', async () => {
    const hooks = http.createServer((_req, res) => res.writeHead(200).end());
    await new Promise<void>((r) => hooks.listen(0, '127.0.0.1', () => r()));
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const gwPort = (s.address() as { port: number }).port;
    await new Promise<void>((r) => s.close(() => r()));
    const TOKEN = 'p'.repeat(40);
    try {
      t = await startTestApp({ gateway: { port: gwPort, token: TOKEN, publicHost: `127.0.0.1:${gwPort}` }, allowUnsafeWebhooks: true });
      const tool = async (args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${gwPort}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'join_hub', arguments: args } }),
        });
        const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
        return { isError: !!body.result.isError, text: body.result.content.map((c) => c.text).join('') };
      };
      const hookUrl = `http://127.0.0.1:${(hooks.address() as { port: number }).port}/hook`;
      const code = () => t!.api<GrokBotInvite>('POST', '/api/grokbot/invite').then((r) => /Pairing code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(r.body.message!)![1]!);
      // Only invisible characters: nothing is left, so it is refused.
      expect((await tool({ code: await code(), name: `${ZWSP}${RLO}` })).text).toMatch(/^invalid_name/);
      const joined = await tool({ code: await code(), name: `Grok${RLO}toB 🤖`, webhookUrl: hookUrl, webhookKey: 'whk_' + 'Z9'.repeat(16) });
      expect(joined.isError, joined.text).toBe(false);
      const pending = (await t.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body[0]!;
      expect(pending.name).toBe('Grok toB 🤖');
      const refused = await t.api<{ error: { code: string; message: string } }>('POST', `/api/grokbot/pending/${pending.id}/allow`, { name: `My${ZWSP}Bot` });
      expect(refused.body.error).toMatchObject({ code: 'invalid_name', message: expect.stringContaining('U+200B') });
      const allowed = await t.api<Agent>('POST', `/api/grokbot/pending/${pending.id}/allow`, {});
      expect(allowed.status).toBe(201);
      expect(allowed.body.name).toBe('Grok toB 🤖');
    } finally {
      await new Promise<void>((r) => hooks.close(() => r()));
    }
  });

  it('names already stored are cleaned when read, and the stored value is left as it was', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-names-data-'));
    try {
      t = await startTestApp({ dataDir });
      const agent = (await t.api<Agent>('POST', '/api/agents', { name: 'Plain', provider: 'claude', another: true })).body;
      const room = await createRoom(t, { name: 'Plain room', agentIds: ['mock-a'] });
      await t.api('POST', `/api/rooms/${room.id}/messages`, { text: 'hello' });
      await until(async () => (await messages(t!, room.id)).some((m) => m.author.id === 'mock-a' && m.status === 'complete'));
      await t.close();
      t = undefined;
      // An older build stored names with such characters.
      const db = new Database(path.join(dataDir, 'hub.sqlite'));
      db.prepare('UPDATE agents SET name = ? WHERE id = ?').run(`Pl${RLO}ain`, agent.id);
      db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(`Room${ZWSP}\nX`, room.id);
      db.prepare("UPDATE messages SET author_name = ? WHERE author_id = 'mock-a'").run(`Mock${RLO} A`);
      db.close();

      t = await startTestApp({ dataDir });
      expect((await t.api<Agent[]>('GET', '/api/agents')).body.find((a) => a.id === agent.id)!.name).toBe('Pl ain');
      expect((await t.api<Room[]>('GET', '/api/rooms')).body.find((r) => r.id === room.id)!.name).toBe('Room X');
      const ms = await messages(t, room.id);
      expect(ms.find((m) => m.author.id === 'mock-a')!.author.name).toBe('Mock A');
      const check = new Database(path.join(dataDir, 'hub.sqlite'), { readonly: true });
      expect(check.prepare('SELECT name FROM agents WHERE id = ?').get(agent.id)).toEqual({ name: `Pl${RLO}ain` });
      check.close();
    } finally {
      await t?.close();
      t = undefined;
      await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('text that is not a name is returned as it is', () => {
  it('titles, details, commit messages and file paths keep their characters; hub errors write them visibly', async () => {
    t = await startTestApp({ allowNonGitHubRemotes: true });
    const dir = path.join(base, 'p1');
    const bare = path.join(base, 'p1.git');
    await fs.mkdir(dir);
    git(base, 'init', '-q', '--bare', '-b', 'main', bare);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), '# P\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'push', '-q', 'origin', 'main');
    const room = await createRoom(t, { name: 'R', projectPath: dir, access: 'edit', shareToGitHub: true, agentIds: ['mock-a'] });
    await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', publish: 'hold' });
    const wt = await until(() => t!.app.mock!.inputs.find((i) => i.roomId === room.id)?.cwd);
    const c = await connect(hubOf().issueTurnToken('mock-a', room.id));

    const file = `invoice${RLO}fdp.exe`;
    writeFileSync(path.join(wt, file), 'x\n');
    const message = `Fix${RLO} typo${ZWSP}`;
    const shared = await call(c, 'share_branch', { message });
    expect(shared.isError, shared.text).toBe(false);
    const a = shared.json as Approval;
    expect(a.details).toBe(message);
    expect(a.push!.files).toEqual([file]);
    expect(git(wt, 'log', '-1', '--format=%B').trim()).toBe(message.trim());
    const diff = (await t.api<{ files: { path: string }[] }>('GET', `/api/approvals/${a.id}/diff`)).body;
    expect(diff.files.map((f) => f.path)).toEqual([file]);
    // A system message from the hub does not quote the file name or the message at all.
    expect((await messages(t, room.id)).filter((m: Message) => m.author.kind === 'system').some((m) => m.text.includes(RLO) || m.text.includes(ZWSP))).toBe(false);

    const req = await call(c, 'request_approval', { title: `Deploy${RLO}gnp`, details: `see${ZWSP}this` });
    // One pending request per agent and room, so this one waits; reject the push first.
    if (req.isError) {
      await t.api('POST', `/api/approvals/${a.id}`, { decision: 'reject' });
      const again = await call(c, 'request_approval', { title: `Deploy${RLO}gnp`, details: `see${ZWSP}this` });
      expect(again.isError, again.text).toBe(false);
      expect(again.json).toMatchObject({ title: `Deploy${RLO}gnp`, details: `see${ZWSP}this` });
    } else {
      expect(req.json).toMatchObject({ title: `Deploy${RLO}gnp`, details: `see${ZWSP}this` });
    }
    const listed = (await t.api<Approval[]>('GET', '/api/approvals')).body;
    expect(listed.some((x) => x.title === `Deploy${RLO}gnp`)).toBe(true);

    // A note keeps its text.
    const note = await call(c, 'remember', { text: `keep${RLO}this` });
    expect(note.isError, note.text).toBe(false);
    expect((await t.api<Note[]>('GET', `/api/rooms/${room.id}/notes`)).body.some((n) => n.text === `keep${RLO}this`)).toBe(true);

    // An error that names an agent-made branch writes the character visibly.
    git(wt, 'checkout', '-q', '-b', `evil${RLO}branch`);
    writeFileSync(path.join(wt, 'b.txt'), 'b\n');
    const wrong = await call(c, 'share_branch', { message: 'b' });
    expect(wrong.text).toMatch(/^wrong_branch: The worktree is on evil\[U\+202E\]branch, not on the team's branch team\/afk-/);
    expect(wrong.text).not.toContain(RLO);
  });
});

describe('after the merge of PR 11', () => {
  it('deleting the lead of a running AFK session ends it as stopped, with the reason in the report', async () => {
    t = await startTestApp();
    hubOf().drivers.claude = t.app.mock;
    hubOf().detections.set('claude', { available: true, reason: null, model: null });
    const lead = (await t.api<Agent>('POST', '/api/agents', { name: 'Lead', provider: 'claude', another: true })).body;
    const room = await createRoom(t, { name: 'R', projectPath: await repo(), access: 'edit', agentIds: [lead.id, 'mock-a'] });
    const s = (await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: '[mock:slow]', leadId: lead.id, publish: 'hold' })).body;
    await until(() => t!.app.mock!.inputs.some((i) => i.roomId === room.id && i.agentId === lead.id));
    expect((await t.api('DELETE', `/api/agents/${lead.id}`)).status).toBe(204);
    const ended = (await t.api<AfkSession[]>('GET', `/api/rooms/${room.id}/afk`)).body.find((x) => x.id === s.id)!;
    expect(ended.status).toBe('stopped');
    expect(ended.endReason).toBe('The owner deleted its lead, Lead, so the session could not go on.');
    const ending = ended.hubReport!.sections.find((x) => x.kind === 'ending')!.entries.map((e) => e.text).join(' ');
    expect(ending).toContain('The owner deleted its lead, Lead, so the session could not go on.');
    // The running turn was cancelled like the owner's stop.
    expect(ended.hubReport!.sections.some((x) => x.entries.some((e) => /cancel/i.test(e.text)))).toBe(true);
    await until(async () => (await messages(t!, room.id)).every((m) => m.status !== 'streaming'));
  });

  it('a phase 2 database holding the Grok Bot connection state opens with the phase 3 columns added', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-names-upgrade-'));
    try {
      t = await startTestApp({ dataDir });
      const room = await createRoom(t, { name: 'R', agentIds: ['mock-a'] });
      const c = await connect(hubOf().issueTurnToken('mock-a', room.id));
      expect((await call(c, 'request_approval', { title: 'Old request', details: 'd' })).isError).toBe(false);
      expect((await call(c, 'remember', { text: 'old note' })).isError).toBe(false);
      for (const x of clients.splice(0)) await x.close().catch(() => {});
      await t.close();
      t = undefined;
      // Make it look like a database from the PR 11 build: phase 3 columns and table gone,
      // the connection state from PR 10 in meta, schema version 2.
      const file = path.join(dataDir, 'hub.sqlite');
      const db = new Database(file);
      db.exec('ALTER TABLE approvals DROP COLUMN standing; ALTER TABLE approvals DROP COLUMN covered_by; ALTER TABLE notes DROP COLUMN lesson; DROP TABLE afk_sessions;');
      db.prepare("INSERT INTO meta (key, value) VALUES ('grokbot_connection', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
        JSON.stringify({ autoStart: false, lastUsedUrl: 'https://old.example/mcp', lastConnectedAt: '2026-12-01T10:00:00.000Z' }),
      );
      db.pragma('user_version = 2');
      db.close();

      t = await startTestApp({ dataDir });
      const approvals = (await t.api<Approval[]>('GET', '/api/approvals')).body;
      expect(approvals.find((a) => a.title === 'Old request')).toMatchObject({ status: 'pending', standing: false, coveredBy: null });
      expect((await t.api<Note[]>('GET', `/api/rooms/${room.id}/notes`)).body.find((n) => n.text === 'old note')).toMatchObject({ lesson: false });
      expect((await t.api<GrokBotConnection>('GET', '/api/grokbot/connection')).body.lastConnectedAt).toBe('2026-12-01T10:00:00.000Z');
      expect((await t.api<AfkSession[]>('GET', '/api/afk')).body).toEqual([]);
      // Both work afterwards: an AFK session can start, and the connection state is still saved.
      const room2 = await createRoom(t, { name: 'R2', projectPath: await repo(), access: 'edit', agentIds: ['mock-a'] });
      expect((await t.api<AfkSession>('POST', `/api/rooms/${room2.id}/afk`, { goal: '[mock:slow]', publish: 'hold' })).status).toBe(201);
      await t.close();
      t = undefined;
      const after = new Database(file, { readonly: true });
      expect(after.pragma('user_version', { simple: true })).toBe(2);
      expect(JSON.parse((after.prepare("SELECT value FROM meta WHERE key = 'grokbot_connection'").get() as { value: string }).value).lastConnectedAt).toBe('2026-12-01T10:00:00.000Z');
      after.close();
      // A version 1 database (no version) is copied before it changes.
      const v1 = new Database(file);
      v1.pragma('user_version = 0');
      v1.close();
      t = await startTestApp({ dataDir });
      expect(readdirSync(dataDir).some((f) => f.includes('.before-schema-2-'))).toBe(true);
      expect((await t.api<GrokBotConnection>('GET', '/api/grokbot/connection')).body.lastConnectedAt).toBe('2026-12-01T10:00:00.000Z');
    } finally {
      await t?.close();
      t = undefined;
      await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

void existsSync;
