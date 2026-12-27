import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPrompt } from '../src/prompt.js';
import type { Agent, MemoryHit, Message, Note } from '../src/types.js';
import { createRoom, idle, openSocket, startTestApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
});

async function connect(url: string, token: string): Promise<Client> {
  const c = new Client({ name: 'tester', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content.map((p) => p.text).join('');
  return { isError: !!r.isError, text, json: r.isError ? null : JSON.parse(text) };
}

describe('notes', () => {
  it('remember saves notes with their author; the owner reads, edits and deletes them; prompts include them', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const sock = await openSocket(t, room.id);
    const agent = await connect(`${t.base}/mcp`, t.app.hub.issueTurnToken('mock-a', room.id));
    const saved = await call(agent, 'remember', { text: 'We chose blue for the logo.' });
    expect(saved.json).toMatchObject({ roomId: room.id, author: { kind: 'agent', id: 'mock-a', name: 'Mock A' }, text: 'We chose blue for the logo.', updatedAt: null });
    await sock.waitFor((e) => e.type === 'note.updated');
    const owner = await connect(`${t.base}/mcp`, t.ownerKey);
    expect((await call(owner, 'remember', { roomId: room.id, text: 'Ship on Friday.' })).json.author).toEqual({ kind: 'agent', id: null, name: 'tester (MCP)' });
    expect((await call(agent, 'remember', { text: '' })).text).toMatch(/^invalid_text/);
    expect((await call(agent, 'remember', { text: 'x'.repeat(501) })).text).toMatch(/^invalid_text/);

    const notes = (await t.api<Note[]>('GET', `/api/rooms/${room.id}/notes`)).body;
    expect(notes.map((n) => n.text)).toEqual(['We chose blue for the logo.', 'Ship on Friday.']);
    expect((await t.api('PATCH', `/api/notes/${notes[1]!.id}`, { text: '' })).body).toMatchObject({ error: { code: 'invalid_text' } });
    const edited = (await t.api<Note>('PATCH', `/api/notes/${notes[1]!.id}`, { text: 'Ship on Monday.' })).body;
    expect(edited.text).toBe('Ship on Monday.');
    expect(edited.updatedAt).not.toBeNull();
    expect((await t.api('DELETE', `/api/notes/${notes[0]!.id}`)).status).toBe(204);
    await sock.waitFor((e) => e.type === 'note.deleted' && e.noteId === notes[0]!.id);
    expect((await t.api('GET', `/api/rooms/${room.id}/notes`, undefined, { authorization: '' })).status).toBe(401);

    // The newest notes go into each prompt, marked as notes rather than instructions.
    const remaining = (await t.api<Note[]>('GET', `/api/rooms/${room.id}/notes`)).body;
    const trigger: Message = { id: 'm', roomId: room.id, author: { kind: 'user', id: null, name: 'You' }, text: 'hi', status: 'complete', error: null, replyTo: null, createdAt: '', files: [] };
    const p = buildPrompt({ agent: { id: 'mock-b', name: 'Mock B', instructions: '' }, roomName: 'R', others: [], cwd: '.', canEdit: false, history: [trigger], trigger, notes: remaining });
    expect(p).toContain('Notes saved in this room');
    expect(p).toContain('- [agent] tester (MCP): Ship on Monday.');
    sock.close();
  });

  it('refuses a 101st note instead of removing one', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    for (let i = 0; i < 100; i++) t.app.hub.remember({ kind: 'owner' }, { roomId: room.id, text: `note ${i}` });
    const owner = await connect(`${t.base}/mcp`, t.ownerKey);
    expect((await call(owner, 'remember', { roomId: room.id, text: 'one more' })).text).toMatch(/^notes_full/);
    expect((await t.api<Note[]>('GET', `/api/rooms/${room.id}/notes`)).body).toHaveLength(100);
  });
});

describe('search_memory and recall with a query', () => {
  it('finds messages and notes in the rooms an agent belongs to; the owner searches all rooms', async () => {
    t = await startTestApp();
    const mine = await createRoom(t, { name: 'Mine', agentIds: ['mock-a'] });
    const other = await createRoom(t, { name: 'Other', agentIds: ['mock-b'] });
    await t.api('POST', `/api/rooms/${mine.id}/messages`, { text: 'The deadline is March 3rd' });
    await t.api('POST', `/api/rooms/${other.id}/messages`, { text: 'Secret deadline elsewhere' });
    await idle(t, mine.id);
    await idle(t, other.id);
    t.app.hub.remember({ kind: 'owner' }, { roomId: mine.id, text: 'DEADLINE moved to March 10th' });

    const agent = await connect(`${t.base}/mcp`, t.app.hub.issueTurnToken('mock-a', mine.id));
    const hits = (await call(agent, 'search_memory', { query: 'deadline march' })).json as MemoryHit[];
    expect(hits.map((h) => [h.kind, h.roomName])).toEqual([['note', 'Mine'], ['message', 'Mine'], ['message', 'Mine']]);
    expect(hits[0]).toMatchObject({ roomId: mine.id, text: 'DEADLINE moved to March 10th' });
    expect(hits.every((h) => !h.text.includes('elsewhere'))).toBe(true);
    expect((await call(agent, 'search_memory', { query: 'deadline', roomId: other.id })).text).toMatch(/^unknown_room/);
    expect((await call(agent, 'search_memory', { query: 'nothing-like-this' })).json).toEqual([]);
    expect((await call(agent, 'search_memory', { query: '100%_\\' })).isError).toBe(false);

    const owner = await connect(`${t.base}/mcp`, t.ownerKey);
    const all = (await call(owner, 'search_memory', { query: 'deadline', limit: 50 })).json as MemoryHit[];
    expect(new Set(all.map((h) => h.roomName))).toEqual(new Set(['Mine', 'Other']));
    expect((await call(owner, 'search_memory', { query: 'deadline', limit: 51 })).isError).toBe(true);
  });

  it('recall searches only rooms with recall on and a Grok Bot in them', async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const gwPort = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    const token = 'gateway-token-' + 'm'.repeat(40);
    t = await startTestApp({ gateway: { port: gwPort, token, publicHost: `127.0.0.1:${gwPort}` }, allowUnsafeWebhooks: true });
    const bot = (await t.api<Agent>('POST', '/api/agents', { name: 'Bot', provider: 'grokbot', webhookUrl: 'http://127.0.0.1:9/hook', webhookKey: 'k' })).body;
    const shared = await createRoom(t, { name: 'Shared', agentIds: ['mock-a', bot.id] });
    const priv = await createRoom(t, { name: 'Private', agentIds: ['mock-a', bot.id], recall: false });
    t.app.hub.remember({ kind: 'owner' }, { roomId: shared.id, text: 'Budget is 500' });
    t.app.hub.remember({ kind: 'owner' }, { roomId: priv.id, text: 'Budget secret 900' });
    const grok = await connect(`http://127.0.0.1:${gwPort}/mcp`, token);
    const hits = (await call(grok, 'recall', { query: 'budget' })).json as MemoryHit[];
    expect(hits.map((h) => h.text)).toEqual(['Budget is 500']);
    expect((await call(grok, 'recall', { query: 'budget', room: 'Private' })).text).toMatch(/^unknown_room/);
    expect((await call(grok, 'recall', { query: 'budget', room: 'shared' })).json).toHaveLength(1);
  });
});
