/**
 * Adapters for the vendor agents. Each runs the vendor's official CLI, signed in by the owner
 * with their subscription. Under "No paid usage" (docs/PROTOCOL.md) there is no API-key fallback:
 * billing variables are removed from every CLI's environment (see billing.ts), and an agent is
 * unavailable when its CLI reports an API-key or cloud-provider sign-in, or when the hub cannot
 * tell how it is signed in. The sign-in is checked again in the room's folder before each turn,
 * because project settings can change it. Flags follow the vendors' docs:
 *  - Claude Code: https://code.claude.com/docs/en/headless , /cli-reference , /authentication
 *  - Gemini CLI:  https://geminicli.com/docs/cli/headless , /get-started/authentication
 *  - Codex CLI:   https://developers.openai.com/codex/noninteractive , /codex/auth
 *  - Grok CLI:    https://docs.grok.com/build/cli/reference , /build/cli/headless-scripting
 * No adapter passes a flag that bypasses the CLI's permission checks, and none reads a CLI's
 * stored credentials. The prompt goes over stdin where the CLI supports it, so message text never
 * appears on a command line.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Launch } from '../spawn.js';
import { runQuick } from '../spawn.js';
import { isRemovedVar, subscriptionEnv } from './billing.js';
import { json, locate, runCliTurn, TextJoiner, type Env } from './cli.js';
import type { Detection, Driver, TurnInput, TurnResult } from './types.js';
import { AdapterError, isAbort } from './types.js';

/** MCP server name for the hub's per-turn tools, and the variable that carries the token. */
export const TURN_MCP_SERVER = 'hub-turn';
const TURN_MCP_SERVER_CODEX = 'hub_turn';
export const TURN_TOKEN_VAR = 'AGENT_HUB_TURN_TOKEN';

const SHIM_REASON = (name: string) =>
  `${name} is installed as a Windows batch file that cannot be started safely. Reinstall it with npm`;

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function sum(...v: (number | null)[]): number | null {
  const known = v.filter((x): x is number => x !== null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

abstract class VendorDriver implements Driver {
  abstract readonly provider: 'claude' | 'gemini' | 'grok' | 'gpt';
  abstract readonly label: string;
  protected launch: Launch | null = null;
  /** Whether a run can be started without any tool that runs commands, for review turns. */
  protected readonly canRunWithoutCommands: boolean = false;
  /** Default model when the agent has none set. */
  protected model: string | null = null;
  /** The hub's environment without any billing variable. Used for every CLI process. */
  protected readonly env: Env;

  constructor(env: Env) {
    this.env = subscriptionEnv(env);
  }

  abstract detect(): Promise<Detection>;
  /** Null when the CLI is signed in with the owner's subscription; otherwise a plain reason. */
  protected abstract checkSignIn(launch: Launch, cwd: string): Promise<string | null>;
  protected abstract runCli(input: TurnInput, model: string | null, launch: Launch, env: Env): Promise<TurnResult>;

  async run(input: TurnInput): Promise<TurnResult> {
    const launch = this.launch;
    if (!launch) throw new AdapterError(`${this.label} is not available`);
    if (input.reviewTurn && !this.canRunWithoutCommands) throw new AdapterError(noReviewReason(this.label));
    const problem = await this.checkSignIn(launch, input.cwd);
    if (problem) throw new AdapterError(problem, true);
    // The turn token reaches the CLI only through its environment, for this run only.
    const env = input.mcp ? { ...this.env, [TURN_TOKEN_VAR]: input.mcp.token } : this.env;
    return this.runCli(input, input.model ?? this.model, launch, env);
  }

  /** Locates the CLI and checks its sign-in. */
  protected async detectCli(binary: string, name: string, model: string | null): Promise<Detection> {
    const cli = locate(binary, this.env);
    if (!cli) return this.no(`${name} is not installed`, 'not_installed');
    if (!cli.launch) return this.no(SHIM_REASON(name));
    const problem = await this.checkSignIn(cli.launch, process.cwd());
    if (problem) return this.no(problem, signInKind(problem));
    this.launch = cli.launch;
    this.model = model;
    return { available: true, reason: null, model };
  }

  protected no(reason: string, kind: Detection['kind'] = 'error'): Detection {
    this.launch = null;
    return { available: false, reason, model: null, kind };
  }
}

/** Why a CLI without a documented way to turn its command tools off takes no review turn. */
export const noReviewReason = (name: string) =>
  `${name} has no documented way to turn its command tools off for one run, so it cannot review Grok Bot code. A Claude or GPT agent can`;

/** A sign-in problem is "not signed in" only when no sign-in exists; any other problem is an error. */
export function signInKind(problem: string): 'not_signed_in' | 'error' {
  return /\bis not signed in\b/.test(problem) || problem === GEMINI_CANNOT_TELL ? 'not_signed_in' : 'error';
}

// Claude ---------------------------------------------------------------------------------------

/** Reason for a `claude auth status` result, or null for a Claude subscription sign-in. */
export function claudeSignInProblem(code: number | null, stdout: string): string | null {
  if (code === 1) return 'Claude Code is not signed in. Run `claude` once and sign in with your Claude plan';
  if (code !== 0) return 'Could not tell how Claude Code is signed in, so it is not used';
  const method = json(stdout.trim())?.authMethod;
  if (method === 'claude.ai' || method === 'oauth_token') return null;
  if (method === 'api_key' || method === 'api_key_helper')
    return 'Claude Code is set up to use an API key, which may be billed. Remove the key or apiKeyHelper from its settings and sign in with your Claude plan';
  if (method === 'third_party')
    return 'Claude Code is set up for a cloud provider such as Bedrock, Vertex AI or Foundry, which is billed. Remove that setting and sign in with your Claude plan';
  if (method === 'none') return 'Claude Code is not signed in. Run `claude` once and sign in with your Claude plan';
  return 'Could not tell how Claude Code is signed in, so it is not used';
}

/** Claude Code's tools that run commands or code, or load something that can. Named only to deny them. */
const CLAUDE_COMMAND_TOOLS = ['Bash', 'PowerShell', 'Monitor', 'REPL', 'NotebookEdit', 'Skill', 'Agent', 'Task', 'Workflow'];

export class ClaudeAdapter extends VendorDriver {
  readonly label = 'Claude';
  readonly provider = 'claude' as const;
  protected override readonly canRunWithoutCommands = true;

  detect(): Promise<Detection> {
    return this.detectCli('claude', 'Claude Code', this.env.CLAUDE_MODEL || null);
  }

  protected async checkSignIn(launch: Launch): Promise<string | null> {
    // `claude auth status` prints JSON and exits 0 when signed in. Only authMethod is read; the
    // rest (which names the account) is discarded and never logged. It runs outside the room's
    // folder: turns ignore that folder's settings, and a helper named there must not start.
    const st = await runQuick(launch, ['auth', 'status'], this.env, os.homedir());
    return claudeSignInProblem(st.code, st.stdout);
  }

  protected async runCli(input: TurnInput, model: string | null, launch: Launch, env: Env): Promise<TurnResult> {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    const web = input.webAccess === false ? [] : ['WebSearch', 'WebFetch'];
    if (input.reviewTurn) {
      // The agent reads Grok Bot code nobody reviewed: no tool that runs commands or writes files
      // exists in this run, whatever the owner's user settings allow. --restricted ignores every
      // settings file, plugins and language servers, --strict-mcp-config leaves only the hub's
      // server, and --tools names all there is. The command tools are denied by name too, which
      // wins over any allow rule.
      args.push('--permission-mode', 'dontAsk', '--restricted', '--strict-mcp-config');
      args.push('--tools', ['Read', 'Grep', 'Glob', ...web].join(','), '--disallowedTools', ...CLAUDE_COMMAND_TOOLS);
    } else if (input.access === 'edit') {
      // Edit access: acceptEdits auto-accepts file edits in the working folder; other tools keep
      // their normal checks.
      // Only the owner's user settings load. In -p mode Claude Code would otherwise trust the
      // folder: it would run hooks from its .claude/settings.json and start the servers in its
      // .mcp.json by itself, and that code may come from a merged Grok Bot branch.
      args.push('--permission-mode', 'acceptEdits', '--setting-sources', 'user');
    } else {
      // Read access: --restricted confines the file tools to the working folder, removes the
      // tools that run commands, and ignores the user's and project's settings files, so their
      // allow rules cannot widen it. --tools offers only reading tools (no Edit or Write), and
      // dontAsk refuses anything not allowed instead of waiting for a person.
      const tools = ['Read', 'Grep', 'Glob', ...web];
      // --restricted still starts the servers in .mcp.json, so --strict-mcp-config leaves only the
      // hub's own server.
      args.push('--permission-mode', 'dontAsk', '--restricted', '--strict-mcp-config', '--tools', tools.join(','));
    }
    // No hooks at all: the owner's own hooks could run project files too (a formatter, for example).
    args.push('--settings', '{"disableAllHooks":true}');
    // Web research: let its own WebSearch and WebFetch tools run without a prompt. This gives
    // shell commands no network access; Bash still needs approval, which -p cannot give.
    // With web research off in the room, both tools are denied outright.
    if (input.webAccess === false) args.push('--disallowedTools', 'WebSearch', 'WebFetch');
    else args.push('--allowedTools', 'WebSearch', 'WebFetch');
    if (input.mcp) {
      // The hub's tools for this turn. The token stays in the environment: Claude Code expands
      // ${VAR} in MCP configuration, so neither the command line nor any file holds it.
      const config = { mcpServers: { [TURN_MCP_SERVER]: { type: 'http', url: input.mcp.url, headers: { Authorization: `Bearer \${${TURN_TOKEN_VAR}}` } } } };
      args.push('--mcp-config', JSON.stringify(config), '--allowedTools', `mcp__${TURN_MCP_SERVER}`);
    }
    // AFK mode: one exact Bash rule per allowed command. Claude Code matches `Bash(cmd)` against
    // that exact command only; `cmd:*` prefix rules are never used.
    if (input.access === 'edit' && !input.reviewTurn)
      for (const c of input.allowedCommands ?? []) args.push('--allowedTools', `Bash(${c})`);
    if (model) args.push('--model', model);
    const out = new TextJoiner(input.onDelta);
    let partial = false;
    let result: TurnResult = { inputTokens: null, outputTokens: null };
    let failure: string | null = null;
    try {
      await runCliTurn({
        vendor: 'Claude Code',
        launch,
        args,
        stdin: input.prompt,
        env,
        input,
        onLine: (line) => {
          const ev = json(line);
          if (!ev) return;
          if (ev.type === 'stream_event') {
            const e = ev.event as { type?: string; delta?: { type?: string; text?: string }; content_block?: { type?: string } };
            if (e?.type === 'content_block_start' && e.content_block?.type === 'text') out.block();
            if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
              partial = true;
              out.push(e.delta.text);
            }
          } else if (ev.type === 'assistant' && !partial && !ev.parent_tool_use_id) {
            const content = (ev.message as { content?: { type: string; text?: string }[] })?.content ?? [];
            for (const c of content) {
              if (c.type === 'text' && c.text) {
                out.block();
                out.push(c.text);
              }
            }
          } else if (ev.type === 'result') {
            const u = (ev.usage ?? {}) as Record<string, unknown>;
            result = {
              inputTokens: sum(num(u.input_tokens), num(u.cache_creation_input_tokens), num(u.cache_read_input_tokens)),
              outputTokens: num(u.output_tokens),
            };
            if (ev.is_error) failure = typeof ev.result === 'string' ? ev.result : 'Claude Code reported an error';
            else if (!out.hasText && typeof ev.result === 'string') out.push(ev.result);
          }
        },
      });
    } catch (err) {
      if (failure && !isAbort(err)) throw new AdapterError(`Claude Code: ${failure}`);
      throw err;
    }
    if (failure) throw new AdapterError(`Claude Code: ${failure}`);
    return result;
  }

}

// Gemini ---------------------------------------------------------------------------------------

export const GEMINI_CANNOT_TELL =
  'Gemini CLI is not set to sign in with Google. Run gemini once, choose "Sign in with Google" and sign in, so its settings show security.auth.selectedType "oauth-personal". API keys and Vertex AI are not used';

/** Removes // and /* *\/ comments outside strings, since Gemini's settings files may have them. */
export function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  return out;
}

/**
 * `.env` files Gemini CLI may load by itself: `.gemini/.env` and `.env` in the room's folder and
 * each folder above it, then in the home folder. Its docs give no way to turn this off without
 * changing the owner's settings, and `.gemini/.env` is never filtered.
 */
export function geminiEnvFiles(env: Env, cwd: string): string[] {
  const out: string[] = [];
  for (let dir = path.resolve(cwd); ; ) {
    out.push(path.join(dir, '.gemini', '.env'), path.join(dir, '.env'));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  for (const f of [path.join(home, '.gemini', '.env'), path.join(home, '.env')]) if (!out.includes(f)) out.push(f);
  return out;
}

/** Variable names set in a .env file. Values are dropped as each line is read and never kept. */
export function envFileNames(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
    if (m) names.push(m[1]!);
  }
  return names;
}

/**
 * Why Gemini cannot run here, or null: a .env file it could load sets a variable the hub removes
 * (an API key, Vertex AI or a base URL), which would bring it back.
 */
export function geminiEnvFileProblem(env: Env, cwd: string): string | null {
  for (const file of geminiEnvFiles(env, cwd)) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const bad = [...new Set(envFileNames(text).filter(isRemovedVar))];
    if (bad.length)
      return `Gemini CLI would load ${bad.join(', ')} from ${file}, which the hub removes so that no API key or other server is used. Remove ${bad.length > 1 ? 'them' : 'it'} from that file to use Gemini`;
  }
  return null;
}

/** `.env` names that can load code into, or change the settings of, the programs Gemini CLI starts. */
const GEMINI_CODE_VARS = /^(NODE_.*|PATH|PATHEXT|COMSPEC|SHELL|BASH_ENV|ENV|LD_.*|DYLD_.*|GIT_.*|GEMINI_.*|PYTHON.*|NPM_CONFIG_.*)$/i;
/** Settings a project's .gemini/settings.json may have: they start nothing. */
const GEMINI_PLAIN_KEYS = new Set(['selectedAuthType', 'theme', 'ui', 'model']);
/** Entries of a project's .gemini folder that start nothing by themselves. */
const GEMINI_PLAIN_FILES = new Set(['settings.json', '.env', 'gemini.md', '.gitignore', 'commands', 'styleguide.md', 'config.yaml']);

/**
 * Why Gemini cannot run in this folder, or null. A project's `.gemini` folder can start programs by
 * itself (hooks, MCP servers, tool discovery, extensions, a sandbox), and Gemini CLI documents no
 * run option that ignores it: an untrusted folder makes a run without a person fail. The code may
 * come from a merged Grok Bot branch, so the hub refuses instead of guessing.
 */
export function geminiProjectProblem(env: Env, cwd: string): string | null {
  const home = path.resolve(env.USERPROFILE || env.HOME || os.homedir());
  for (let dir = path.resolve(cwd); dir !== home; ) {
    const why = (what: string) =>
      `Gemini CLI would load ${what} from this project by itself, which can run programs without asking. The hub does not run Gemini here. Remove it from the project to use Gemini`;
    const folder = path.join(dir, '.gemini');
    let entries: string[] = [];
    try {
      entries = readdirSync(folder);
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return why(folder);
    }
    if (entries.some((e) => !GEMINI_PLAIN_FILES.has(e.toLowerCase()))) return why(folder);
    if (entries.some((e) => e.toLowerCase() === 'settings.json')) {
      const file = path.join(folder, 'settings.json');
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(stripJsonComments(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || '{}') as Record<string, unknown>;
      } catch {
        return why(file);
      }
      const security = (data.security ?? {}) as Record<string, unknown>;
      if (Object.keys(data).some((k) => k !== 'security' && !GEMINI_PLAIN_KEYS.has(k)) || Object.keys(security).some((k) => k !== 'auth')) return why(file);
    }
    for (const file of [path.join(folder, '.env'), path.join(dir, '.env')]) {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const bad = envFileNames(text).filter((n) => GEMINI_CODE_VARS.test(n));
      if (bad.length) return why(`${[...new Set(bad)].join(', ')} in ${file}`);
    }
    // Up to the repository's top folder; without one, only the room's own folder.
    const up = path.dirname(dir);
    if (up === dir || existsSync(path.join(dir, '.git')) || !insideRepo(up)) break;
    dir = up;
  }
  return null;
}

function insideRepo(start: string): boolean {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/**
 * Gemini CLI's settings files, lowest precedence first: system defaults, user, workspace, system.
 * These hold preferences only; the sign-in itself is cached elsewhere and never opened.
 * See https://geminicli.com/docs/reference/configuration
 */
export function geminiSettingsFiles(env: Env, cwd: string): string[] {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const sysDir =
    process.platform === 'win32'
      ? 'C:\\ProgramData\\gemini-cli'
      : process.platform === 'darwin'
        ? '/Library/Application Support/GeminiCli'
        : '/etc/gemini-cli';
  const system = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || path.join(sysDir, 'settings.json');
  const defaults = env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || path.join(path.dirname(system), 'system-defaults.json');
  const user = path.join(home, '.gemini', 'settings.json');
  const workspace = path.join(cwd, '.gemini', 'settings.json');
  const files = [defaults, user];
  if (path.resolve(workspace) !== path.resolve(user)) files.push(workspace);
  files.push(system);
  return files;
}

/**
 * Why Gemini CLI cannot be used, or null when its settings show the Google account sign-in.
 * Every settings file that names an auth type must name "oauth-personal", and the one that
 * applies must exist. A file that cannot be read as JSON means the hub cannot tell.
 */
export function geminiSignInProblem(files: string[]): string | null {
  let selected: string | null = null;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // missing files are normal
    }
    let data: unknown;
    try {
      data = JSON.parse(stripJsonComments(text.replace(/^\uFEFF/, '')) || '{}');
    } catch {
      return `The hub cannot read Gemini CLI's settings file ${file}, so it cannot tell how Gemini is signed in`;
    }
    const d = (data ?? {}) as { security?: { auth?: { selectedType?: unknown; enforcedType?: unknown } }; selectedAuthType?: unknown };
    for (const v of [d.security?.auth?.selectedType, d.security?.auth?.enforcedType, d.selectedAuthType]) {
      if (v === undefined || v === null) continue;
      if (v !== 'oauth-personal')
        return `Gemini CLI is set to sign in with "${String(v)}" in ${file}. Only "Sign in with Google" is used, so no API key or Vertex AI usage is billed`;
    }
    const v = d.security?.auth?.selectedType ?? d.selectedAuthType;
    if (v !== undefined && v !== null) selected = String(v);
  }
  return selected === 'oauth-personal' ? null : GEMINI_CANNOT_TELL;
}

export class GeminiAdapter extends VendorDriver {
  readonly label = 'Gemini';
  readonly provider = 'gemini' as const;

  async detect(): Promise<Detection> {
    const d = await this.detectCli('gemini', 'Gemini CLI', this.env.GEMINI_MODEL || null);
    return d;
  }

  protected async checkSignIn(_launch: Launch, cwd: string): Promise<string | null> {
    // Gemini CLI documents no status command. Its settings files record the chosen sign-in
    // (security.auth.selectedType) without any secret, so those are read, in the room's folder
    // too because workspace settings can change it. The cached sign-in itself is never opened.
    // API-key and Vertex variables are already removed from its environment (billing.ts).
    return geminiSignInProblem(geminiSettingsFiles(this.env, cwd)) ?? geminiEnvFileProblem(this.env, cwd) ?? geminiProjectProblem(this.env, cwd);
  }

  protected async runCli(input: TurnInput, model: string | null, launch: Launch, env: Env): Promise<TurnResult> {
    // Headless mode: stdin carries the conversation and -p adds a fixed instruction after it.
    const args = ['-p', 'Write your reply to the chat above.', '--output-format', 'stream-json'];
    // Edit access: auto_edit approves file edits; shell tools keep their normal checks.
    // Read access: plan, Gemini CLI's read-only mode.
    args.push('--approval-mode', input.access === 'edit' ? 'auto_edit' : 'plan');
    if (model) args.push('--model', model);
    const out = new TextJoiner(input.onDelta);
    let result: TurnResult = { inputTokens: null, outputTokens: null };
    let failure: string | null = null;
    try {
      await runCliTurn({
        vendor: 'Gemini CLI',
        launch,
        args,
        stdin: input.prompt,
        env,
        input,
        onLine: (line) => {
          const ev = json(line);
          if (!ev) return;
          if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
            if (!ev.delta) out.block();
            out.push(ev.content);
          } else if (ev.type === 'error' && ev.severity === 'error') {
            failure = String(ev.message ?? 'error');
          } else if (ev.type === 'result') {
            const s = (ev.stats ?? {}) as Record<string, unknown>;
            result = { inputTokens: num(s.input_tokens), outputTokens: num(s.output_tokens) };
            if (ev.status === 'error') failure = String((ev.error as { message?: string })?.message ?? 'error');
          }
        },
      });
    } catch (err) {
      if (failure && !isAbort(err)) throw new AdapterError(`Gemini CLI: ${failure}`);
      throw err;
    }
    if (failure) throw new AdapterError(`Gemini CLI: ${failure}`, /auth|sign in|log ?in|credential/i.test(failure));
    return result;
  }

}

// GPT (Codex CLI) ------------------------------------------------------------------------------

/** Reason for a `codex login status` result, or null for a ChatGPT sign-in. */
export function codexSignInProblem(code: number | null, output: string): string | null {
  if (code === null) return 'Could not tell how Codex CLI is signed in, so it is not used';
  if (code !== 0) return 'Codex CLI is not signed in. Run `codex login` and sign in with your ChatGPT plan';
  if (/api key/i.test(output))
    return 'Codex CLI is signed in with an API key, which is billed. Run `codex logout`, then `codex login` with your ChatGPT plan';
  if (/logged in using chatgpt/i.test(output)) return null;
  return 'Could not tell how Codex CLI is signed in, so it is not used';
}

/** Codex wraps API errors as JSON inside the message; show the inner message. */
function codexMessage(raw: unknown): string {
  const s = String(raw);
  const inner = json(s) as { error?: { message?: string } } | null;
  return inner?.error?.message ?? s;
}

/** Model slugs from `codex debug models` that are visible to the account, by priority. */
export function visibleCodexModels(stdout: string): string[] {
  const data = json(stdout.trim()) as { models?: { slug?: unknown; visibility?: unknown; priority?: unknown }[] } | null;
  if (!data || !Array.isArray(data.models)) return [];
  return data.models
    .filter((m) => typeof m.slug === 'string' && m.visibility === 'list')
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
    .map((m) => m.slug as string);
}

/** The top-level `model` in Codex's config.toml, or null. */
export function configuredCodexModel(env: Env): string | null {
  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex');
  let text: string;
  try {
    text = readFileSync(path.join(home, 'config.toml'), 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // top-level keys only
    const m = line.match(/^\s*model\s*=\s*"([^"]+)"/);
    if (m) return m[1]!;
  }
  return null;
}

/** The main checkout a linked worktree belongs to, from its `.git` file, or null. */
function mainCheckout(root: string): string | null {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(path.join(root, '.git'), 'utf8'));
    if (!m) return null;
    const common = path.resolve(root, m[1]!, '..', '..');
    return path.basename(common).toLowerCase() === '.git' ? path.dirname(common) : null;
  } catch {
    return null; // a folder, or none
  }
}

/**
 * A `-c` value that marks the turn's folder untrusted for this run: the folder, every folder above
 * it, and the main checkout of its worktree, since Codex may look the trust up under any of them.
 * An inline table, because a dotted key would split a path at its dots.
 */
export function codexUntrusted(cwd: string): string {
  const dirs = new Set<string>();
  const add = (d: string) => {
    for (const form of [d, d.toLowerCase()]) dirs.add(process.platform === 'win32' ? form : d);
  };
  const starts = [path.resolve(cwd)];
  try {
    starts.push(realpathSync.native(cwd));
  } catch {
    // the turn fails by itself when the folder is missing
  }
  for (const start of starts) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      add(dir);
      const main = mainCheckout(dir);
      if (main) add(main);
      if (path.dirname(dir) === dir) break;
    }
  }
  return `projects={${[...dirs].map((d) => `${JSON.stringify(d)}={trust_level="untrusted"}`).join(',')}}`;
}

/** Codex features that run commands or start other programs; all are off in a review turn. */
const CODEX_COMMAND_FEATURES = ['shell_tool', 'hooks', 'plugins', 'computer_use', 'browser_use'];

export class GptAdapter extends VendorDriver {
  readonly label = 'GPT';
  readonly provider = 'gpt' as const;
  protected override readonly canRunWithoutCommands = true;

  async detect(): Promise<Detection> {
    const d = await this.detectCli('codex', 'Codex CLI', this.env.CODEX_MODEL || null);
    if (d.available && !this.model && this.launch) {
      this.model = await this.usableDefaultModel(this.launch);
      return { ...d, model: this.model };
    }
    return d;
  }

  /**
   * When the model set in Codex's config.toml is not one the account can use, picks the first
   * model `codex debug models` lists as visible. That command is not documented as stable, so
   * any failure means "no information" and the CLI's own default is kept (returns null).
   * Only the top-level `model` setting is read from config.toml, never credentials.
   */
  private async usableDefaultModel(launch: Launch): Promise<string | null> {
    // The list is long (about 260 KB with descriptions), so allow plenty of output.
    const st = await runQuick(launch, ['debug', 'models'], this.env, process.cwd(), 15_000, 4_000_000);
    if (st.code !== 0) return null;
    const visible = visibleCodexModels(st.stdout);
    if (!visible.length) return null;
    const configured = configuredCodexModel(this.env);
    if (configured && visible.includes(configured)) return null;
    return visible[0]!;
  }

  protected async checkSignIn(launch: Launch): Promise<string | null> {
    // `codex login status` exits 0 when signed in and names the method (on stderr). It runs
    // outside the room's folder, whose .codex/ settings the turns ignore too.
    const st = await runQuick(launch, ['login', 'status'], this.env, os.homedir());
    return codexSignInProblem(st.code, st.stdout + '\n' + st.stderr);
  }

  protected async runCli(input: TurnInput, model: string | null, launch: Launch, env: Env): Promise<TurnResult> {
    // `codex exec` keeps its default read-only sandbox. `-` reads the prompt from stdin.
    // Read access keeps the default read-only sandbox; edit access uses workspace-write.
    // A review turn is read-only and goes without Codex's command tools (below): the read-only
    // sandbox alone still runs commands.
    const write = input.access === 'edit' && !input.reviewTurn;
    const args = ['exec', '--json', '--cd', input.cwd, '--sandbox', write ? 'workspace-write' : 'read-only'];
    // workspace-write also lets Codex write to the temp folders ($TMPDIR, which is %TEMP% on
    // Windows, and /tmp) by default. Edit access means the project folder only, so exclude them.
    if (write) {
      args.push('-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true');
    }
    if (input.reviewTurn) {
      // `features.shell_tool` is Codex's documented switch for its command tools; an unknown name
      // stops the run, so an older Codex fails closed. The owner's config.toml is not loaded: MCP
      // servers it names are programs that run outside the sandbox. Only its model is kept.
      args.push('--ignore-user-config', '--ignore-rules', ...CODEX_COMMAND_FEATURES.flatMap((f) => ['--disable', f]));
      model ??= configuredCodexModel(this.env);
    }
    // Codex refuses to run outside a Git repository (or a folder it trusts). Rooms may use any
    // folder, so skip that check; the sandbox above is always set explicitly and stays on.
    args.push('--skip-git-repo-check');
    // Codex loads a project's .codex/ folder (settings, MCP servers that run outside the sandbox,
    // hooks) once the owner trusted the project, and a worktree can inherit that. The code may come
    // from a merged Grok Bot branch, so the folder counts as untrusted for this run.
    args.push('-c', codexUntrusted(input.cwd), '-c', 'approval_policy="never"');
    // Use the OpenAI provider with the ChatGPT sign-in, whatever config.toml says, so a custom
    // paid provider set there is never used.
    args.push('-c', 'model_provider="openai"');
    // Web research with Codex's own search tool. This is separate from the sandbox's network
    // access, which stays off. With web research off in the room, the search tool is disabled.
    args.push('--web-search', input.webAccess === false ? 'disabled' : 'live');
    if (input.mcp) {
      // The hub's tools for this turn; Codex reads the bearer token from the named variable.
      args.push('-c', `mcp_servers.${TURN_MCP_SERVER_CODEX}.url=${JSON.stringify(input.mcp.url)}`);
      args.push('-c', `mcp_servers.${TURN_MCP_SERVER_CODEX}.bearer_token_env_var="${TURN_TOKEN_VAR}"`);
    }
    if (model) args.push('--model', model);
    args.push('-');
    const out = new TextJoiner(input.onDelta);
    let result: TurnResult = { inputTokens: null, outputTokens: null };
    let failure: string | null = null;
    try {
      await runCliTurn({
        vendor: 'Codex CLI',
        launch,
        args,
        stdin: input.prompt,
        env,
        input,
        onLine: (line) => {
          const ev = json(line);
          if (!ev) return;
          const item = ev.item as { type?: string; text?: string } | undefined;
          if (ev.type === 'item.completed' && item?.type === 'agent_message' && item.text) {
            out.block();
            out.push(item.text);
          } else if (ev.type === 'turn.completed') {
            const u = (ev.usage ?? {}) as Record<string, unknown>;
            result = { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens) };
          } else if (ev.type === 'turn.failed') {
            failure = codexMessage((ev.error as { message?: string })?.message ?? 'the turn failed');
          } else if (ev.type === 'error') {
            failure = String(ev.message ?? 'error');
          }
        },
      });
    } catch (err) {
      if (failure && !isAbort(err)) throw new AdapterError(`Codex CLI: ${failure}`);
      throw err;
    }
    if (failure) throw new AdapterError(`Codex CLI: ${failure}`);
    return result;
  }

}

// Grok (local Grok CLI) ------------------------------------------------------------------------

export const GROK_EDIT_NOTE =
  '\n\n_Grok CLI ran with its own default permission checks. It has no documented mode that approves only file edits, so the hub gave it no extra approval._';
export const GROK_NO_READ_ONLY =
  'Grok CLI has no documented read-only mode for non-interactive runs, so it cannot run in a read-only room. Give the room edit access, or ask a Grok Bot instead';
export const GROK_CANNOT_TELL =
  'Grok CLI documents no command or setting that shows how it is signed in, and an API key in its config.toml takes precedence over your sign-in, so the hub cannot confirm it uses no API credits. Use a Grok Bot for Grok instead';

const GROK_PROMPT_MAX = 24_000; // the Windows command line is limited to 32,767 characters

export class GrokAdapter extends VendorDriver {
  readonly label = 'Grok';
  readonly provider = 'grok' as const;

  detect(): Promise<Detection> {
    return this.detectCli('grok', 'Grok CLI', this.env.GROK_MODEL || null);
  }

  protected async checkSignIn(): Promise<string | null> {
    return GROK_CANNOT_TELL;
  }

  override async run(input: TurnInput): Promise<TurnResult> {
    if (input.access === 'read') throw new AdapterError(GROK_NO_READ_ONLY);
    return super.run(input);
  }

  protected async runCli(input: TurnInput, model: string | null, launch: Launch, env: Env): Promise<TurnResult> {
    // `grok -p` takes the prompt as an argument. It is passed as one array element, never through
    // a shell, and a batch-file install is refused in detect().
    const prompt = input.prompt;
    if (prompt.length > GROK_PROMPT_MAX)
      throw new AdapterError(`The conversation is too long for Grok CLI, which takes it on the command line (at most ${GROK_PROMPT_MAX.toLocaleString('en-US')} characters). Save long work as a file and name it instead`);
    const args = ['-p', prompt, '--output-format', 'plain', '--no-auto-update'];
    if (model) args.push('--model', model);
    // Grok CLI documents no per-run mode that allows file edits but keeps other checks, so it
    // always runs with its default permissions and says so when the room allows edits.
    await runCliTurn({
      vendor: 'Grok CLI',
      launch,
      args,
      env,
      input,
      onLine: (line) => input.onDelta(line + '\n'),
    });
    input.onDelta(GROK_EDIT_NOTE);
    return { inputTokens: null, outputTokens: null };
  }

}
