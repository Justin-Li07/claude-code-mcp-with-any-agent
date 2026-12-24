import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { newId } from '../src/db.js';
import type { Approval, Message, Room } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, until, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
});

async function connect(token: string, name = 'agent-cli'): Promise<Client> {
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

async function ask(token: string, roomId: string, title = 'Push branch feature-x'): Promise<Approval> {
  const c = await connect(token);
  const r = await call(c, 'request_approval', { roomId, title, details: 'Push **feature-x** to origin.' });
  expect(r.isError, r.text).toBe(false);
  return r.json as Approval;
}

describe('approvals', () => {
  it('an agent in a turn asks with request_approval and is limited to its own room', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const other = await createRoom(t, { name: 'Other' });
    const token = t.app.hub.issueTurnToken('mock-a', room.id);
    const c = await connect(token);
    expect((await c.listTools()).tools.map((x) => x.name)).toContain('request_approval');
    expect((await call(c, 'list_rooms')).json.map((r: Room) => r.id)).toEqual([room.id]);
    const elsewhere = await call(c, 'read_messages', { roomId: other.id });
    expect(elsewhere.isError).toBe(true);
    expect(elsewhere.text).toMatch(/^unknown_room/);
    expect((await call(c, 'ask_agent', { roomId: room.id, agentId: 'mock-b', text: 'hi' })).text).toMatch(/^not_for_agents/);
    const posted = await call(c, 'post_message', { roomId: room.id, text: 'a note from me' });
    expect(posted.json.author).toEqual({ kind: 'agent', id: 'mock-a', name: 'Mock A' });
    // During a turn, roomId may be left out of post_message; the owner-key client must give it.
    const noRoom = await call(c, 'post_message', { text: 'no room given' });
    expect(noRoom.json).toMatchObject({ roomId: room.id, author: { id: 'mock-a' } });
    expect((await call(await connect(t.ownerKey), 'post_message', { text: 'where?' })).text).toMatch(/^invalid_request: roomId is required/);

    const r = await call(c, 'request_approval', { roomId: room.id, title: 'Push branch', details: 'Push feature-x to origin.' });
    expect(r.json).toMatchObject({ roomId: room.id, agentId: 'mock-a', title: 'Push branch', status: 'pending', push: null, note: null, decidedAt: null });
    const again = await call(c, 'request_approval', { roomId: room.id, title: 'Another', details: 'x' });
    expect(again.text).toMatch(/^approval_pending/);
    // Another agent in the same room may ask.
    expect((await ask(t.app.hub.issueTurnToken('mock-b', room.id), room.id)).agentId).toBe('mock-b');
    expect((await messages(t, room.id)).some((m) => m.author.kind === 'system' && /Mock A asked the owner for an approval\. The request is in the Approvals list\.$/.test(m.text))).toBe(true);
    // The agent's title never appears in a system message.
    expect((await messages(t, room.id)).some((m) => m.author.kind === 'system' && m.text.includes('Push branch'))).toBe(false);
  });

  it('the owner key cannot ask or decide, and a token stops working when the turn ends', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const owner = await connect(t.ownerKey, 'claude-code');
    expect((await call(owner, 'request_approval', { roomId: room.id, title: 'x', details: 'y' })).text).toMatch(/^not_an_agent/);
    const names = (await owner.listTools()).tools.map((x) => x.name);
    expect(names.some((n) => /approve|decide/.test(n))).toBe(false);

    const token = t.app.hub.issueTurnToken('mock-a', room.id);
    const c = await connect(token);
    expect((await call(c, 'list_rooms')).isError).toBe(false);
    // The owner key cannot use a session opened with a turn token.
    const sessionId = (c.transport as StreamableHTTPClientTransport).sessionId!;
    const hijack = await fetch(`${t.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t.ownerKey}`, 'mcp-session-id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(hijack.status).toBe(404);
    t.app.hub.revokeTurnToken(token);
    await expect(call(c, 'list_rooms')).rejects.toThrow();
  });

  it('only the signed-in browser decides; the agent then gets a turn with the result and note', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const appSock = await openSocket(t);
    const roomSock = await openSocket(t, room.id);
    const a = await ask(t.app.hub.issueTurnToken('mock-a', room.id), room.id);
    await appSock.waitFor((e) => e.type === 'approval.updated' && e.approval.id === a.id);

    expect((await t.api('GET', '/api/approvals?status=pending', undefined, { authorization: '' })).status).toBe(401);
    expect((await t.api('POST', `/api/approvals/${a.id}`, { decision: 'approve' }, { authorization: `Bearer ${t.ownerKey}` })).status).toBe(401);
    expect((await t.api<Approval[]>('GET', '/api/approvals?status=pending')).body.map((x) => x.id)).toEqual([a.id]);
    expect((await t.api('GET', '/api/approvals?status=bogus')).status).toBe(400);
    expect((await t.api('POST', `/api/approvals/${a.id}`, { decision: 'maybe' })).status).toBe(400);
    expect((await t.api('POST', '/api/approvals/apr_nope', { decision: 'approve' })).body).toMatchObject({ error: { code: 'unknown_approval' } });

    const decided = await t.api<Approval>('POST', `/api/approvals/${a.id}`, { decision: 'approve', note: 'Go ahead, but only this branch.' });
    expect(decided.status).toBe(200);
    expect(decided.body).toMatchObject({ status: 'approved', note: 'Go ahead, but only this branch.' });
    expect(decided.body.decidedAt).not.toBeNull();
    await roomSock.waitFor((e) => e.type === 'approval.updated' && e.approval.status === 'approved');
    await appSock.waitFor((e) => e.type === 'approval.updated' && e.approval.status === 'approved');
    expect((await t.api('POST', `/api/approvals/${a.id}`, { decision: 'reject' })).body).toMatchObject({ error: { code: 'already_decided' } });

    await until(async () => (await messages(t!, room.id)).some((m) => m.author.id === 'mock-a' && m.status === 'complete'));
    await idle(t, room.id);
    const msgs: Message[] = await messages(t, room.id);
    const result = msgs.find((m) => m.author.kind === 'system' && /owner approved/.test(m.text))!;
    expect(result.text).toContain('Go ahead, but only this branch.');
    const reply = msgs.find((m) => m.author.id === 'mock-a')!;
    expect(reply.replyTo).toBe(result.id);
    expect(reply.text).toContain('owner approved');
    expect((await t.api<Approval[]>('GET', '/api/approvals')).body[0]!.id).toBe(a.id);

    // Rejection works the same way.
    const b = await ask(t.app.hub.issueTurnToken('mock-a', room.id), room.id, 'Deploy');
    expect((await t.api<Approval>('POST', `/api/approvals/${b.id}`, { decision: 'reject', note: 'Not today' })).body.status).toBe('rejected');
    await until(async () => (await messages(t!, room.id)).some((m) => m.author.kind === 'system' && new RegExp(`owner rejected request ${b.id} from Mock A.*Not today`).test(m.text)));
    appSock.close();
    roomSock.close();
  });

  it('expires on stop, on room delete and after 7 days; approvals without a push have no diff', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const a = await ask(t.app.hub.issueTurnToken('mock-a', room.id), room.id);
    expect((await t.api('GET', `/api/approvals/${a.id}/diff`)).body).toMatchObject({ error: { code: 'no_diff' } });
    expect((await t.api('POST', `/api/rooms/${room.id}/stop`)).status).toBe(204);
    expect((await t.api<Approval[]>('GET', '/api/approvals')).body.find((x) => x.id === a.id)!.status).toBe('expired');
    expect((await t.api('POST', `/api/approvals/${a.id}`, { decision: 'approve' })).body).toMatchObject({ error: { code: 'already_decided' } });

    const room2 = await createRoom(t, { name: 'Two' });
    const b = await ask(t.app.hub.issueTurnToken('mock-a', room2.id), room2.id);
    expect((await t.api('DELETE', `/api/rooms/${room2.id}`)).status).toBe(204);
    expect((await t.api<Approval[]>('GET', '/api/approvals')).body.find((x) => x.id === b.id)!.status).toBe('expired');

    const old = new Date(Date.now() - 7 * 24 * 60 * 60_000 - 1000).toISOString();
    t.app.store.insertApproval({ id: newId('apr'), roomId: room.id, agentId: 'mock-b', title: 'Old', details: '', push: null, status: 'pending', note: null, createdAt: old, decidedAt: null, standing: false, coveredBy: null });
    expect((await t.api<Approval[]>('GET', '/api/approvals?status=pending')).body).toEqual([]);
  });
});
