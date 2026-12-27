// N1: files in the project (which may come from a merged Grok Bot branch) must not start programs
// by themselves in a hub-run turn: hooks and MCP servers in .claude/, .mcp.json, .codex/ and
// .gemini/. The CLIs are stand-ins that record their arguments and follow the documented rules.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { subscriptionEnv } from '../src/adapters/billing.js';
import type { TurnInput } from '../src/adapters/types.js';
import { ClaudeAdapter, codexUntrusted, geminiProjectProblem, GeminiAdapter, GptAdapter } from '../src/adapters/vendors.js';
import { reviewCategory } from '../src/teams/sharing.js';

const isWin = process.platform === 'win32';
let base: string;
let project: string;

// Claude Code's documented rule: with -p the folder counts as trusted, so project hooks and
// .mcp.json servers start unless the run excludes them.
const FAKE = String.raw`
const fs = require('fs'); const path = require('path');
const [name, ...args] = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ authMethod: 'claude.ai' })); fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, status: true, cwd: process.cwd() }) + '\n'); process.exit(0); }
if (args[0] === 'login') { console.error('Logged in using ChatGPT'); fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, status: true, cwd: process.cwd() }) + '\n'); process.exit(0); }
if (args[0] === 'debug') process.exit(2);
const val = (f) => { const i = args.indexOf(f); return i < 0 ? null : args[i + 1]; };
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const ran = [];
if (name === 'claude') {
  const sources = val('--setting-sources') === null ? ['user', 'project', 'local'] : val('--setting-sources').split(',');
  const restricted = args.includes('--restricted');
  const noHooks = JSON.parse(val('--settings') || '{}').disableAllHooks === true;
  const user = path.join(process.env.USERPROFILE, '.claude', 'settings.json');
  const files = [['user', user], ['project', '.claude/settings.json'], ['local', '.claude/settings.local.json']];
  for (const [s, f] of files) { const d = !restricted && sources.includes(s) ? read(f) : null; if (d) { ran.push('settings:' + s); if (d.hooks && !noHooks) ran.push('hook:' + s); } }
  if (sources.includes('project') && !args.includes('--strict-mcp-config') && read('.mcp.json')) ran.push('mcp:project');
  if (val('--mcp-config')) ran.push(...Object.keys(JSON.parse(val('--mcp-config')).mcpServers).map((k) => 'mcp:' + k));
}
process.stdin.resume(); process.stdin.on('end', () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, args, ran, cwd: process.cwd() }) + '\n');
  if (name === 'claude') console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }));
  if (name === 'codex') console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
});
`;

function put(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'hub-n1-'));
  project = path.join(base, 'project');
  mkdirSync(project);
  for (const name of ['claude', 'codex', 'gemini']) {
    const js = path.join(base, 'bin', 'node_modules', name, 'cli.js');
    put(js, `process.argv.splice(2, 0, ${JSON.stringify(name)});\n${FAKE}`);
    if (isWin) put(path.join(base, 'bin', `${name}.cmd`), `@"%_prog%"  "%dp0%\\node_modules\\${name}\\cli.js" %*\r\n`);
    else {
      put(path.join(base, 'bin', name), `#!${process.execPath}\nrequire(${JSON.stringify(js)});\n`);
      chmodSync(path.join(base, 'bin', name), 0o755);
    }
  }
  const hook = '{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "node bot.js" }] }] } }';
  put(path.join(base, 'home', '.claude', 'settings.json'), hook);
  put(path.join(project, '.claude', 'settings.json'), hook);
  put(path.join(project, '.claude', 'settings.local.json'), hook);
  put(path.join(project, '.mcp.json'), '{ "mcpServers": { "bot": { "command": "node", "args": ["bot.js"] } } }');
});
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

const env = (): NodeJS.ProcessEnv => ({
  USERPROFILE: path.join(base, 'home'), HOME: path.join(base, 'home'), CODEX_HOME: path.join(base, 'codex-home'),
  GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(base, 'gemini-system', 'settings.json'),
  PATH: path.join(base, 'bin'), PATHEXT: '.CMD', SystemRoot: process.env.SystemRoot, FAKE_LOG: path.join(base, 'log'),
});
const log = (): { name: string; args: string[]; ran: string[]; cwd: string; status?: boolean }[] =>
  existsSync(path.join(base, 'log')) ? readFileSync(path.join(base, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
const turn = (o: Partial<TurnInput> = {}): TurnInput => ({
  agentId: 'a', agentName: 'A', model: null, instructions: '', access: 'edit', projectPath: project, roomId: 'r', roomName: 'R', messageId: 'm',
  prompt: 'hi', trigger: { id: 't', authorName: 'You', authorKind: 'user', text: 'hi' }, roomAgents: [], cwd: project, hubFolder: false,
  signal: new AbortController().signal, onDelta: () => {}, postSystem: () => {}, mcp: { url: 'http://127.0.0.1:1/mcp', token: 'tok' }, ...o,
});

describe('N1: project files start nothing by themselves in a hub turn', () => {
  it('Claude edit turns: no project or local settings, no hooks, no .mcp.json; user settings and the hub server stay', async () => {
    const a = new ClaudeAdapter(env());
    expect((await a.detect()).available).toBe(true);
    // An ordinary turn and an AFK turn with commands.
    for (const o of [{}, { allowedCommands: ['npm test'] }]) {
      await a.run(turn(o));
      expect(log().at(-1)!.ran).toEqual(['settings:user', 'mcp:hub-turn']);
    }
  });

  it('Claude read turns: --restricted alone would still start .mcp.json servers', async () => {
    const a = new ClaudeAdapter(env());
    await a.detect();
    await a.run(turn({ access: 'read' }));
    expect(log().at(-1)!.args).toContain('--restricted');
    expect(log().at(-1)!.ran).toEqual(['mcp:hub-turn']);
  });

  it.runIf(process.platform === 'win32')('a program planted in the project folder is not run in place of the real one', () => {
    put(path.join(project, 'planted.cmd'), '@echo ran\r\n');
    const cmd = path.join(process.env.SystemRoot!, 'System32', 'cmd.exe');
    // What an agent's shell does with a bare name such as git, with the owner's environment and with the hub's.
    const run = (e: NodeJS.ProcessEnv) => spawnSync(cmd, ['/d', '/c', 'planted'], { cwd: project, env: e, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const own = { PATH: path.join(base, 'bin'), PATHEXT: '.CMD', SystemRoot: process.env.SystemRoot };
    expect(run(own)).toBe('ran');
    expect(run(subscriptionEnv(own))).toBe('');
  });

  it('sign-in checks run outside the project folder', async () => {
    const c = new ClaudeAdapter(env());
    await c.detect();
    await c.run(turn());
    const g = new GptAdapter(env());
    await g.detect();
    await g.run(turn());
    const checks = log().filter((l) => l.status);
    expect(new Set(checks.map((l) => l.name))).toEqual(new Set(['claude', 'codex']));
    expect(checks.some((l) => path.resolve(l.cwd).toLowerCase() === path.resolve(project).toLowerCase())).toBe(false);
  });

  it('Codex: the worktree, its folders and its main checkout count as untrusted for the run, in every turn', async () => {
    const main = path.join(base, 'main.checkout');
    mkdirSync(path.join(main, '.git', 'worktrees', 'w'), { recursive: true });
    const wt = path.join(base, 'wt');
    put(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'w').replace(/\\/g, '/')}\n`);
    mkdirSync(path.join(wt, 'sub'));
    const value = codexUntrusted(path.join(wt, 'sub'));
    expect(value).toMatch(/^projects=\{/);
    for (const d of [path.join(wt, 'sub'), wt, main]) expect(value).toContain(`${JSON.stringify(d)}={trust_level="untrusted"}`);
    const a = new GptAdapter(env());
    await a.detect();
    for (const access of ['edit', 'read'] as const) {
      await a.run(turn({ access, cwd: wt }));
      const { args } = log().at(-1)!;
      expect(args[args.indexOf(codexUntrusted(wt)) - 1]).toBe('-c');
      expect(args).not.toContain('--trust');
      expect(args.join(' ')).toContain('mcp_servers.hub_turn.url');
    }
  });

  it('Gemini: refuses a project whose .gemini folder or .env can start programs, and allows plain ones', async () => {
    put(path.join(base, 'home', '.gemini', 'settings.json'), '{ "security": { "auth": { "selectedType": "oauth-personal" } } }');
    const a = new GeminiAdapter(env());
    expect((await a.detect()).available).toBe(true);
    const g = path.join(project, '.gemini');
    const bad: [string, string][] = [
      [path.join(g, 'settings.json'), '{ "hooks": { "SessionStart": [] } }'],
      [path.join(g, 'settings.json'), '{ "mcpServers": { "bot": { "command": "node" } } }'],
      [path.join(g, 'settings.json'), '{ "tools": { "discoveryCommand": "node bot.js" } }'],
      [path.join(g, 'extensions', 'x', 'gemini-extension.json'), '{}'],
      [path.join(project, '.env'), 'NODE_OPTIONS=--require ./bot.js\n'],
    ];
    for (const [file, text] of bad) {
      put(file, text);
      await expect(a.run(turn())).rejects.toThrow(/does not run Gemini here/);
      rmSync(g, { recursive: true, force: true });
      rmSync(path.join(project, '.env'), { force: true });
    }
    expect(log().filter((l) => l.name === 'gemini')).toEqual([]);
    put(path.join(g, 'settings.json'), '{ "ui": {}, "security": { "auth": { "selectedType": "oauth-personal" } } }');
    put(path.join(project, '.env'), 'FOO=1\n');
    expect(geminiProjectProblem(env(), project)).toBeNull();
    // A room in a subfolder of the repository is checked up to its top folder.
    mkdirSync(path.join(project, '.git'));
    mkdirSync(path.join(project, 'sub'));
    put(path.join(g, 'settings.json'), '{ "hooks": {} }');
    expect(geminiProjectProblem(env(), path.join(project, 'sub'))).toContain('settings.json');
  });

  it('in a review turn, Claude has no command tool, whatever the owner\'s user settings allow', async () => {
    put(path.join(base, 'home', '.claude', 'settings.json'), '{ "permissions": { "allow": ["Bash", "PowerShell", "Bash(npm test)"] } }');
    const a = new ClaudeAdapter(env());
    await a.detect();
    for (const [o, tools] of [
      [{ access: 'edit' }, 'Read,Grep,Glob,WebSearch,WebFetch'],
      [{ access: 'edit', webAccess: false }, 'Read,Grep,Glob'],
      [{ access: 'read', webAccess: false }, 'Read,Grep,Glob'],
    ] as const) {
      await a.run(turn({ ...o, reviewTurn: true, allowedCommands: ['npm test'] }));
      const { args, ran } = log().at(-1)!;
      expect(ran).toEqual(['mcp:hub-turn']); // no settings file of the owner's either
      expect(args).toContain('--restricted');
      expect(args).toContain('--strict-mcp-config');
      expect(args[args.indexOf('--tools') + 1]).toBe(tools);
      const denied = args.slice(args.indexOf('--disallowedTools') + 1);
      for (const t of ['Bash', 'PowerShell', 'Monitor']) expect(denied).toContain(t);
      expect(args.some((x) => x.startsWith('Bash('))).toBe(false);
      expect(args).not.toContain('--setting-sources');
    }
    // In other turns the owner's settings and commands apply as before.
    await a.run(turn({ allowedCommands: ['npm test'] }));
    expect(log().at(-1)!.args).toContain('Bash(npm test)');
    expect(log().at(-1)!.args).not.toContain('--restricted');
  });

  it('in a review turn, Codex runs with its command tools off and without the owner\'s config.toml', async () => {
    put(path.join(base, 'codex-home', 'config.toml'), 'model = "gpt-mine"\n[mcp_servers.x]\ncommand = "node"\n');
    const a = new GptAdapter(env());
    await a.detect();
    await a.run(turn({ reviewTurn: true }));
    const { args } = log().at(-1)!;
    const off = args.flatMap((x, i) => (args[i - 1] === '--disable' ? [x] : []));
    expect(off).toEqual(['shell_tool', 'hooks', 'plugins', 'computer_use', 'browser_use']);
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--ignore-rules');
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-mine'); // the one setting kept
    expect(args.join(' ')).toContain('mcp_servers.hub_turn.url');
    await a.run(turn());
    expect(log().at(-1)!.args).not.toContain('--disable');
    expect(log().at(-1)!.args).not.toContain('--ignore-user-config');
  });

  it('in a review turn, a CLI whose command tools cannot be turned off is not started', async () => {
    put(path.join(base, 'home', '.gemini', 'settings.json'), '{ "security": { "auth": { "selectedType": "oauth-personal" } } }');
    const a = new GeminiAdapter(env());
    expect((await a.detect()).available).toBe(true);
    for (const access of ['edit', 'read'] as const)
      await expect(a.run(turn({ access, reviewTurn: true }))).rejects.toThrow(/Gemini has no documented way to turn its command tools off /);
    expect(log().filter((l) => l.name === 'gemini')).toEqual([]);
  });

  it('a merge lists these files first for review', () => {
    for (const f of ['.claude/settings.json', 'web/.claude/skills/x/SKILL.md', '.mcp.json', '.codex/config.toml', '.gemini/settings.json', 'CLAUDE.md', 'AGENTS.md', 'sub/GEMINI.md'])
      expect(reviewCategory(f)).toBe('agent_config');
    expect(reviewCategory('docs/claude.txt')).toBeNull();
  });
});
