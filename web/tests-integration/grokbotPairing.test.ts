// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import { rawSocket, startHarness, waitFor, type Harness } from './helpers';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const TOKEN = '2madeUpTokenForTests_0123456789abcdef';
const KEY = 'made-up-webhook-key-0123456789';
const HOOK = 'https://hooks.grok.example/routines/abc';

async function fake(path: string, body: object) {
  const res = await fetch(`${h.server.url}/__fake/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return res.json();
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof ApiError ? e.code : String(e);
  }
}

describe('ngrok token in the app (fake hub, contract v1.21)', () => {
  it('takes the token or the whole command, never returns it, and refuses anything else without repeating it', async () => {
    h = await startHarness();
    expect((await h.api.grokbotConnection()).hasNgrokToken).toBe(false);
    expect(await code(h.api.grokbotSetNgrokToken('not a token at all'))).toBe('invalid_ngrok_token');
    const c = await h.api.grokbotSetNgrokToken(`"C:\\Tools\\ngrok.exe" config add-authtoken ${TOKEN}`);
    expect(c.hasNgrokToken).toBe(true);
    expect(JSON.stringify(c)).not.toContain(TOKEN);
    expect(h.logs.join('\n')).not.toContain(TOKEN);
    expect((await h.api.grokbotDeleteNgrokToken()).hasNgrokToken).toBe(false);
  });

  it('a refused stored token fails turning on with ngrok_signed_out and asks to paste again', async () => {
    h = await startHarness({ grokbotConnection: 'off', grokbotConnectMs: 20 });
    await h.api.grokbotSetNgrokToken(TOKEN);
    await fake('grokbot-connection', { refuseToken: true });
    const c = await h.api.grokbotConnectionOn({ autoStart: false });
    expect(c.state).toBe('failed');
    expect(c.error?.code).toBe('ngrok_signed_out');
    expect(c.error?.message).toMatch(/did not accept the token you pasted/);
  });
});

describe('adding a Grok Bot by one message (fake hub, contract v1.22)', () => {
  it('window, join, two pastes, Allow, with events; the key never comes back', async () => {
    h = await startHarness();
    const s = rawSocket(h.server.wsUrl());
    await s.opened;
    const inv = await h.api.grokbotOpenInvite();
    expect(inv.open).toBe(true);
    expect(inv.message).toMatch(/Pairing code: [2-9A-Z]{4}-[2-9A-Z]{4}/);
    expect((await h.api.grokbotInvite()).message).toBeNull();
    // A wrong code changes nothing in the app.
    expect(await fake('grokbot-join', { code: 'AAAA-AAAA', name: 'x' })).toMatchObject({ error: expect.stringMatching(/^invalid_code/) });
    expect(await h.api.grokbotPending()).toEqual([]);
    const ok = await fake('grokbot-join', { code: 'current', name: '<b>Bot</b>' });
    expect(ok.text).toMatch(/waiting/);
    expect((await h.api.grokbotInvite()).open).toBe(false);
    const [p] = await h.api.grokbotPending();
    expect(p).toMatchObject({ name: '<b>Bot</b>', missing: ['url', 'key'] });
    await waitFor(() => s.events.some((e) => e.type === 'grokbot.pending'), 2000, 'pending event');
    expect(await code(h.api.grokbotPaste(p.id, 'hello there friend'))).toBe('nothing_recognised');
    expect(await code(h.api.grokbotAllow(p.id))).toBe('missing_webhook');
    expect((await h.api.grokbotPaste(p.id, HOOK)).missing).toEqual(['key']);
    const done = await h.api.grokbotPaste(p.id, `Authorization: Bearer ${KEY}`);
    expect(done.missing).toEqual([]);
    expect(JSON.stringify(done)).not.toContain(KEY);
    const agent = await h.api.grokbotAllow(p.id);
    expect(agent).toMatchObject({ provider: 'grokbot', name: '<b>Bot</b>', webhookHost: 'hooks.grok.example' });
    expect((await h.api.rooms()).some((r) => r.agentIds.includes(agent.id))).toBe(false);
    await waitFor(() => s.events.some((e) => e.type === 'grokbot.pending.deleted'), 2000, 'deleted event');
    expect(JSON.stringify(s.events)).not.toContain(KEY);
    expect(h.logs.join('\n')).not.toContain(KEY);
    s.close();
  });

  it('connection off gives connection_off; refusing and a restart drop the bot', async () => {
    h = await startHarness({ grokbotConnection: 'off' });
    expect(await code(h.api.grokbotOpenInvite())).toBe('connection_off');
    await h.close();
    h = await startHarness();
    await h.api.grokbotOpenInvite();
    await fake('grokbot-join', { code: 'current', name: 'A' });
    const [a] = await h.api.grokbotPending();
    await h.api.grokbotRefuse(a.id);
    expect(await h.api.grokbotPending()).toEqual([]);
    await h.api.grokbotOpenInvite();
    await fake('grokbot-join', { code: 'current', name: 'B', webhookUrl: HOOK, webhookKey: KEY });
    expect((await h.api.grokbotPending())[0].missing).toEqual([]);
    await fake('grokbot-pairing', { restart: true });
    expect(await h.api.grokbotPending()).toEqual([]);
  });
});
