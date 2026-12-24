// One-button agents: options, add by provider, delete at any moment (docs/PROTOCOL.md).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Detection, Driver } from '../src/adapters/types.js';
import { ClaudeAdapter, GEMINI_CANNOT_TELL, signInKind } from '../src/adapters/vendors.js';
import type { Agent, AgentOption, Approval, Message, Room } from '../src/types.js';
import { createRoom, messages, openSocket, startTestApp, until, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await t?.close();
  t = undefined;
});

class FakeDriver implements Driver {
  calls = 0;
  gate: Promise<void> = Promise.resolve();
  constructor(
    readonly provider: 'claude' | 'gpt' | 'gemini',
    public result: Detection,
  ) {}
  async detect(): Promise<Detection> {
    this.calls++;
    await this.gate;
    return this.result;
  }
  async run(): Promise<never> {
    throw new Error('not used');
  }
}

function fakes() {
  return {
    claude: new FakeDriver('claude', { available: true, reason: null, model: null }),
    gpt: new FakeDriver('gpt', { available: false, reason: 'Codex CLI is not signed in. Run `codex login` and sign in with your ChatGPT plan', model: null, kind: 'not_signed_in' }),
    gemini: new FakeDriver('gemini', { available: false, reason: 'Gemini CLI is not installed', model: null, kind: 'not_installed' }),
  };
}

describe('agent options', () => {
  it('lists claude, gpt and gemini in order with state, reason, defaults, agents and setup; no Grok CLI', async () => {
    const d = fakes();
    t = await startTestApp({ drivers: d });
    const r = await t.api<AgentOption[]>('GET', '/api/agent-options');
    expect(r.status).toBe(200);
    expect(r.body.map((o) => o.provider)).toEqual(['claude', 'gpt', 'gemini']);
    const [claude, gpt, gemini] = r.body;
    expect(claude).toMatchObject({ state: 'ready', reason: null, version: null, defaults: { id: 'claude-2', name: 'Claude', model: null }, agentIds: ['claude'] });
    expect(gpt).toMatchObject({ state: 'not_signed_in', reason: expect.stringMatching(/not signed in/), agentIds: ['gpt'] });
    expect(gemini).toMatchObject({ state: 'not_installed', reason: 'Gemini CLI is not installed' });
    expect(claude!.setup.install.url).toBe('https://code.claude.com/docs');
    expect(gpt!.setup).toMatchObject({ install: { command: 'npm install -g @openai/codex' }, signIn: { command: 'codex login' } });
    expect(gemini!.setup.install.command).toBe('npm install -g @google/gemini-cli');
    // Browser session only.
    expect((await t.api('GET', '/api/agent-options', undefined, { authorization: `Bearer ${t.ownerKey}` })).status).toBe(401);
    expect((await t.api('POST', '/api/agent-options/refresh', undefined, { authorization: '' })).status).toBe(401);
  });

  it('refresh checks again, shows checking meanwhile, and sends agent-options.updated', async () => {
    const d = fakes();
    t = await startTestApp({ drivers: d });
    const sock = await openSocket(t);
    let open!: () => void;
    d.gemini.gate = new Promise((r) => (open = r));
    d.gemini.result = { available: true, reason: null, model: null };
    const pending = t.api<AgentOption[]>('POST', '/api/agent-options/refresh');
    await until(async () => (await t!.api<AgentOption[]>('GET', '/api/agent-options')).body.every((o) => o.state === 'checking'));
    open();
    const r = await pending;
    expect(r.status).toBe(200);
    expect(r.body.find((o) => o.provider === 'gemini')!.state).toBe('ready');
    await sock.waitFor((e) => e.type === 'agent-options.updated' && e.options.some((o) => o.provider === 'gemini' && o.state === 'ready'));
    sock.close();
  });

  it('a real adapter reports not_installed when the CLI is missing; sign-in problems are classified', async () => {
    const a = new ClaudeAdapter({ PATH: '', Path: '' });
    expect(await a.detect()).toMatchObject({ available: false, kind: 'not_installed', reason: 'Claude Code is not installed' });
    expect(signInKind('Claude Code is not signed in. Run `claude` once and sign in with your Claude plan')).toBe('not_signed_in');
    expect(signInKind('Codex CLI is not signed in. Run `codex login` and sign in with your ChatGPT plan')).toBe('not_signed_in');
    expect(signInKind(GEMINI_CANNOT_TELL)).toBe('not_signed_in');
    expect(signInKind('Claude Code is set up to use an API key, which may be billed. Remove the key or apiKeyHelper from its settings and sign in with your Claude plan')).toBe('error');
    expect(signInKind('Could not tell how Codex CLI is signed in, so it is not used')).toBe('error');
  });
});

describe('add by provider', () => {
  it('{ provider } returns the existing agent with 200; another: true adds one; explicit fields work as before', async () => {
    t = await startTestApp({ drivers: fakes() });
    const same = await t.api<Agent>('POST', '/api/agents', { provider: 'claude' });
    expect(same.status).toBe(200);
    expect(same.body.id).toBe('claude');
    const before = (await t.api<Agent[]>('GET', '/api/agents')).body.length;
    expect((await t.api<Agent[]>('GET', '/api/agents')).body.length).toBe(before);
    const more = await t.api<Agent>('POST', '/api/agents', { provider: 'claude', another: true });
    expect(more.status).toBe(201);
    expect(more.body).toMatchObject({ id: 'claude-2', name: 'Claude', provider: 'claude', model: null, instructions: '' });
    const opts = (await t.api<AgentOption[]>('GET', '/api/agent-options')).body;
    expect(opts[0]).toMatchObject({ agentIds: ['claude', 'claude-2'], defaults: { id: 'claude-3' } });
    const named = await t.api<Agent>('POST', '/api/agents', { provider: 'claude', name: 'Reviewer', instructions: 'Review' });
    expect(named.status).toBe(201);
    expect(named.body.id).toBe('reviewer');
    expect((await t.api('POST', '/api/agents', { provider: 'claude', another: 'yes' })).status).toBe(400);
    // Grok Bots and the Grok CLI are not one-button providers.
    expect((await t.api('POST', '/api/agents', { provider: 'grokbot' })).status).toBe(400);
    expect((await t.api('POST', '/api/agents', { provider: 'grok' })).status).toBe(400);
  });

  it('creates the default agent when none exists, after the owner deleted it', async () => {
    t = await startTestApp({ drivers: fakes() });
    expect((await t.api('DELETE', '/api/agents/gemini')).status).toBe(204);
    const r = await t.api<Agent>('POST', '/api/agents', { provider: 'gemini' });
    expect(r.status).toBe(201);
    // Deleted ids are never reused.
    expect(r.body).toMatchObject({ id: 'gemini-2', name: 'Gemini', provider: 'gemini' });
  });
});

describe('delete at any moment', () => {
  async function connect(token: string): Promise<Client> {
    const c = new Client({ name: 'tester', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${t!.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  }

  it('expires the deleted agent\'s pending approvals', async () => {
    t = await startTestApp({ drivers: fakes() });
    const room = await createRoom(t, { agentIds: ['mock-a', 'claude'] });
    const ap = t.app.hub.requestApproval('claude', room.id, { title: 'Push', details: 'Push it' });
    expect(ap.status).toBe('pending');
    expect((await t.api('DELETE', '/api/agents/claude')).status).toBe(204);
    const all = (await t.api<Approval[]>('GET', '/api/approvals')).body;
    expect(all.find((a) => a.id === ap.id)).toMatchObject({ status: 'expired', note: 'The agent was deleted' });
  });

  it('stops a team whose lead is deleted, keeps its messages and tells the parent room why', async () => {
    t = await startTestApp({ mockSlowMs: 60_000 });
    const parent = await createRoom(t, { name: 'Parent' });
    const owner = await connect(t.ownerKey);
    const r = (await owner.callTool({
      name: 'start_team',
      arguments: { roomId: parent.id, name: 'Work', goal: '[mock:slow]', members: [{ name: 'Lead', provider: 'mock', instructions: 'Lead it' }, { agentId: 'mock-b' }] },
    })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError, r.content[0]!.text).toBeFalsy();
    const team = JSON.parse(r.content[0]!.text) as Room;
    const lead = team.agentIds[0]!;
    // Wait until the lead's turn is running.
    await until(async () => (await messages(t!, team.id)).some((m) => m.author.id === lead && m.status === 'streaming'));
    expect((await t.api('DELETE', `/api/agents/${lead}`)).status).toBe(204);
    const rooms = (await t.api<Room[]>('GET', '/api/rooms')).body;
    expect(rooms.find((x) => x.id === team.id)!.team!.status).toBe('stopped');
    const pm = await messages(t, parent.id);
    expect(pm.some((m) => m.author.kind === 'system' && m.text.includes(`Team ${team.id} was stopped because its lead @${lead} was deleted`))).toBe(true);
    const tm = await until(async () => {
      const list = await messages(t!, team.id);
      return list.find((m) => m.author.id === lead && m.status === 'stopped') ? list : null;
    });
    expect(tm.some((m: Message) => m.author.id === lead)).toBe(true);
  });

  it('a Grok Bot: deleting it removes its key and makes its turn token invalid', async () => {
    t = await startTestApp();
    await t.app.hub.createAgent({ name: 'Bot', provider: 'grokbot', webhookUrl: 'https://example.com/hook', webhookKey: 'secret-key' });
    expect(await t.secrets.get('bot')).toBe('secret-key');
    const room = await createRoom(t, { agentIds: ['mock-a', 'bot'] });
    const { token } = t.app.tokens.issue({ roomId: room.id, agentId: 'bot', messageId: 'm1' });
    expect(t.app.tokens.peek(token)).not.toBeNull();
    expect((await t.api('DELETE', '/api/agents/bot')).status).toBe(204);
    expect(await t.secrets.get('bot')).toBeNull();
    expect(t.app.tokens.peek(token)).toBeNull();
    expect(t.app.tokens.submit(token, 'late reply')).toBe(false);
    expect((await t.api<Room[]>('GET', '/api/rooms')).body.find((x) => x.id === room.id)!.agentIds).toEqual(['mock-a']);
  });
});
