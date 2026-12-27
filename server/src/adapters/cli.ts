import { findOnPath, LineSplitter, resolveLaunch, runProcess, type Launch } from '../spawn.js';
import type { TurnInput } from './types.js';
import { AdapterError, abortError, looksLikeAuthProblem, tail } from './types.js';

export type Env = NodeJS.ProcessEnv;

export interface CliLocation {
  path: string;
  launch: Launch | null;
}

export function locate(binary: string, env: Env): CliLocation | null {
  const p = findOnPath(binary, env);
  if (!p) return null;
  return { path: p, launch: resolveLaunch(p) };
}

/** Runs a vendor CLI for one turn, feeding each stdout line to `onLine`. */
export async function runCliTurn(opts: {
  vendor: string;
  launch: Launch;
  args: string[];
  stdin?: string;
  env: Env;
  input: TurnInput;
  onLine: (line: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const splitter = new LineSplitter(opts.onLine);
  let res;
  try {
    res = await runProcess({
      launch: opts.launch,
      args: opts.args,
      cwd: opts.input.cwd,
      env: opts.env,
      stdin: opts.stdin,
      signal: opts.input.signal,
      onStdout: (d) => splitter.push(d),
      timeoutMs: opts.timeoutMs ?? 30 * 60_000,
      paused: opts.input.askOwner && (() => opts.input.askOwner!.waiting()),
    });
  } catch (err) {
    throw new AdapterError(`Could not start ${opts.vendor}: ${(err as Error).message}`);
  }
  splitter.end();
  if (res.aborted) throw abortError();
  if (res.timedOut) throw new AdapterError(`${opts.vendor} took too long and was stopped`);
  if (res.code !== 0) {
    const detail = tail(res.stderr) || `exit code ${res.code}`;
    throw new AdapterError(`${opts.vendor} failed: ${detail}`, looksLikeAuthProblem(res.stderr));
  }
}

/** Parses a JSON line, or returns null. */
export function json(line: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(line) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Copy of the environment without the named variables. */
export function without(env: Env, names: string[]): Env {
  const out: Env = { ...env };
  for (const n of names) delete out[n];
  return out;
}

/** Joins text pieces from separate blocks with a blank line. */
export class TextJoiner {
  private any = false;
  private pendingBreak = false;
  constructor(private readonly onDelta: (t: string) => void) {}
  get hasText(): boolean {
    return this.any;
  }
  /** Marks the start of a new block. */
  block(): void {
    if (this.any) this.pendingBreak = true;
  }
  push(t: string): void {
    if (!t) return;
    if (this.pendingBreak) {
      this.onDelta('\n\n');
      this.pendingBreak = false;
    }
    this.any = true;
    this.onDelta(t);
  }
}
