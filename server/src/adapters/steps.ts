/**
 * Turns the steps in a CLI's event stream into ActivityUpdates. Only named, harmless fields of a
 * tool call are read: never its output, a file's contents, the text of an edit or an MCP tool's
 * arguments. The activity feature cleans what is passed on.
 *  - Claude Code: https://code.claude.com/docs/en/headless (stream-json)
 *  - Codex CLI:   https://developers.openai.com/codex/noninteractive (--json)
 */
import type { ActivityUpdate } from './types.js';

type Obj = Record<string, unknown>;
type Send = ((u: ActivityUpdate) => void) | undefined;

const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** What one Claude Code tool call does. */
function claudeStep(name: string, input: Obj): Omit<ActivityUpdate, 'key' | 'status'> {
  switch (name) {
    case 'Read':
    case 'NotebookRead':
      return { kind: 'read', path: text(input.file_path) ?? text(input.notebook_path) };
    case 'LS':
      return { kind: 'read', path: text(input.path) };
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { kind: 'change', files: [{ path: text(input.file_path) ?? text(input.notebook_path) ?? '', change: 'changed' }] };
    case 'Bash':
    case 'PowerShell':
      return { kind: 'command', detail: text(input.command) };
    case 'Grep':
    case 'Glob':
      return { kind: 'search', detail: text(input.pattern) };
    case 'WebSearch':
      return { kind: 'web', detail: text(input.query) };
    case 'WebFetch':
      return { kind: 'web', url: text(input.url) };
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
      return { kind: 'plan' };
    case 'Task':
    case 'Agent':
      return { kind: 'subagent', detail: text(input.description) };
    case 'Skill':
      return { kind: 'tool', detail: text(input.skill) };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      return { kind: 'tool', detail: mcp ? `${mcp[2]} (${mcp[1]})` : name };
    }
  }
}

export class ClaudeSteps {
  constructor(private readonly send: Send) {}

  /** One parsed line of `--output-format stream-json`. */
  line(ev: Obj): void {
    if (!this.send) return;
    if (ev.type === 'assistant') {
      for (const c of list(obj(ev.message).content)) {
        const id = text(c.id);
        const name = text(c.name);
        if (c.type === 'tool_use' && id && name) this.send({ key: id, status: 'running', ...claudeStep(name, obj(c.input)) });
      }
    } else if (ev.type === 'user') {
      // Of a result, only whether it worked, and for a written file whether it is new.
      const created = obj(ev.tool_use_result).type === 'create';
      for (const c of list(obj(ev.message).content)) {
        const id = text(c.tool_use_id);
        if (c.type === 'tool_result' && id) this.send({ key: id, status: c.is_error === true ? 'failed' : 'done', ...(created ? { created } : {}) });
      }
    } else if (ev.type === 'result') {
      for (const d of list(ev.permission_denials)) {
        const id = text(d.tool_use_id);
        if (id) this.send({ key: id, status: 'refused' });
      }
    }
  }
}

const CODEX_CHANGE: Record<string, 'added' | 'changed' | 'deleted'> = { add: 'added', update: 'changed', delete: 'deleted' };

/** The command inside the shell call Codex wraps it in, such as `powershell.exe -NoProfile -Command "…"`. */
export function unwrapShell(command: string): string {
  const m = /^(?:"[^"]*[\\/])?(?:[^\s"]*[\\/])?(?:powershell|pwsh|cmd|bash|zsh|sh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(command);
  if (!m) return command;
  const inner = m[1]!.trim();
  const q = inner[0];
  return (q === '"' || q === "'") && inner.length > 1 && inner.endsWith(q) ? inner.slice(1, -1) : inner;
}

function codexStep(item: Obj): Omit<ActivityUpdate, 'key' | 'status'> | null {
  switch (item.type) {
    case 'command_execution':
      return { kind: 'command', detail: typeof item.command === 'string' ? unwrapShell(item.command) : null };
    case 'file_change':
      return { kind: 'change', files: list(item.changes).map((c) => ({ path: text(c.path) ?? '', change: CODEX_CHANGE[String(c.kind)] ?? 'changed' })) };
    case 'mcp_tool_call':
      return { kind: 'tool', detail: `${text(item.tool) ?? 'tool'} (${text(item.server) ?? 'MCP'})` };
    case 'web_search':
      return { kind: 'web', detail: text(item.query) };
    case 'todo_list':
      return { kind: 'plan' };
    case 'collab_tool_call':
      return { kind: 'subagent' };
    default:
      return null; // agent_message, reasoning, error and kinds this version does not know
  }
}

export class CodexSteps {
  constructor(private readonly send: Send) {}

  /** One parsed line of `codex exec --json`. */
  line(ev: Obj): void {
    if (!this.send || (ev.type !== 'item.started' && ev.type !== 'item.updated' && ev.type !== 'item.completed')) return;
    const item = obj(ev.item);
    const id = text(item.id);
    const step = codexStep(item);
    if (!id || !step) return;
    const s = item.status;
    const status = s === 'failed' ? 'failed' : s === 'declined' ? 'refused' : ev.type === 'item.completed' ? 'done' : 'running';
    this.send({ key: id, status, ...step });
  }
}
