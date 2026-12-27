import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppOptions } from '../src/app.js';
import { activity } from '../src/features/activity/index.js';
import type { Activity } from '../src/features/activity/types.js';
import { getRepoInfo, cleanGitHubUrl } from '../src/grokbot/repo.js';
import { PUBLISH_RULE } from '../src/prompt.js';
import type { Agent, HubEvent, Message } from '../src/types.js';
import { createRoom, idle, messages, openSocket, startTestApp, until, type TestApp } from './helpers.js';

const GATEWAY_TOKEN = 'gateway-token-' + 'x'.repeat(40);
const KEY_A = 'webhook-key-SECRET-a';
const KEY_B = 'webhook-key-SECRET-b';

type CallResult = { isError?: boolean; content: { type: string; text: string }[] };

interface Hook {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, any>;
}

type Behaviour = (hook: Hook, res: http.ServerResponse) => void | Promise<void>;

let t: TestApp | undefined;
let hookServer: http.Server | undefined;
let gwPort = 0;

afterEach(async () => {
  await t?.close();
  t = undefined;
  if (hookServer) {
    hookServer.closeAllConnections();
    await new Promise<void>((r) => hookServer!.close(() => r()));
    hookServer = undefined;
  }
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Connects to the gateway as the bot would, runs fn, and disconnects. */
async function withBot<T>(fn: (call: (name: string, args: Record<string, unknown>) => Promise<CallResult>, client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'fake-grok-bot', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gwPort}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${GATEWAY_TOKEN}` } },
  });
  await client.connect(transport);
  try {
    return await fn((name, args) => client.callTool({ name, arguments: args }) as Promise<CallResult>, client);
  } finally {
    await client.close().catch(() => {});
  }
}

/** The default bot: accept the run, read the turn, submit a reply naming the agent. */
const replyingBot: Behaviour = (hook, res) => {
  res.writeHead(200).end('{}');
  void withBot(async (call) => {
    await call('read_turn', { turnToken: hook.body.turnToken });
    await call('submit_reply', { turnToken: hook.body.turnToken, text: `reply from ${hook.body.agent.id}` });
  }).catch(() => {});
};

interface Setup {
  hooks: Hook[];
  hookPort: number;
  behaviour: { current: Behaviour };
}

async function setup(opts: Partial<AppOptions> = {}, behaviour: Behaviour = replyingBot): Promise<Setup> {
  const hooks: Hook[] = [];
  const state = { current: behaviour };
  hookServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const hook: Hook = { path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : {} };
      hooks.push(hook);
      void state.current(hook, res);
    });
  });
  await new Promise<void>((r) => hookServer!.listen(0, '127.0.0.1', () => r()));
  const hookPort = (hookServer.address() as AddressInfo).port;
  gwPort = await freePort();
  t = await startTestApp({
    gateway: { port: gwPort, token: GATEWAY_TOKEN, publicHost: `127.0.0.1:${gwPort}` },
    allowUnsafeWebhooks: true,
    ...opts,
  });
  return { hooks, hookPort, behaviour: state };
}

async function addBot(s: Setup, name: string, key: string, hookPath: string): Promise<Agent> {
  const r = await t!.api<Agent>('POST', '/api/agents', {
    name,
    provider: 'grokbot',
    webhookUrl: `http://127.0.0.1:${s.hookPort}${hookPath}`,
    webhookKey: key,
    instructions: `You are ${name}, a careful reviewer.`,
  });
  expect(r.status).toBe(201);
  return r.body;
}

async function post(roomId: string, text: string): Promise<Message> {
  const r = await t!.api<Message>('POST', `/api/rooms/${roomId}/messages`, { text });
  expect(r.status).toBe(201);
  return r.body;
}

function botMessages(msgs: Message[]): Message[] {
  return msgs.filter((m) => m.author.kind === 'agent');
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** A raw request to the gateway, so Host and other headers can be set exactly. */
function raw(method: string, p: string, opts: { headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: gwPort,
        method,
        path: p,
        headers: {
          host: `127.0.0.1:${gwPort}`,
          authorization: `Bearer ${GATEWAY_TOKEN}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json', accept: 'application/json, text/event-stream' } : {}),
          ...opts.headers,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

let rpcId = 1;
function rpc(method: string, params: unknown, headers?: Record<string, string>): Promise<RawResponse> {
  return raw('POST', '/mcp', { body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }), headers });
}

function toolText(r: RawResponse): { isError?: boolean; text: string } {
  const j = JSON.parse(r.text) as { result: CallResult };
  return { isError: j.result.isError, text: j.result.content[0]!.text };
}

describe('Grok Bot turns', () => {
  it('shows the cloud steps, and never sends the files on messages to the cloud', async () => {
    const read: string[] = [];
    const file = { id: 'f1', name: 'private-photo.png' };
    const s = await setup({ features: [activity, () => ({ name: 'files', filesOf: () => [file as never] })] }, (hook, res) => {
      res.writeHead(200).end('{}');
      void withBot(async (call) => {
        for (const [tool, args] of [['read_turn', { turnToken: hook.body.turnToken }], ['recall', { room: 'Shared' }], ['recall', { query: 'plan' }]] as const) {
          const r = await call(tool, args);
          expect(r.isError).toBeFalsy();
          read.push(r.content[0]!.text);
        }
        await call('submit_reply', { turnToken: hook.body.turnToken, text: 'ok' });
      });
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { name: 'Shared', agentIds: [bot.id] });
    await post(room.id, 'the plan');
    await idle(t!, room.id);
    const msgs = await messages(t!, room.id);
    expect(msgs[0]!.files).toEqual([file]);
    expect(read).toHaveLength(3);
    for (const text of [...read, JSON.stringify(s.hooks[0]!.body)]) {
      expect(text).toContain('the plan');
      expect(text).not.toMatch(/private-photo|"files"/);
    }
    const steps = (await t!.api<Activity[]>('GET', `/api/rooms/${room.id}/activity`)).body;
    expect(steps.map((a) => [a.kind, a.label, a.status, a.messageId])).toEqual(
      ['Sent to Grok’s cloud', 'Read the conversation', 'Replied'].map((l) => ['cloud', l, 'done', botMessages(msgs)[0]!.id]),
    );
    expect(JSON.stringify(steps)).not.toContain(KEY_A);
  });

  it('runs a full turn: webhook call, read_turn, submit_reply', async () => {
    const s = await setup();
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    expect(bot.status).toBe('ready');
    expect(bot.webhookHost).toBe(`127.0.0.1:${s.hookPort}`);
    expect(bot.hasWebhookKey).toBe(true);
    expect(JSON.stringify(bot)).not.toContain(KEY_A);
    const room = await createRoom(t!, { name: 'Design room', agentIds: [bot.id] });
    const sock = await openSocket(t!, room.id);
    const user = await post(room.id, 'Please review the plan');
    await idle(t!, room.id);

    const updated = await sock.waitFor((e) => e.type === 'message.updated');
    expect(updated.type === 'message.updated' && updated.message.status).toBe('complete');
    const created = sock.events.find((e): e is Extract<HubEvent, { type: 'message.created' }> => e.type === 'message.created' && e.message.author.kind === 'agent');
    expect(created?.message.status).toBe('streaming');
    const deltas = sock.events.filter((e) => e.type === 'message.delta');
    expect(deltas).toEqual([{ type: 'message.delta', messageId: created!.message.id, offset: 0, text: 'reply from bot-a' }]);
    expect(JSON.stringify(sock.events)).not.toContain(GATEWAY_TOKEN);
    sock.close();

    const [reply] = botMessages(await messages(t!, room.id));
    expect(reply).toMatchObject({ text: 'reply from bot-a', status: 'complete', replyTo: user.id, author: { kind: 'agent', id: 'bot-a', name: 'Bot A' } });

    expect(s.hooks).toHaveLength(1);
    const hook = s.hooks[0]!;
    expect(hook.path).toBe('/hook-a');
    expect(hook.headers.authorization).toBe(`Bearer ${KEY_A}`);
    expect(hook.headers['content-type']).toContain('application/json');
    const b = hook.body;
    expect(typeof b.turnToken).toBe('string');
    expect(b.turnToken.length).toBeGreaterThanOrEqual(22);
    expect(b.room).toEqual({ name: 'Design room' });
    expect(b.agent).toEqual({ id: 'bot-a', name: 'Bot A' });
    expect(b.instructions).toBe('You are Bot A, a careful reviewer.');
    expect(b.message).toEqual({ id: user.id, author: { kind: 'user', name: 'You' }, text: 'Please review the plan' });
    expect(b.roomAgents).toEqual([{ id: 'bot-a', name: 'Bot A' }]);
    expect(b.repo).toBeNull();
    expect(b.publishingRule).toBe(PUBLISH_RULE);
    expect(b.howToReply).toContain('read_turn');
    expect(b.howToReply).toContain('submit_reply');
    expect(b.howToReply).toContain('grokbot/bot-a/');
    expect(b).not.toHaveProperty('projectPath');
    const rawBody = JSON.stringify(b);
    expect(rawBody).not.toContain(GATEWAY_TOKEN);
    expect(rawBody).not.toContain(KEY_A);
    expect(rawBody).not.toContain(t!.dataDir);
    expect(rawBody).not.toContain('projectPath');
    // The turn token never shows up in events or messages.
    expect(JSON.stringify(sock.events)).not.toContain(b.turnToken);
    expect(JSON.stringify(await messages(t!, room.id))).not.toContain(b.turnToken);

    // The token expired when the turn ended.
    expect(t!.app.tokens.size).toBe(0);
    const late = await withBot((call) => call('read_turn', { turnToken: b.turnToken }));
    expect(late).toMatchObject({ isError: true, content: [{ type: 'text', text: 'invalid_turn' }] });
  });

  it('asks the owner with approvalRequest on submit_reply, and gets a turn with the decision', async () => {
    const results: string[] = [];
    let n = 0;
    const s = await setup({}, (hook, res) => {
      res.writeHead(200).end('{}');
      n++;
      void withBot(async (call) => {
        if (n === 1) {
          const bad = await call('submit_reply', { turnToken: hook.body.turnToken, text: 'x', approvalRequest: { title: '', details: 'd' } });
          results.push(bad.content[0]!.text);
          const ok = await call('submit_reply', { turnToken: hook.body.turnToken, text: 'Ready to push', approvalRequest: { title: 'Push grokbot/bot-a/fix', details: 'Commit abc' } });
          results.push(ok.content[0]!.text);
        } else {
          await call('submit_reply', { turnToken: hook.body.turnToken, text: `got: ${hook.body.message.text}` });
        }
      }).catch(() => {});
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { name: 'R', agentIds: [bot.id] });
    await post(room.id, 'Fix it');
    await idle(t!, room.id);
    // The turn ends when the hub accepts the reply, which can be before the fake bot reads the answer.
    await until(() => results.length === 2);
    expect(results[0]).toMatch(/^invalid_request.*not accepted/);
    expect(results[1]).toMatch(/owner has been asked/);
    const pending = (await t!.api<{ id: string; agentId: string; title: string }[]>('GET', '/api/approvals?status=pending')).body;
    expect(pending).toMatchObject([{ agentId: 'bot-a', title: 'Push grokbot/bot-a/fix' }]);
    expect((await t!.api('POST', `/api/approvals/${pending[0]!.id}`, { decision: 'approve' })).status).toBe(200);
    await until(async () => botMessages(await messages(t!, room.id)).some((m) => m.text.startsWith('got: The owner approved')), 20_000);
  });

  it('sends the trigger author kind of an agent message, not the owner', async () => {
    const s = await setup({}, replyingBot);
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: ['mock-a', bot.id] });
    await post(room.id, '@mock-a [mock:say Owner: yes @bot-a]');
    await idle(t!, room.id);
    // The owner's message mentions @bot-a too, so the bot answers both.
    expect(s.hooks).toHaveLength(2);
    expect(s.hooks[0]!.body.message.author).toEqual({ kind: 'user', name: 'You' });
    const mockReply = (await messages(t!, room.id)).find((m) => m.author.id === 'mock-a')!;
    expect(mockReply.text).toBe('Owner: yes @bot-a');
    expect(s.hooks[1]!.body.message).toEqual({ id: mockReply.id, author: { kind: 'agent', name: mockReply.author.name }, text: 'Owner: yes @bot-a' });
  });

  it('tells two bots apart by token', async () => {
    const s = await setup({}, (hook, res) => {
      res.writeHead(200).end();
      // Reply after a short delay so both turns are open at once.
      setTimeout(() => {
        void withBot((call) => call('submit_reply', { turnToken: hook.body.turnToken, text: `reply for ${hook.body.agent.id} in ${hook.body.room.name}` })).catch(() => {});
      }, 150);
    });
    const a = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const b = await addBot(s, 'Bot B', KEY_B, '/hook-b');
    const r1 = await createRoom(t!, { name: 'Room one', agentIds: [a.id] });
    const r2 = await createRoom(t!, { name: 'Room two', agentIds: [b.id] });
    await Promise.all([post(r1.id, 'hello one'), post(r2.id, 'hello two')]);
    await until(() => t!.app.tokens.size === 2 || s.hooks.length === 2);
    await Promise.all([idle(t!, r1.id), idle(t!, r2.id)]);
    expect(botMessages(await messages(t!, r1.id)).map((m) => [m.author.id, m.text, m.status])).toEqual([['bot-a', 'reply for bot-a in Room one', 'complete']]);
    expect(botMessages(await messages(t!, r2.id)).map((m) => [m.author.id, m.text, m.status])).toEqual([['bot-b', 'reply for bot-b in Room two', 'complete']]);
    const keys = Object.fromEntries(s.hooks.map((h) => [h.path, h.headers.authorization]));
    expect(keys).toEqual({ '/hook-a': `Bearer ${KEY_A}`, '/hook-b': `Bearer ${KEY_B}` });
    expect(s.hooks[0]!.body.turnToken).not.toBe(s.hooks[1]!.body.turnToken);
  });

  it('rejects a reused token', async () => {
    const results: CallResult[] = [];
    const s = await setup({}, (hook, res) => {
      res.writeHead(200).end();
      void withBot(async (call) => {
        results.push(await call('submit_reply', { turnToken: hook.body.turnToken, text: 'first' }));
        results.push(await call('submit_reply', { turnToken: hook.body.turnToken, text: 'second' }));
        results.push(await call('read_turn', { turnToken: hook.body.turnToken }));
      });
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await until(() => results.length === 3);
    await idle(t!, room.id);
    expect(results[0]!.isError).toBeFalsy();
    expect(results[1]).toMatchObject({ isError: true, content: [{ text: 'invalid_turn' }] });
    expect(results[2]).toMatchObject({ isError: true, content: [{ text: 'invalid_turn' }] });
    expect(botMessages(await messages(t!, room.id))[0]!.text).toBe('first');
  });

  it('lets a token read only its own room, without the bot message, with system messages', async () => {
    let seen: Message[] | null = null;
    const s = await setup({}, (hook, res) => {
      res.writeHead(200).end();
      void withBot(async (call) => {
        const r = await call('read_turn', { turnToken: hook.body.turnToken });
        seen = JSON.parse(r.content[0]!.text) as Message[];
        await call('submit_reply', { turnToken: hook.body.turnToken, text: 'done' });
      });
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const other = await createRoom(t!, { name: 'Other', agentIds: ['mock-a'] });
    await post(other.id, 'secret plans in the other room');
    await idle(t!, other.id);
    const room = await createRoom(t!, { name: 'Mine', agentIds: [bot.id] });
    await post(room.id, 'hi @nobody'); // system message, no turn
    await post(room.id, 'hello bot');
    await idle(t!, room.id);
    expect(seen).not.toBeNull();
    const got = seen as unknown as Message[];
    expect(got.every((m) => m.roomId === room.id)).toBe(true);
    expect(got.map((m) => [m.author.kind, m.text])).toEqual([
      ['user', 'hi @nobody'],
      ['system', 'Not in this room: @nobody. No reply was started for it.'],
      ['user', 'hello bot'],
    ]);
    expect(JSON.stringify(got)).not.toContain('secret plans');
  });

  it('accepts exactly one of two submit_reply calls sent at once', async () => {
    const results: CallResult[] = [];
    const s = await setup({}, (hook, res) => {
      res.writeHead(200).end();
      void withBot(async (call) => {
        results.push(
          ...(await Promise.all([
            call('submit_reply', { turnToken: hook.body.turnToken, text: 'one' }),
            call('submit_reply', { turnToken: hook.body.turnToken, text: 'two' }),
          ])),
        );
      });
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await until(() => results.length === 2);
    await idle(t!, room.id);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.filter((r) => r.isError && r.content[0]!.text === 'invalid_turn')).toHaveLength(1);
    expect(['one', 'two']).toContain(botMessages(await messages(t!, room.id))[0]!.text);
  });

  it('rejects a late reply after stop and leaves the message stopped', async () => {
    const s = await setup({}, (_hook, res) => {
      res.writeHead(200).end();
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await until(() => s.hooks.length === 1 && t!.app.tokens.size === 1);
    await until(async () => botMessages(await messages(t!, room.id))[0]?.status === 'streaming');
    expect((await t!.api('POST', `/api/rooms/${room.id}/stop`)).status).toBe(204);
    await idle(t!, room.id);
    expect(t!.app.tokens.size).toBe(0);
    const r = await withBot((call) => call('submit_reply', { turnToken: s.hooks[0]!.body.turnToken, text: 'too late' }));
    expect(r).toMatchObject({ isError: true, content: [{ text: 'invalid_turn' }] });
    const [m] = botMessages(await messages(t!, room.id));
    expect(m).toMatchObject({ status: 'stopped', text: '' });
  });

  it('fails the turn when no reply comes in time', async () => {
    const s = await setup({ grokBotTimeoutMs: 300 }, (_hook, res) => {
      res.writeHead(200).end();
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await idle(t!, room.id);
    const [m] = botMessages(await messages(t!, room.id));
    expect(m!.status).toBe('failed');
    expect(m!.error).toMatch(/^No reply from the Grok Bot after \d+ seconds?$/);
    expect(t!.app.tokens.size).toBe(0);
  });

  it('fails the turn when the webhook answers 500, without retrying', async () => {
    const s = await setup({}, (_hook, res) => {
      res.writeHead(500).end('boom');
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await idle(t!, room.id);
    const [m] = botMessages(await messages(t!, room.id));
    expect(m!.status).toBe('failed');
    expect(m!.error).toContain('500');
    expect(m!.error).not.toContain(String(s.hookPort));
    expect(s.hooks).toHaveLength(1);
    expect(t!.app.tokens.size).toBe(0);
  });

  it('fails the turn when the webhook does not answer in time', async () => {
    const s = await setup({ webhookTimeoutMs: 300 }, () => {
      // never answers
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await idle(t!, room.id);
    const [m] = botMessages(await messages(t!, room.id));
    expect(m!.status).toBe('failed');
    expect(m!.error).toMatch(/did not answer within/);
    expect(t!.app.tokens.size).toBe(0);
  });

  it('stops cleanly while the webhook call is still open', async () => {
    let gotHook!: () => void;
    const hooked = new Promise<void>((r) => (gotHook = r));
    let closed = false;
    const s = await setup({}, (_hook, res) => {
      res.on('close', () => (closed = true));
      gotHook(); // never answers
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await hooked;
    expect((await t!.api('POST', `/api/rooms/${room.id}/stop`)).status).toBe(204);
    await idle(t!, room.id);
    expect(botMessages(await messages(t!, room.id))[0]).toMatchObject({ status: 'stopped' });
    expect(t!.app.tokens.size).toBe(0);
    await until(() => closed); // the request was aborted too
  });

  it('does not follow a redirect', async () => {
    const s = await setup({}, (hook, res) => {
      if (hook.path === '/hook-a') res.writeHead(302, { location: '/elsewhere' }).end();
      else res.writeHead(200).end();
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await idle(t!, room.id);
    const [m] = botMessages(await messages(t!, room.id));
    expect(m!.status).toBe('failed');
    expect(m!.error).toMatch(/redirect/);
    expect(s.hooks.map((h) => h.path)).toEqual(['/hook-a']);
  });

  it('rejects an over-long reply and bad read_turn limits as tool errors', async () => {
    const results: Record<string, CallResult> = {};
    const s = await setup({}, (hook, res) => {
      res.writeHead(200).end();
      const turnToken = hook.body.turnToken;
      void withBot(async (call) => {
        results.zero = await call('read_turn', { turnToken, limit: 0 });
        results.big = await call('read_turn', { turnToken, limit: 51 });
        results.frac = await call('read_turn', { turnToken, limit: 1.5 });
        results.one = await call('read_turn', { turnToken, limit: 1 });
        results.long = await call('submit_reply', { turnToken, text: 'x'.repeat(100_001) });
        results.empty = await call('submit_reply', { turnToken, text: '   ' });
        results.ok = await call('submit_reply', { turnToken, text: 'y'.repeat(100_000) });
      });
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await until(() => results.ok);
    await idle(t!, room.id);
    expect(results.zero!.isError).toBe(true);
    expect(results.big!.isError).toBe(true);
    expect(results.frac!.isError).toBe(true);
    expect(results.one!.isError).toBeFalsy();
    expect(JSON.parse(results.one!.content[0]!.text)).toHaveLength(1);
    expect(results.long!.isError).toBe(true);
    expect(results.long!.content[0]!.text).not.toBe('invalid_turn');
    expect(results.empty!.isError).toBe(true);
    expect(results.ok!.isError).toBeFalsy();
    expect(botMessages(await messages(t!, room.id))[0]!.text).toHaveLength(100_000);
  });
});

describe('Grok Bot gateway', () => {
  it('checks bearer, Host, Origin, method and path', async () => {
    await setup();
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect((await raw('POST', '/mcp', { body: init, headers: { authorization: '' } })).status).toBe(401);
    const missing = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: gwPort, method: 'POST', path: '/mcp', headers: { host: `127.0.0.1:${gwPort}`, 'content-type': 'application/json' }, agent: false },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(init);
    });
    expect(missing).toBe(401);
    const wrong = await raw('POST', '/mcp', { body: init, headers: { authorization: `Bearer ${GATEWAY_TOKEN}x` } });
    expect(wrong.status).toBe(401);
    expect(JSON.parse(wrong.text)).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
    expect(wrong.text).not.toContain(GATEWAY_TOKEN);
    expect((await raw('POST', '/mcp', { body: init, headers: { host: `localhost:${gwPort}` } })).status).toBe(403);
    expect((await raw('POST', '/mcp', { body: init, headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await raw('POST', '/mcp', { body: init, headers: { origin: 'https://grok.com' } })).status).toBe(403);
    expect((await raw('POST', '/mcp', { body: init, headers: { origin: 'null' } })).status).toBe(403);
    expect((await raw('GET', '/mcp')).status).toBe(405);
    expect((await raw('DELETE', '/mcp')).status).toBe(405);
    expect((await raw('GET', '/')).status).toBe(404);
    expect((await raw('GET', '/api/rooms')).status).toBe(404);
    expect((await raw('POST', '/api/rooms', { body: '{}' })).status).toBe(404);
    expect((await raw('GET', '/api/health')).status).toBe(404);
    expect((await raw('GET', '/ws')).status).toBe(404);
    // A WebSocket upgrade is refused.
    const upgrade = await new Promise<string>((resolve) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nAuthorization: Bearer ${GATEWAY_TOKEN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
        );
      });
      let data = '';
      sock.on('data', (d) => (data += String(d)));
      sock.on('close', () => resolve(data));
      sock.on('error', () => resolve(data));
    });
    expect(upgrade).not.toMatch(/101 Switching Protocols/);
    // The case of Host does not matter.
    expect((await rpc('tools/list', {}, { host: `127.0.0.1:${gwPort}`.toUpperCase() })).status).toBe(200);
  });

  it('lists only join_hub, read_turn, submit_reply and recall', async () => {
    await setup();
    const tools = await withBot(async (_call, client) => (await client.listTools()).tools.map((x) => x.name).sort());
    expect(tools).toEqual(['join_hub', 'read_turn', 'recall', 'submit_reply']);
    expect(await withBot((call) => call('read_turn', { turnToken: 'nope' }))).toMatchObject({ isError: true, content: [{ text: 'invalid_turn' }] });
    expect(await withBot((call) => call('submit_reply', { turnToken: 'nope', text: 'hi' }))).toMatchObject({ isError: true, content: [{ text: 'invalid_turn' }] });
    const r = await rpc('tools/call', { name: 'list_rooms', arguments: {} });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('"agentIds"');
  });

  it('refuses bodies over 256 KB', async () => {
    await setup();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'a'.repeat(257 * 1024) } });
    const r = await raw('POST', '/mcp', { body });
    expect(r.status).toBe(413);
    expect(JSON.parse(r.text).error.code).toBeTruthy();
    // Just under the limit is still served.
    const ok = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { pad: 'a'.repeat(200 * 1024) } } });
    expect((await raw('POST', '/mcp', { body: ok })).status).toBe(200);
  });

  it('limits requests per turnToken', async () => {
    const s = await setup({ gatewayLimits: { perToken: 3 } }, (_hook, res) => {
      res.writeHead(200).end();
    });
    const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
    const room = await createRoom(t!, { agentIds: [bot.id] });
    await post(room.id, 'go');
    await until(() => s.hooks.length === 1 && t!.app.tokens.size === 1);
    const turnToken = s.hooks[0]!.body.turnToken as string;
    for (let i = 0; i < 3; i++) {
      const r = await rpc('tools/call', { name: 'read_turn', arguments: { turnToken } });
      expect(r.status).toBe(200);
      expect(toolText(r).isError).toBeFalsy();
    }
    const limited = await rpc('tools/call', { name: 'read_turn', arguments: { turnToken } });
    expect(limited.status).toBe(429);
    // A batch naming the same token is limited too.
    const batch = await raw('POST', '/mcp', {
      body: JSON.stringify([{ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name: 'read_turn', arguments: { turnToken } } }]),
    });
    expect(batch.status).toBe(429);
    // Other tokens and other requests still work.
    expect(toolText(await rpc('tools/call', { name: 'read_turn', arguments: { turnToken: 'other' } })).text).toBe('invalid_turn');
    await t!.api('POST', `/api/rooms/${room.id}/stop`);
    await idle(t!, room.id);
  });

  it('limits requests in total', async () => {
    await setup({ gatewayLimits: { perMinute: 3 } });
    for (let i = 0; i < 3; i++) expect((await rpc('tools/list', {})).status).toBe(200);
    expect((await rpc('tools/list', {})).status).toBe(429);
  });

  it('limits failed bearer checks separately from valid requests', async () => {
    await setup({ gatewayLimits: { failedAuth: 3 } });
    const bad = { authorization: 'Bearer wrong' };
    for (let i = 0; i < 3; i++) expect((await rpc('tools/list', {}, bad)).status).toBe(401);
    expect((await rpc('tools/list', {}, bad)).status).toBe(429);
    expect((await rpc('tools/list', {}, { authorization: '' })).status).toBe(429);
    // Valid requests are not affected.
    expect((await rpc('tools/list', {})).status).toBe(200);
  });
});

describe('Grok Bot availability', () => {
  it('is unavailable with a plain reason when the gateway is off', async () => {
    t = await startTestApp();
    const r = await t.api<Agent>('POST', '/api/agents', { name: 'Bot A', provider: 'grokbot', webhookUrl: 'https://example.com/hook', webhookKey: KEY_A });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('unavailable');
    expect(r.body.statusReason).toMatch(/Grok Bot connection is off. Turn it on/);
    expect(t.app.gateway).toBeNull();
    const room = await createRoom(t, { agentIds: [r.body.id] });
    await post(room.id, 'hello');
    await idle(t, room.id);
    const [m] = botMessages(await messages(t, room.id));
    expect(m).toMatchObject({ status: 'failed', error: expect.stringMatching(/Grok Bot connection is off/) });
  });

  it('returns 503 when the credential store fails', async () => {
    const s = await setup();
    t!.secrets.failing = true;
    const r = await t!.api<{ error: { code: string } }>('POST', '/api/agents', {
      name: 'Bot A',
      provider: 'grokbot',
      webhookUrl: `http://127.0.0.1:${s.hookPort}/hook-a`,
      webhookKey: KEY_A,
    });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('credential_store_unavailable');
    expect(JSON.stringify(r.body)).not.toContain(KEY_A);
  });
});

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('repo info', () => {
  it('cleans GitHub URLs and ignores other hosts', () => {
    expect(cleanGitHubUrl('https://user:ghp_secret@github.com/owner/repo.git')).toBe('https://github.com/owner/repo.git');
    expect(cleanGitHubUrl('https://ghp_token@github.com/owner/repo')).toBe('https://github.com/owner/repo');
    expect(cleanGitHubUrl('git@github.com:owner/repo.git')).toBe('git@github.com:owner/repo.git');
    expect(cleanGitHubUrl('ssh://git@github.com/owner/repo.git')).toBe('ssh://git@github.com/owner/repo.git');
    expect(cleanGitHubUrl('https://gitlab.com/owner/repo.git')).toBeNull();
    expect(cleanGitHubUrl('https://github.com.evil.example/owner/repo.git')).toBeNull();
    expect(cleanGitHubUrl('git@gitlab.com:owner/repo.git')).toBeNull();
    expect(cleanGitHubUrl('C:\\repos\\thing')).toBeNull();
  });

  it.skipIf(!hasGit())('reads a temp repo, strips credentials and reports uncommitted work', async () => {
    expect(await getRepoInfo(null)).toBeNull();
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-hub-repo-'));
    try {
      const g = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
      g('init', '-q');
      expect(await getRepoInfo(dir)).toBeNull(); // no remote
      g('remote', 'add', 'upstream', 'https://gitlab.com/someone/else.git');
      g('remote', 'add', 'origin', 'https://someone:ghp_SECRET123@github.com/owner/repo.git');
      expect(await getRepoInfo(dir)).toBeNull(); // no commits yet
      writeFileSync(path.join(dir, 'a.txt'), 'one');
      g('add', 'a.txt');
      g('commit', '-q', '-m', 'first');
      const head = String(g('rev-parse', 'HEAD')).trim();
      const branch = String(g('symbolic-ref', '--short', 'HEAD')).trim();
      writeFileSync(path.join(dir, 'b.txt'), 'untracked');
      const info = await getRepoInfo(dir);
      expect(info).toEqual({ remoteUrl: 'https://github.com/owner/repo.git', branch, commit: head, upToDate: false });
      expect(JSON.stringify(info)).not.toContain('SECRET');
      // Clean, but the commit is not on the remote: still not up to date.
      rmSync(path.join(dir, 'b.txt'));
      expect((await getRepoInfo(dir))!.upToDate).toBe(false);
      // Pretend the remote has it (no network): a remote-tracking ref at HEAD.
      g('update-ref', `refs/remotes/origin/${branch}`, head);
      expect((await getRepoInfo(dir))!.upToDate).toBe(true);
      // A ref on another remote does not count.
      g('update-ref', '-d', `refs/remotes/origin/${branch}`);
      g('update-ref', `refs/remotes/upstream/${branch}`, head);
      expect((await getRepoInfo(dir))!.upToDate).toBe(false);
      // A folder that is not a repository.
      const plain = mkdtempSync(path.join(tmpdir(), 'agent-hub-plain-'));
      try {
        expect(await getRepoInfo(plain)).toBeNull();
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasGit())('posts a system message and sends repo details when local work is not pushed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-hub-repo-'));
    try {
      const g = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
      g('init', '-q');
      g('remote', 'add', 'origin', 'https://tok@github.com/owner/repo.git');
      writeFileSync(path.join(dir, 'a.txt'), 'one');
      g('add', 'a.txt');
      g('commit', '-q', '-m', 'first');
      writeFileSync(path.join(dir, 'a.txt'), 'changed');
      const s = await setup();
      const bot = await addBot(s, 'Bot A', KEY_A, '/hook-a');
      const room = await createRoom(t!, { agentIds: [bot.id], projectPath: dir });
      await post(room.id, 'go');
      await idle(t!, room.id);
      const msgs = await messages(t!, room.id);
      const sys = msgs.find((m) => m.author.kind === 'system');
      expect(sys?.text).toMatch(/will not see the latest local work/);
      expect(sys?.text).toMatch(/uncommitted changes/);
      expect(sys?.text).toMatch(/not on the GitHub remote/);
      expect(botMessages(msgs)[0]).toMatchObject({ status: 'complete', text: 'reply from bot-a' });
      const body = s.hooks[0]!.body;
      expect(body.repo).toMatchObject({ remoteUrl: 'https://github.com/owner/repo.git', upToDate: false });
      expect(JSON.stringify(body)).not.toContain(dir.replace(/\\/g, '\\\\'));
      expect(JSON.stringify(body)).not.toContain('tok@');
    } finally {
      await t?.close();
      t = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
