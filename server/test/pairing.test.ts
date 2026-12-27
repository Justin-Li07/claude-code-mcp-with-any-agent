// Adding a Grok Bot by one message: the join window, join_hub, the one paste box, Allow.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GrokBotPairing, parsePaste } from '../src/grokbot/pairing.js';
import type { Agent, GrokBotInvite, PendingGrokBot, Room } from '../src/types.js';
import { createRoom, openSocket, startTestApp, type TestApp } from './helpers.js';

const TOKEN = 'p'.repeat(40);
let t: TestApp | undefined;
let hooks: http.Server | undefined;
let hookCalls = 0;
let gwPort = 0;
afterEach(async () => {
  await t?.close();
  t = undefined;
  if (hooks) await new Promise<void>((r) => hooks!.close(() => r()));
  hooks = undefined;
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function start(): Promise<{ hookUrl: string }> {
  hookCalls = 0;
  hooks = http.createServer((req, res) => {
    hookCalls++;
    res.writeHead(200).end();
  });
  await new Promise<void>((r) => hooks!.listen(0, '127.0.0.1', () => r()));
  gwPort = await freePort();
  t = await startTestApp({ gateway: { port: gwPort, token: TOKEN, publicHost: `127.0.0.1:${gwPort}` }, allowUnsafeWebhooks: true });
  return { hookUrl: `http://127.0.0.1:${(hooks.address() as AddressInfo).port}/hook` };
}

/** Calls a gateway tool as a Grok Bot would. */
async function tool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const res = await fetch(`http://127.0.0.1:${gwPort}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: !!body.result.isError, text: body.result.content.map((c) => c.text).join('') };
}

const codeOf = (message: string) => /Pairing code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(message)![1]!;

describe('adding a Grok Bot by one message', () => {
  it('needs the connection on', async () => {
    t = await startTestApp();
    const r = await t.api<{ error: { code: string } }>('POST', '/api/grokbot/invite');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('connection_off');
  });

  it('the whole path: invite, join with code and name, two pastes, Allow; the webhook is never called before Allow', async () => {
    const { hookUrl } = await start();
    const sock = await openSocket(t!);
    // Outside a window, join_hub is refused and nothing appears.
    const early = await tool('join_hub', { code: 'ABCD-2345', name: 'Bot' });
    expect(early).toMatchObject({ isError: true });
    expect(early.text).toMatch(/^pairing_closed/);
    expect((await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body).toEqual([]);

    const inv = await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite');
    expect(inv.status).toBe(201);
    expect(inv.body.open).toBe(true);
    expect(Date.parse(inv.body.expiresAt!) - Date.now()).toBeGreaterThan(9 * 60_000);
    const msg = inv.body.message!;
    expect(msg).not.toContain(TOKEN);
    expect(msg).toMatch(/join_hub/);
    expect(msg).toContain(`https://127.0.0.1:${gwPort}/mcp`);
    const code = codeOf(msg);
    expect((await t!.api<GrokBotInvite>('GET', '/api/grokbot/invite')).body).toMatchObject({ open: true, message: null });
    await sock.waitFor((e) => e.type === 'grokbot.invite' && e.invite.open);

    const joined = await tool('join_hub', { code: code.toLowerCase().replace('-', ' '), name: '  Grok <b>Bot</b>  ' });
    expect(joined.isError, joined.text).toBe(false);
    expect(joined.text).toMatch(/two pastes/);
    const ev = await sock.waitFor((e) => e.type === 'grokbot.pending');
    const pending = ev.type === 'grokbot.pending' ? ev.pending : null;
    expect(pending).toMatchObject({ name: 'Grok <b>Bot</b>', webhookHost: null, has: { url: false, key: false }, missing: ['url', 'key'] });
    // The code is used up.
    expect((await tool('join_hub', { code, name: 'Second' })).text).toMatch(/^pairing_closed/);
    expect((await t!.api<GrokBotInvite>('GET', '/api/grokbot/invite')).body.open).toBe(false);

    const id = pending!.id;
    // Allow needs both.
    expect((await t!.api<{ error: { code: string; message: string } }>('POST', `/api/grokbot/pending/${id}/allow`)).body.error).toMatchObject({ code: 'missing_webhook', message: expect.stringMatching(/POST to address and the key/) });
    // Garbage is not recognised.
    expect((await t!.api<{ error: { code: string } }>('POST', `/api/grokbot/pending/${id}/paste`, { text: 'hello there friend' })).body.error.code).toBe('nothing_recognised');
    // First paste: the header line.
    const KEY = 'whk_' + 'Z9'.repeat(16);
    const p1 = await t!.api<PendingGrokBot>('POST', `/api/grokbot/pending/${id}/paste`, { text: `Authorization: Bearer ${KEY}` });
    expect(p1.status).toBe(200);
    expect(p1.body).toMatchObject({ has: { url: false, key: true }, missing: ['url'] });
    expect(JSON.stringify(p1.body)).not.toContain(KEY);
    // Second paste: the POST to address.
    const p2 = await t!.api<PendingGrokBot>('POST', `/api/grokbot/pending/${id}/paste`, { text: `  ${hookUrl}\n` });
    expect(p2.body).toMatchObject({ missing: [], webhookHost: new URL(hookUrl).host });
    expect(JSON.stringify((await t!.api('GET', '/api/grokbot/pending')).body)).not.toContain(KEY);
    expect(JSON.stringify(sock.events)).not.toContain(KEY);
    expect(hookCalls).toBe(0);

    const allowed = await t!.api<Agent>('POST', `/api/grokbot/pending/${id}/allow`, {});
    expect(allowed.status).toBe(201);
    expect(allowed.body).toMatchObject({ name: 'Grok <b>Bot</b>', provider: 'grokbot', hasWebhookKey: true, webhookHost: new URL(hookUrl).host });
    expect(await t!.secrets.get(allowed.body.id)).toBe(KEY);
    // It joins no room.
    const rooms = (await t!.api<Room[]>('GET', '/api/rooms')).body;
    expect(rooms.some((r) => r.agentIds.includes(allowed.body.id))).toBe(false);
    expect((await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body).toEqual([]);
    await sock.waitFor((e) => e.type === 'grokbot.pending.deleted' && e.id === id);
    expect(hookCalls).toBe(0);
    sock.close();
  });

  it('one paste can hold the address and the key in any order; a bot that gives them needs none', async () => {
    const { hookUrl } = await start();
    let code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    await tool('join_hub', { code, name: 'A' });
    let [p] = (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;
    const r = await t!.api<PendingGrokBot>('POST', `/api/grokbot/pending/${p!.id}/paste`, { text: `key-${'x'.repeat(20)}\n${hookUrl}` });
    expect(r.body.missing).toEqual([]);
    await t!.api('DELETE', `/api/grokbot/pending/${p!.id}`);

    code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    const j = await tool('join_hub', { code, name: 'B', webhookUrl: hookUrl, webhookKey: 'bot-given-key-123456' });
    expect(j.text).toMatch(/click Allow/);
    [p] = (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;
    expect(p!.missing).toEqual([]);
    expect((await t!.api('POST', `/api/grokbot/pending/${p!.id}/allow`, { name: 'My bot' })).status).toBe(201);
    expect(hookCalls).toBe(0);
  });

  it('checks webhook addresses like typed ones, limits guesses and pending bots, and the owner can refuse', async () => {
    await start();
    let code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    expect((await tool('join_hub', { code, name: 'X', webhookUrl: 'https://192.168.1.5/hook' })).text).toMatch(/^invalid_webhook/);
    // Wrong codes: tries left, then the window closes.
    for (let i = 4; i >= 1; i--) expect((await tool('join_hub', { code: 'ZZZZ-ZZZZ', name: 'X' })).text).toMatch(new RegExp(`invalid_code.*${i} tries left`));
    expect((await tool('join_hub', { code: 'ZZZZ-ZZZZ', name: 'X' })).text).toMatch(/invalid_code.*window is now closed/);
    expect((await tool('join_hub', { code, name: 'X' })).text).toMatch(/^pairing_closed/);
    // At most 3 pending.
    for (const n of ['A', 'B', 'C']) {
      code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
      expect((await tool('join_hub', { code, name: n })).isError).toBe(false);
    }
    code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    expect((await tool('join_hub', { code, name: 'D' })).text).toMatch(/^too_many_pending/);
    const list = (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;
    expect(list.map((p) => p.name)).toEqual(['A', 'B', 'C']);
    // A pasted address gets the same checks.
    expect((await t!.api<{ error: { code: string } }>('POST', `/api/grokbot/pending/${list[0]!.id}/paste`, { text: 'https://10.0.0.1/hook' })).body.error.code).toBe('invalid_webhook');
    expect((await t!.api('DELETE', `/api/grokbot/pending/${list[0]!.id}`)).status).toBe(204);
    expect((await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body).toHaveLength(2);
    // A new invite closes the old window.
    const old = code;
    await t!.api('POST', '/api/grokbot/invite');
    expect((await tool('join_hub', { code: old, name: 'E' })).text).toMatch(/^invalid_code/);
    expect((await t!.api('DELETE', '/api/grokbot/invite')).status).toBe(204);
    expect((await t!.api<GrokBotInvite>('GET', '/api/grokbot/invite')).body.open).toBe(false);
  });

  it('two parallel Allow requests make one agent; a failed Allow can be tried again', async () => {
    const { hookUrl } = await start();
    const code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    await tool('join_hub', { code, name: 'Twin', webhookUrl: hookUrl, webhookKey: 'bot-given-key-123456' });
    const [p] = (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;
    const path = `/api/grokbot/pending/${p!.id}/allow`;
    const set = t!.secrets.set.bind(t!.secrets);
    const spy = vi.spyOn(t!.secrets, 'set').mockRejectedValueOnce(new Error('store is locked'));
    expect((await t!.api('POST', path, {})).status).toBe(503);
    expect((await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body).toHaveLength(1);
    // A slow credential store keeps the first request inside createAgent while the second arrives.
    spy.mockImplementation(async (id, key) => {
      await sleep(300);
      await set(id, key);
    });
    const both = await Promise.all([t!.api<Agent & { error?: { code: string } }>('POST', path, {}), t!.api<Agent & { error?: { code: string } }>('POST', path, { name: 'Other name' })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)!.body.error!.code).toBe('allow_in_progress');
    // Once it is added, nothing waits any more.
    expect((await t!.api('POST', path, {})).status).toBe(404);
    expect((await t!.api<Agent[]>('GET', '/api/agents')).body.filter((a) => a.provider === 'grokbot')).toHaveLength(1);
    expect((await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body).toEqual([]);
    expect(hookCalls).toBe(0);
  });

  it('refusing or changing a bot while its Allow runs says so, and the bot is added all the same', async () => {
    const { hookUrl } = await start();
    const code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    await tool('join_hub', { code, name: 'Held', webhookUrl: hookUrl, webhookKey: 'bot-given-key-123456' });
    const [p] = (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;
    const path = `/api/grokbot/pending/${p!.id}`;
    const set = t!.secrets.set.bind(t!.secrets);
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let inside!: () => void;
    const reached = new Promise<void>((r) => (inside = r));
    vi.spyOn(t!.secrets, 'set').mockImplementation(async (id, key) => {
      inside();
      await gate;
      await set(id, key);
    });
    const allow = t!.api<Agent>('POST', `${path}/allow`, {});
    await reached;
    for (const r of [await t!.api('DELETE', path), await t!.api('POST', `${path}/paste`, { text: 'Authorization: Bearer another-key-123456' })])
      expect(r).toMatchObject({ status: 409, body: { error: { code: 'allow_in_progress' } } });
    go();
    expect((await allow).status).toBe(201);
    expect((await t!.api<Agent[]>('GET', '/api/agents')).body.some((a) => a.name === 'Held')).toBe(true);
    expect((await t!.api('DELETE', path)).status).toBe(404);
  });

  it('parallel join_hub calls with one code add one bot, also while the URL is being checked', async () => {
    const { hookUrl } = await start();
    const hub = t!.app.hub;
    const check = hub.checkGrokBotWebhook.bind(hub);
    let fail = true;
    vi.spyOn(hub, 'checkGrokBotWebhook').mockImplementation(async (u) => {
      await sleep(300);
      if (fail) throw new Error('that name did not resolve');
      return check(u);
    });
    const code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
    const join = (name: string, c = code) => tool('join_hub', { code: c, name, webhookUrl: hookUrl });
    const pending = async () => (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;

    // The check fails: nobody gets in, a wrong code meanwhile still counts, and the window stays open.
    const failed = await Promise.all([join('A'), join('B'), join('W', 'ZZZZ-ZZZZ')]);
    expect(failed.map((r) => r.text.split(':')[0]).sort()).toEqual(['invalid_code', 'invalid_webhook', 'pairing_closed']);
    expect(failed[2]!.text).toMatch(/4 tries left/);
    expect(await pending()).toEqual([]);

    fail = false;
    const both = await Promise.all([join('A'), join('B')]);
    expect(both.filter((r) => !r.isError)).toHaveLength(1);
    expect(both.find((r) => r.isError)!.text).toMatch(/^pairing_closed/);
    expect(await pending()).toHaveLength(1);
  });

  it('agents, turn tokens and the owner key cannot reach the routes', async () => {
    await start();
    const room = await createRoom(t!);
    const turn = t!.app.hub.issueTurnToken('mock-a', room.id);
    for (const bearer of [t!.ownerKey, turn, TOKEN]) {
      for (const [m, p] of [['GET', '/api/grokbot/invite'], ['POST', '/api/grokbot/invite'], ['DELETE', '/api/grokbot/invite'], ['GET', '/api/grokbot/pending'], ['POST', '/api/grokbot/pending/x/paste'], ['POST', '/api/grokbot/pending/x/allow'], ['DELETE', '/api/grokbot/pending/x']]) {
        const res = await fetch(t!.base + p, { method: m, headers: { authorization: `Bearer ${bearer}` }, body: m === 'GET' || m === 'DELETE' ? undefined : '{}' });
        expect(res.status, `${m} ${p}`).toBe(401);
      }
    }
  });
});

describe('pairing timing (unit)', () => {
  it('the window lasts 10 minutes and a pending bot 24 hours', async () => {
    let now = 1_000_000;
    const events: string[] = [];
    const p = new GrokBotPairing({
      connection: () => ({ on: true, serverUrl: 'https://x.example/mcp' }),
      checkUrl: async (u) => u,
      createAgent: async () => ({}) as Agent,
      onInvite: (i) => events.push(`invite:${i.open}`),
      onPending: () => events.push('pending'),
      onPendingDeleted: () => events.push('deleted'),
      now: () => now,
    });
    const code = codeOf(p.openInvite().message!);
    now += 10 * 60_000;
    await expect(p.join({ code, name: 'Late' })).rejects.toThrow(/^pairing_closed/);
    expect(events).toContain('invite:false');
    const code2 = codeOf(p.openInvite().message!);
    await p.join({ code: code2, name: 'Bot' });
    expect(p.listPending()).toHaveLength(1);
    now += 24 * 60 * 60_000;
    expect(p.listPending()).toHaveLength(0);
    expect(events.at(-1)).toBe('deleted');
    p.close();
  });

  it('a window replaced during the URL check admits nobody and stays open', async () => {
    let release = () => {};
    const p = new GrokBotPairing({
      connection: () => ({ on: true, serverUrl: 'https://x.example/mcp' }),
      checkUrl: (u) => new Promise<string>((r) => (release = () => r(u))),
      createAgent: async () => ({}) as Agent,
      onInvite: () => {},
      onPending: () => {},
      onPendingDeleted: () => {},
    });
    const joining = p.join({ code: codeOf(p.openInvite().message!), name: 'Old', webhookUrl: 'https://g.example/h' });
    p.openInvite();
    release();
    await expect(joining).rejects.toThrow(/^pairing_closed/);
    expect(p.listPending()).toEqual([]);
    expect(p.inviteView().open).toBe(true);
    p.close();
  });

  it('parsePaste recognises each part', () => {
    expect(parsePaste('https://grok.example/hooks/abc')).toEqual({ url: 'https://grok.example/hooks/abc', key: null, ambiguous: false });
    expect(parsePaste('Authorization: Bearer abcDEF123456')).toEqual({ url: null, key: 'abcDEF123456', ambiguous: false });
    expect(parsePaste('Bearer abcDEF123456')).toMatchObject({ key: 'abcDEF123456' });
    expect(parsePaste('abcDEF123456')).toMatchObject({ key: 'abcDEF123456', url: null });
    expect(parsePaste('POST to https://g.example/h\nkey abcDEF123456')).toEqual({ url: 'https://g.example/h', key: 'abcDEF123456', ambiguous: false });
    expect(parsePaste('https://a.example/1 https://b.example/2').ambiguous).toBe(true);
    expect(parsePaste('one two three').ambiguous).toBe(true);
    expect(parsePaste('short')).toMatchObject({ key: null, url: null });
  });
});

describe('agents with the same name added at the same moment', () => {
  /** A key store slow enough that both requests choose their id before either is saved. */
  function slowKeys(): void {
    const set = t!.secrets.set.bind(t!.secrets);
    vi.spyOn(t!.secrets, 'set').mockImplementation(async (id, key) => {
      await sleep(100);
      await set(id, key);
    });
  }

  async function expectTwo(made: { status: number; body: Agent }[], keys: string[]): Promise<void> {
    expect(made.map((r) => r.status)).toEqual([201, 201]);
    expect(made.map((r) => r.body.id).sort()).toEqual(['twin', 'twin-2']);
    // Each agent has its own key.
    for (const [i, r] of made.entries()) expect(await t!.secrets.get(r.body.id)).toBe(keys[i]);
  }

  it('two POST /api/agents both succeed with different ids', async () => {
    const { hookUrl } = await start();
    slowKeys();
    const keys = ['whk_first', 'whk_second'];
    const made = await Promise.all(keys.map((webhookKey) => t!.api<Agent>('POST', '/api/agents', { name: 'Twin', provider: 'grokbot', webhookUrl: hookUrl, webhookKey })));
    await expectTwo(made, keys);
  });

  it('two pending bots allowed together both succeed with different ids', async () => {
    const { hookUrl } = await start();
    const keys = ['whk_first', 'whk_second'];
    for (const webhookKey of keys) {
      const code = codeOf((await t!.api<GrokBotInvite>('POST', '/api/grokbot/invite')).body.message!);
      expect((await tool('join_hub', { code, name: 'Twin', webhookUrl: hookUrl, webhookKey })).isError).toBe(false);
    }
    const pending = (await t!.api<PendingGrokBot[]>('GET', '/api/grokbot/pending')).body;
    expect(pending).toHaveLength(2);
    slowKeys();
    const made = await Promise.all(pending.map((p) => t!.api<Agent>('POST', `/api/grokbot/pending/${p.id}/allow`, {})));
    await expectTwo(made, keys);
  });
});
