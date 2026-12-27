import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TurnInput } from '../src/adapters/types.js';
import { BILLING_VARS, subscriptionEnv } from '../src/adapters/billing.js';
import {
  ClaudeAdapter,
  claudeSignInProblem,
  codexSignInProblem,
  codexUntrusted,
  GEMINI_CANNOT_TELL,
  GeminiAdapter,
  GptAdapter,
  GrokAdapter,
  GROK_CANNOT_TELL,
  GROK_NO_READ_ONLY,
} from '../src/adapters/vendors.js';
import { parseMentions, resolveMentions } from '../src/mentions.js';
import { findOnPath, resolveLaunch } from '../src/spawn.js';

const isWin = process.platform === 'win32';
let bin: string;
let work: string;

/** The fake CLI. Behaviour depends on the name it was installed under (argv[2]). */
const FAKE_CLI = String.raw`
const fs = require('fs');
const { spawn } = require('child_process');
const name = process.argv[2];
const args = process.argv.slice(3);
const billing = Object.keys(process.env).filter((k) => /API_KEY|AUTH_TOKEN|USE_BEDROCK|USE_VERTEX|USE_FOUNDRY|VERTEXAI|BASE_URL|APPLICATION_CREDENTIALS/i.test(k));
const log = (extra) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, args, cwd: process.cwd(), billing, keep: process.env.KEEP_ME ?? null, turnToken: process.env.AGENT_HUB_TURN_TOKEN ?? null, ...extra }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const auth = process.env.FAKE_AUTH || 'sub';
if (name === 'claude' && args[0] === 'auth') { log({}); if (auth === 'none') { out({ authMethod: 'none' }); process.exit(1); } out({ authMethod: auth === 'sub' ? 'claude.ai' : auth, email: 'someone@example.com' }); process.exit(0); }
if (name === 'codex' && args[0] === 'debug') { if (process.env.FAKE_MODELS === 'fail') process.exit(2); out({ models: [{ slug: 'hidden-1', visibility: 'hide', priority: 1, description: 'x'.repeat(400000) }, { slug: 'vis-b', visibility: 'list', priority: 4 }, { slug: 'vis-a', visibility: 'list', priority: 2 }] }); process.exit(0); }
if (name === 'codex' && args[0] === 'login') { log({}); if (auth === 'none') { console.error('Not logged in'); process.exit(1); } console.error(auth === 'sub' ? 'Logged in using ChatGPT' : 'Logged in using an API key - sk-proj-***'); process.exit(0); }
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  log({ stdin });
  if (stdin.includes('HANG')) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.FAKE_PIDS, JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
    return;
  }
  if (name === 'claude') {
    out({ type: 'system', subtype: 'init' });
    out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'from Claude' } } });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello from Claude' }] }, parent_tool_use_id: null });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Hello from Claude', usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 } });
  } else if (name === 'gemini') {
    out({ type: 'init', session_id: 's', model: 'm' });
    out({ type: 'message', role: 'user', content: 'ignored' });
    out({ type: 'message', role: 'assistant', content: 'Hi ', delta: true });
    out({ type: 'message', role: 'assistant', content: 'from Gemini', delta: true });
    out({ type: 'result', status: 'success', stats: { input_tokens: 3, output_tokens: 4 } });
  } else if (name === 'codex') {
    out({ type: 'thread.started' });
    out({ type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'thinking' } });
    out({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'Done from Codex' } });
    out({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 2 } });
  } else if (name === 'grok') {
    process.stdout.write('Grok line 1\nGrok line 2\n');
  }
});
`;

function install(name: string): void {
  const pkg = path.join(bin, 'node_modules', `fake-${name}`);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'cli.js'), `process.argv.splice(2, 0, ${JSON.stringify(name)});\nrequire(${JSON.stringify(path.join(bin, 'fake.js'))});\n`);
  if (isWin) {
    // The same shape npm's cmd-shim writes.
    writeFileSync(
      path.join(bin, `${name}.cmd`),
      `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-${name}\\cli.js" %*\r\n`,
    );
  } else {
    const p = path.join(bin, name);
    writeFileSync(p, `#!${process.execPath}\nrequire(${JSON.stringify(path.join(pkg, 'cli.js'))});\n`);
    chmodSync(p, 0o755);
  }
}

const BILLING: Record<string, string> = {
  ANTHROPIC_API_KEY: 'sk-ant', anthropic_auth_token: 'x', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_BASE_URL: 'https://gw.example',
  OPENAI_API_KEY: 'sk', CODEX_API_KEY: 'sk', GEMINI_API_KEY: 'g', GOOGLE_API_KEY: 'g', GOOGLE_GENAI_USE_VERTEXAI: 'true',
  GOOGLE_APPLICATION_CREDENTIALS: 'C:/sa.json', XAI_API_KEY: 'xai', SOME_OTHER_API_KEY: 'k',
};

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...BILLING,
    KEEP_ME: 'yes',
    CODEX_HOME: path.join(work, 'no-codex-home'),
    // Gemini settings: a fake home and system folder, never the real ones.
    USERPROFILE: path.join(work, 'home'),
    HOME: path.join(work, 'home'),
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(work, 'gemini-system', 'settings.json'),
    PATH: bin,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: process.env.SystemRoot,
    FAKE_LOG: path.join(work, 'log.jsonl'),
    FAKE_PIDS: path.join(work, 'pids.json'),
    ...extra,
  };
}

function logLines(): { name: string; args: string[]; stdin?: string; cwd: string; billing: string[] }[] {
  const f = path.join(work, 'log.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
}

const NASTY = 'Please & calc.exe | echo %PATH% ^ "quoted" $(whoami) `id` \n second line @mock-a';

function turn(overrides: Partial<TurnInput> = {}): TurnInput & { deltas: string[] } {
  const deltas: string[] = [];
  return {
    agentId: 'a',
    agentName: 'A',
    model: null,
    instructions: '',
    access: 'read',
    projectPath: work,
    roomId: 'r',
    roomName: 'Room',
    messageId: 'm',
    prompt: NASTY,
    trigger: { id: 't', authorName: 'You', authorKind: 'user', text: NASTY },
    roomAgents: [],
    cwd: work,
    hubFolder: false,
    signal: new AbortController().signal,
    onDelta: (d) => deltas.push(d),
    postSystem: () => {},
    deltas,
    ...overrides,
  };
}

beforeAll(() => {
  bin = mkdtempSync(path.join(tmpdir(), 'hub-fakebin-'));
  work = mkdtempSync(path.join(tmpdir(), 'hub-work-'));
  writeFileSync(path.join(bin, 'fake.js'), FAKE_CLI);
  for (const n of ['claude', 'gemini', 'codex', 'grok']) install(n);
});

afterAll(() => {
  rmSync(bin, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe('launching CLIs', () => {
  it('finds PATHEXT executables and unwraps npm .cmd shims to node + script', () => {
    const p = findOnPath('claude', env())!;
    expect(p).toBeTruthy();
    const launch = resolveLaunch(p)!;
    if (isWin) {
      expect(launch.command.toLowerCase()).toBe(process.execPath.toLowerCase());
      expect(launch.prefixArgs[0]).toBe(path.join(bin, 'node_modules', 'fake-claude', 'cli.js'));
    } else {
      expect(launch).toEqual({ command: p, prefixArgs: [] });
    }
  });

  it.runIf(isWin)('refuses a batch file it cannot unwrap', async () => {
    const odd = mkdtempSync(path.join(tmpdir(), 'hub-oddbin-'));
    try {
      writeFileSync(path.join(odd, 'gemini.cmd'), '@echo off\r\necho hi %*\r\n');
      expect(resolveLaunch(path.join(odd, 'gemini.cmd'))).toBeNull();
      const d = await new GeminiAdapter({ PATH: odd, PATHEXT: '.CMD' }).detect();
      expect(d.available).toBe(false);
      expect(d.reason).toMatch(/batch file/);
    } finally {
      rmSync(odd, { recursive: true, force: true });
    }
  });

  it('reports plain reasons when nothing is installed, and never uses an API key', async () => {
    const empty = { PATH: work, PATHEXT: '.CMD', ...BILLING };
    expect((await new ClaudeAdapter(empty).detect())).toEqual({ available: false, reason: 'Claude Code is not installed', model: null, kind: 'not_installed' });
    expect((await new GeminiAdapter(empty).detect()).reason).toBe('Gemini CLI is not installed');
    expect((await new GrokAdapter(empty).detect()).reason).toBe('Grok CLI is not installed');
    expect((await new GptAdapter(empty).detect()).reason).toBe('Codex CLI is not installed');
  });

  it('strips every billing variable and keeps the rest', () => {
    const out = subscriptionEnv({ ...BILLING, PATH: 'p', GOOGLE_CLOUD_PROJECT: 'proj', CLAUDE_CODE_OAUTH_TOKEN: 'sub', KEEP_ME: 'yes' });
    expect(out).toEqual({ PATH: 'p', GOOGLE_CLOUD_PROJECT: 'proj', CLAUDE_CODE_OAUTH_TOKEN: 'sub', KEEP_ME: 'yes' });
    for (const v of BILLING_VARS) expect(subscriptionEnv({ [v]: 'x' })).toEqual({});
  });
});

describe('vendor adapters with fake CLIs', () => {
  it('claude: stdin prompt, no message text in argv, plan mode for read, subscription keeps API key out', async () => {
    const a = new ClaudeAdapter(env());
    expect((await a.detect()).available).toBe(true);
    const t = turn();
    const r = await a.run(t);
    expect(t.deltas.join('')).toBe('Hello from Claude');
    expect(r).toEqual({ inputTokens: 15, outputTokens: 7 });
    const run = logLines().filter((l) => l.name === 'claude' && l.stdin !== undefined).at(-1)!;
    expect(run.stdin).toBe(NASTY);
    expect(run.args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'dontAsk', '--restricted', '--strict-mcp-config', '--tools', 'Read,Grep,Glob,WebSearch,WebFetch', '--settings', '{"disableAllHooks":true}', '--allowedTools', 'WebSearch', 'WebFetch']);
    expect(run.args).not.toContain('plan');
    expect(run.args.join(' ')).not.toContain('calc');
    expect(run.billing).toEqual([]);
    expect((run as unknown as { keep: string }).keep).toBe('yes');
    // With web research off in the room, both web tools are denied instead of allowed.
    await a.run(turn({ webAccess: false }));
    const noWeb = logLines().filter((l) => l.name === 'claude' && l.stdin !== undefined).at(-1)!;
    expect(noWeb.args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'dontAsk', '--restricted', '--strict-mcp-config', '--tools', 'Read,Grep,Glob', '--settings', '{"disableAllHooks":true}', '--disallowedTools', 'WebSearch', 'WebFetch']);
    expect(path.resolve(run.cwd).toLowerCase()).toBe(path.resolve(work).toLowerCase());
    await a.run(turn({ access: 'edit', model: 'opus' }));
    const edit = logLines().filter((l) => l.name === 'claude' && l.stdin !== undefined).at(-1)!;
    expect(edit.args).toContain('acceptEdits');
    expect(edit.args.slice(-2)).toEqual(['--model', 'opus']);
    expect(edit.args.join(' ')).not.toMatch(/bypass|dangerously|yolo/i);
    // Asking the owner: only with edit access, through the hub's own server, with a limit above 24 hours.
    const mcp = { url: 'http://127.0.0.1:1/mcp', token: 'turn-token' };
    const askOwner = { waiting: () => false };
    const argsOf = async (over: Parameters<typeof turn>[0]) => {
      await a.run(turn({ mcp, ...over }));
      return logLines().filter((l) => l.name === 'claude' && l.stdin !== undefined).at(-1)!.args;
    };
    const asks = await argsOf({ access: 'edit', askOwner });
    expect(asks[asks.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__hub-turn__ask_owner');
    expect(JSON.parse(asks[asks.indexOf('--mcp-config') + 1]!).mcpServers['hub-turn'].timeout).toBeGreaterThan(24 * 60 * 60_000);
    for (const over of [{ access: 'edit' }, { access: 'read', askOwner }] as const) {
      const args = await argsOf(over);
      expect(args).not.toContain('--permission-prompt-tool');
      expect(args[args.indexOf('--mcp-config') + 1]).not.toContain('timeout');
    }
  });

  it('gemini: available only when its settings show "Sign in with Google", checked in the room folder too', async () => {
    const userFile = path.join(work, 'home', '.gemini', 'settings.json');
    const sysFile = path.join(work, 'gemini-system', 'settings.json');
    const wsFile = path.join(work, '.gemini', 'settings.json');
    const write = (f: string, text: string) => {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, text);
    };
    try {
      const a = new GeminiAdapter(env());
      // No settings yet: cannot tell.
      expect(await a.detect()).toEqual({ available: false, reason: GEMINI_CANNOT_TELL, model: null, kind: 'not_signed_in' });
      await expect(a.run(turn())).rejects.toThrow('not available');
      // Account sign-in, with comments and a URL containing // in a string.
      write(userFile, '\uFEFF{\n  // chosen in the CLI\n  "general": { "link": "https://x//y" },\n  "security": { "auth": { "selectedType": "oauth-personal" } } /* end */\n}');
      expect(await a.detect()).toMatchObject({ available: true });
      const t = turn();
      expect(await a.run(t)).toEqual({ inputTokens: 3, outputTokens: 4 });
      expect(logLines().filter((l) => l.name === 'gemini').at(-1)!.billing).toEqual([]);
      // Workspace settings that switch to an API key make the turn fail before Gemini starts.
      write(wsFile, '{ "security": { "auth": { "selectedType": "gemini-api-key" } } }');
      const before = logLines().filter((l) => l.name === 'gemini').length;
      await expect(a.run(turn())).rejects.toThrow(/gemini-api-key/);
      expect(logLines().filter((l) => l.name === 'gemini').length).toBe(before);
      rmSync(wsFile);
      // .env files Gemini loads by itself must not bring back removed variables. Only names are read.
      const envFiles = [path.join(work, '.env'), path.join(work, '.gemini', '.env'), path.join(work, 'home', '.env'), path.join(work, 'home', '.gemini', '.env')];
      write(envFiles[0]!, 'FOO=1\n# GEMINI_API_KEY=commented\n');
      await a.run(turn());
      const cases: [string, string][] = [
        [envFiles[0]!, 'FOO=1\nGEMINI_API_KEY=very-secret-value\n'],
        [envFiles[1]!, 'export GOOGLE_GEMINI_BASE_URL=https://elsewhere.example\n'],
        [envFiles[2]!, 'GOOGLE_GENAI_USE_VERTEXAI=true\n'],
        [envFiles[3]!, 'CODE_ASSIST_ENDPOINT=https://elsewhere.example\n'],
      ];
      for (const [file, text] of cases) {
        write(file, text);
        const err = await a.run(turn()).then(() => null, (e: Error) => e.message);
        expect(err).toContain(file);
        expect(err).not.toMatch(/very-secret-value|elsewhere/);
        rmSync(file);
      }
      // System settings override the user's, and an old-style key counts too.
      write(sysFile, '{ "selectedAuthType": "vertex-ai" }');
      expect((await a.detect()).reason).toMatch(/vertex-ai/);
      write(sysFile, '{ "security": { "auth": { "enforcedType": "oauth-personal" } } }');
      expect(await a.detect()).toMatchObject({ available: true });
      write(userFile, '{ not json');
      expect((await a.detect()).reason).toMatch(/cannot read/);
    } finally {
      for (const f of [userFile, sysFile, wsFile, path.join(work, '.env'), path.join(work, '.gemini', '.env'), path.join(work, 'home', '.env'), path.join(work, 'home', '.gemini', '.env')]) rmSync(f, { force: true });
    }
  });

  it('gemini: approval mode plan for read and auto_edit for edit, deltas and stats', async () => {
    const a = new GeminiAdapter(env());
    const launch = resolveLaunch(findOnPath('gemini', env())!)!;
    const cli = a as unknown as { runCli(i: TurnInput, m: string | null, l: typeof launch, e: NodeJS.ProcessEnv): Promise<unknown>; env: NodeJS.ProcessEnv };
    const runIt = (i: TurnInput) => cli.runCli(i, null, launch, cli.env);
    const t = turn();
    expect(await runIt(t)).toEqual({ inputTokens: 3, outputTokens: 4 });
    expect(t.deltas.join('')).toBe('Hi from Gemini');
    let run = logLines().filter((l) => l.name === 'gemini').at(-1)!;
    expect(run.stdin).toBe(NASTY);
    expect(run.args).toEqual(['-p', 'Write your reply to the chat above.', '--output-format', 'stream-json', '--approval-mode', 'plan']);
    await runIt(turn({ access: 'edit' }));
    run = logLines().filter((l) => l.name === 'gemini').at(-1)!;
    expect(run.billing).toEqual([]);
    expect(run.args).toContain('auto_edit');
    expect(run.args.join(' ')).not.toMatch(/yolo/);
  });

  it('gpt (codex): explicit sandbox on every run, and no Git repository needed', async () => {
    const a = new GptAdapter(env());
    expect((await a.detect()).available).toBe(true);
    const t = turn();
    expect(await a.run(t)).toEqual({ inputTokens: 20, outputTokens: 2 });
    expect(t.deltas.join('')).toBe('Done from Codex');
    let run = logLines().filter((l) => l.name === 'codex' && l.stdin !== undefined).at(-1)!;
    expect(run.stdin).toBe(NASTY);
    expect(run.args).toEqual(['exec', '--json', '--cd', work, '--sandbox', 'read-only', '--skip-git-repo-check', '-c', codexUntrusted(work), '-c', 'approval_policy="never"', '-c', 'model_provider="openai"', '--web-search', 'live', '--model', 'vis-a', '-']);
    expect(run.args.join(' ')).not.toContain('sandbox_workspace_write');
    expect(run.billing).toEqual([]);
    // With web research off in the room, Codex's search tool is disabled.
    await a.run(turn({ webAccess: false }));
    const noWeb = logLines().filter((l) => l.name === 'codex' && l.stdin !== undefined).at(-1)!;
    expect(noWeb.args.slice(noWeb.args.indexOf('--web-search'), noWeb.args.indexOf('--web-search') + 2)).toEqual(['--web-search', 'disabled']);
    await a.run(turn({ access: 'edit', hubFolder: false }));
    run = logLines().filter((l) => l.name === 'codex' && l.stdin !== undefined).at(-1)!;
    // Edit access is the project folder only: the temp folders workspace-write allows by default are excluded.
    expect(run.args).toEqual([
      'exec', '--json', '--cd', work, '--sandbox', 'workspace-write',
      '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
      '--skip-git-repo-check', '-c', codexUntrusted(work), '-c', 'approval_policy="never"', '-c', 'model_provider="openai"', '--web-search', 'live', '--model', 'vis-a', '-',
    ]);
    expect(run.args.join(' ')).not.toMatch(/dangerously|bypass|writable_roots|network_access/);
    // A room in a folder the hub made gets the same exclusions.
    await a.run(turn({ access: 'edit', hubFolder: true }));
    run = logLines().filter((l) => l.name === 'codex' && l.stdin !== undefined).at(-1)!;
    expect(run.args).toContain('sandbox_workspace_write.exclude_tmpdir_env_var=true');
    expect(run.args).toContain('sandbox_workspace_write.exclude_slash_tmp=true');
  });

  it('claude and gpt get the hub tools for the turn, with the token only in their environment', async () => {
    const token = 'turn-token-' + 'z'.repeat(40);
    const mcp = { url: 'http://127.0.0.1:4317/mcp', token };
    await new ClaudeAdapter(env()).detect();
    const claude = new ClaudeAdapter(env());
    await claude.detect();
    await claude.run(turn({ mcp }));
    let run = logLines().filter((l) => l.name === 'claude' && (l as { stdin?: string }).stdin !== undefined).at(-1)! as ReturnType<typeof logLines>[number] & { turnToken: string | null };
    expect(run.turnToken).toBe(token);
    expect(run.args.join(' ')).not.toContain(token);
    const cfg = JSON.parse(run.args[run.args.indexOf('--mcp-config') + 1]!);
    expect(cfg).toEqual({ mcpServers: { 'hub-turn': { type: 'http', url: mcp.url, headers: { Authorization: 'Bearer ${AGENT_HUB_TURN_TOKEN}' } } } });
    expect(run.args).toContain('mcp__hub-turn');
    // Without tools, nothing is added and no token is set.
    await claude.run(turn());
    run = logLines().filter((l) => l.name === 'claude' && (l as { stdin?: string }).stdin !== undefined).at(-1)! as typeof run;
    expect(run.args).not.toContain('--mcp-config');
    expect(run.turnToken).toBeNull();

    const gpt = new GptAdapter(env());
    await gpt.detect();
    await gpt.run(turn({ mcp }));
    run = logLines().filter((l) => l.name === 'codex' && (l as { stdin?: string }).stdin !== undefined).at(-1)! as typeof run;
    expect(run.turnToken).toBe(token);
    expect(run.args.join(' ')).not.toContain(token);
    expect(run.args).toContain(`mcp_servers.hub_turn.url="${mcp.url}"`);
    expect(run.args).toContain('mcp_servers.hub_turn.bearer_token_env_var="AGENT_HUB_TURN_TOKEN"');
  });

  it('grok: unavailable (sign-in cannot be told), refuses read rooms; its prompt is one argument', async () => {
    const a = new GrokAdapter(env());
    expect(await a.detect()).toEqual({ available: false, reason: GROK_CANNOT_TELL, model: null, kind: 'error' });
    await expect(a.run(turn())).rejects.toThrow(GROK_NO_READ_ONLY);
    const launch = resolveLaunch(findOnPath('grok', env())!)!;
    const cli = a as unknown as { runCli(i: TurnInput, m: string | null, l: typeof launch, e: NodeJS.ProcessEnv): Promise<unknown>; env: NodeJS.ProcessEnv };
    const t = turn({ access: 'edit' });
    await cli.runCli(t, null, launch, cli.env);
    expect(t.deltas.join('')).toMatch(/^Grok line 1\nGrok line 2\n/);
    expect(t.deltas.join('')).toMatch(/default permission checks/);
    const run = logLines().filter((l) => l.name === 'grok').at(-1)!;
    expect(run.args[0]).toBe('-p');
    expect(run.args[1]).toBe(NASTY);
    expect(run.args.slice(2)).toEqual(['--output-format', 'plain', '--no-auto-update']);
  });

  it('sign-in detection: only subscription sign-ins are used, checked again before each turn', async () => {
    for (const [auth, ok] of [['sub', true], ['api_key', false], ['api_key_helper', false], ['third_party', false], ['none', false], ['weird', false]] as const) {
      const d = await new ClaudeAdapter(env({ FAKE_AUTH: auth })).detect();
      expect([auth, d.available]).toEqual([auth, ok]);
      if (!ok) expect(d.reason).toMatch(/API key|cloud provider|not signed in|Could not tell/);
      if (ok) expect(JSON.stringify(d)).not.toContain('someone@example.com');
    }
    for (const [auth, ok] of [['sub', true], ['api', false], ['none', false]] as const) {
      const d = await new GptAdapter(env({ FAKE_AUTH: auth })).detect();
      expect([auth, d.available]).toEqual([auth, ok]);
    }
    // Signed in with the plan at startup, but the room's project switches to an API key.
    const a = new ClaudeAdapter(env());
    expect((await a.detect()).available).toBe(true);
    (a as unknown as { env: NodeJS.ProcessEnv }).env.FAKE_AUTH = 'api_key_helper';
    await expect(a.run(turn())).rejects.toThrow(/API key/);
    expect(claudeSignInProblem(0, 'not json')).toMatch(/Could not tell/);
    expect(claudeSignInProblem(null, '')).toMatch(/Could not tell/);
    expect(codexSignInProblem(0, 'Logged in using ChatGPT')).toBeNull();
    expect(codexSignInProblem(0, 'Logged in using an API key - sk-***')).toMatch(/API key/);
    expect(codexSignInProblem(0, 'something else')).toMatch(/Could not tell/);
  });

  it('gpt: picks the first visible model when the configured one is not usable', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'hub-codexhome-'));
    try {
      writeFileSync(path.join(home, 'config.toml'), 'model = "not-allowed"\n[profiles.x]\nmodel = "vis-b"\n');
      expect((await new GptAdapter(env({ CODEX_HOME: home })).detect()).model).toBe('vis-a');
      writeFileSync(path.join(home, 'config.toml'), 'model = "vis-b"\n');
      expect((await new GptAdapter(env({ CODEX_HOME: home })).detect()).model).toBeNull();
      expect((await new GptAdapter(env({ CODEX_HOME: home, FAKE_MODELS: 'fail' })).detect())).toMatchObject({ available: true, model: null });
      const a = new GptAdapter(env({ CODEX_HOME: path.join(home, 'missing') }));
      expect((await a.detect()).model).toBe('vis-a');
      await a.run(turn());
      expect(logLines().filter((l) => l.name === 'codex' && l.stdin !== undefined).at(-1)!.args).toContain('vis-a');
      await a.run(turn({ model: 'chosen' }));
      expect(logLines().filter((l) => l.name === 'codex' && l.stdin !== undefined).at(-1)!.args).toContain('chosen');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('stop kills the whole process tree', async () => {
    const a = new ClaudeAdapter(env());
    await a.detect();
    const ac = new AbortController();
    const pidsFile = path.join(work, 'pids.json');
    rmSync(pidsFile, { force: true });
    const p = a.run(turn({ prompt: 'HANG please', signal: ac.signal }));
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidsFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as number[];
    ac.abort();
    await expect(p).rejects.toThrow('Stopped');
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const end = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    expect(pids.filter(alive)).toEqual([]);
  });
});

describe('mentions', () => {
  it('parses mentions by the contract rules', () => {
    expect(parseMentions('@A hi (@b-2) x@c @d. @E,')).toEqual(['a', 'b-2', 'd', 'e']);
    expect(parseMentions("`@a`\n```js\n@b\n```\n~~~\n@c\n~~~\n@d ``@e``")).toEqual(["d"]);
    expect(parseMentions('@a @A @a')).toEqual(['a']);
    expect(resolveMentions('@all @x', ['p', 'q'], 'p')).toEqual({ targets: ['q'], unknown: ['x'] });
    expect(resolveMentions('@q @all', ['p', 'q', 'r'], null).targets).toEqual(['q', 'p', 'r']);
    expect(resolveMentions('@p hello', ['p'], 'p')).toEqual({ targets: [], unknown: [] });
  });
});
