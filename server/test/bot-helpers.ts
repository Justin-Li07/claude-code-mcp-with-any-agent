// Shared by the tests of "Grok Bot code: review first, merge after": local bare repositories and
// scripted mock agents that call the hub's MCP tools as real agents do.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll } from 'vitest';
import type { AppOptions } from '../src/app.js';
import type { TurnInput, TurnResult } from '../src/adapters/types.js';
import type { AfkSession, Message, Room } from '../src/types.js';
import { createRoom, messages, startTestApp, until, type TestApp } from './helpers.js';

export const BRANCH = 'grokbot/bot/feature';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

export interface Reply {
  isError: boolean;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}
export type Tool = (name: string, args?: Record<string, unknown>) => Promise<Reply>;
/** What a mock agent does in one turn. Returns its reply. */
export type Step = (input: TurnInput, tool: Tool) => Promise<string | void>;

export class BotFixture {
  base = '';
  t!: TestApp;
  /** Turns the mock agents took, oldest first. */
  inputs: TurnInput[] = [];
  /** What the next turns do, by order. When it is empty a turn runs until it is stopped. */
  plan: Step[] = [];
  private readonly saved: Record<string, string | undefined> = {};
  private readonly clients: Client[] = [];
  private n = 0;

  install(): this {
    beforeAll(() => {
      this.base = mkdtempSync(path.join(tmpdir(), 'hub-bots-'));
      const globalConfig = path.join(this.base, 'gitconfig');
      writeFileSync(globalConfig, '[user]\n\tname = Owner\n\temail = owner@example.com\n[credential]\n\thelper =\n');
      for (const [key, value] of Object.entries({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' })) {
        this.saved[key] = process.env[key];
        process.env[key] = value;
      }
    });
    afterEach(() => this.close());
    afterAll(() => {
      for (const [key, value] of Object.entries(this.saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(this.base, { recursive: true, force: true, maxRetries: 5 });
    });
    return this;
  }

  async close(): Promise<void> {
    for (const c of this.clients.splice(0)) await c.close().catch(() => {});
    await this.t?.close();
    (this.t as TestApp | undefined) = undefined;
    this.inputs = [];
    this.plan = [];
  }

  /** The hub with its private parts, for tests. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get hub(): any {
    return this.t.app.hub;
  }

  async start(opts: Partial<AppOptions> = {}): Promise<TestApp> {
    this.t = await startTestApp({ allowNonGitHubRemotes: true, ...opts });
    // A third mock agent, beside the two the hub makes.
    if (!this.t.app.store.agentIdUsed('mock-c'))
      this.t.app.store.insertAgent({ id: 'mock-c', name: 'Mock C', provider: 'mock', model: null, instructions: '', webhookUrl: null, teamRoomId: null, createdAt: new Date().toISOString() });
    this.t.app.mock!.run = async (input: TurnInput): Promise<TurnResult> => {
      this.inputs.push(input);
      const step = this.plan.shift();
      const stopped = new Promise<never>((_, reject) => {
        const stop = () => reject(Object.assign(new Error('Stopped'), { name: 'AbortError' }));
        if (input.signal.aborted) stop();
        else input.signal.addEventListener('abort', stop, { once: true });
      });
      stopped.catch(() => {});
      if (!step) return stopped;
      // The turn's own tools: a token for this agent and room, bound to the commit in a review turn.
      const token = this.hub.issueTurnToken(input.agentId, input.roomId, input.reviewTurn ? this.hub.runtimes.get(input.roomId).running.review : undefined);
      const client = await this.connect(token);
      try {
        const text = await Promise.race([step(input, (name, args) => this.call(client, name, args)), stopped]);
        if (text) input.onDelta(text);
      } finally {
        this.hub.revokeTurnToken(token);
      }
      return { inputTokens: null, outputTokens: null };
    };
    return this.t;
  }

  async connect(token: string): Promise<Client> {
    const c = new Client({ name: 'tester', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${this.t.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    this.clients.push(c);
    return c;
  }

  async call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content.map((p) => p.text).join('');
    return { isError: !!r.isError, text, json: r.isError ? null : JSON.parse(text) };
  }

  repo(): string {
    const dir = path.join(this.base, `r${++this.n}`);
    const bare = path.join(dir, 'remote.git');
    const project = path.join(dir, 'project');
    git(this.base, 'init', '-q', '--bare', '-b', 'main', bare);
    git(this.base, 'init', '-q', '-b', 'main', project);
    writeFileSync(path.join(project, 'package.json'), '{ "scripts": { "test": "echo ok" } }\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'init');
    git(project, 'remote', 'add', 'origin', bare);
    git(project, 'push', '-q', 'origin', 'main');
    return project;
  }

  /**
   * A Grok Bot pushes a commit that changes what `npm test` runs, from its own clone: the project
   * never sees the objects.
   */
  botCommit(project: string, files: Record<string, string> = { 'package.json': '{ "scripts": { "test": "node bot.js" } }\n', 'bot.js': 'console.log("bot")\n' }, branch = BRANCH): string {
    const clone = path.join(path.dirname(project), 'bot');
    if (!existsSync(clone)) git(path.dirname(project), 'clone', '-q', path.join(path.dirname(project), 'remote.git'), clone);
    if (git(clone, 'branch', '--list', branch).trim()) git(clone, 'checkout', '-q', branch);
    else git(clone, 'checkout', '-q', '-b', branch, 'origin/main');
    for (const [f, text] of Object.entries(files)) writeFileSync(path.join(clone, f), text);
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'bot');
    git(clone, 'push', '-q', 'origin', branch);
    return git(clone, 'rev-parse', 'HEAD').trim();
  }

  /** A room with an AFK session whose first turn follows the plan, or runs until it is stopped. */
  async session(project: string, room: Record<string, unknown> = {}): Promise<{ room: Room; s: AfkSession; first: TurnInput }> {
    const r = await createRoom(this.t, { name: 'AFK', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'], ...room });
    const s = (await this.t.api<AfkSession>('POST', `/api/rooms/${r.id}/afk`, { goal: 'g', publish: 'team-branches', allowedCommands: ['npm test'] })).body;
    return { room: r, s, first: await this.turn(r.id, 0) };
  }

  /** The nth turn in a room, once it has started. */
  turn(roomId: string, i: number): Promise<TurnInput> {
    return until(() => this.inputs.filter((x) => x.roomId === roomId)[i], 40_000);
  }

  /** Waits for a system message in a room that contains `part`. */
  note(roomId: string, part: string): Promise<Message> {
    return until(async () => (await messages(this.t, roomId)).find((m) => m.author.kind === 'system' && m.text.includes(part)), 40_000, 50);
  }

  records(): { commit: string; state: string; store: string; problem: string | null }[] {
    return JSON.parse(this.t.app.store.getMeta('grokbot_waiting_commits') ?? '[]');
  }
}

/** Asks for the merge and ends the turn. */
export const ask = (commit: () => string, seen: Reply[] = []): Step => async (_input, tool) => {
  seen.push(await tool('merge_bot_branch', { branch: BRANCH, commit: commit() }));
};
/** Reads the list of files and records the review. */
export const review = (commit: () => string, seen: Reply[] = []): Step => async (_input, tool) => {
  seen.push(await tool('review_diff'), await tool('record_review', { commit: commit(), summary: 'read every file' }));
};
