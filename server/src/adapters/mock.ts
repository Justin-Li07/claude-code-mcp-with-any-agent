import type { ActivityUpdate, Detection, Driver, TurnInput, TurnResult } from './types.js';
import { AdapterError, abortError } from './types.js';

const DIRECTIVE = /\[mock:(?:say ([^\]]*)|(loop)|(slow)|(fail)|limit((?: [a-z]+=[^\s\]]+)*)|(steps)(?: (\d{1,4}))?)\]/;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function chunks(text: string, n: number): string[] {
  if (text.length <= 1) return [text];
  const size = Math.max(1, Math.ceil(text.length / n));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** Scriptable test agent. See "Mock agents" in docs/PROTOCOL.md. */
export class MockDriver implements Driver {
  readonly provider = 'mock' as const;

  constructor(
    private readonly chunkMs: number,
    private readonly slowMs = 30_000,
  ) {}

  async detect(): Promise<Detection> {
    return { available: true, reason: null, model: null };
  }

  /** The newest turn inputs, for tests (at most 200). */
  readonly inputs: TurnInput[] = [];

  async run(input: TurnInput): Promise<TurnResult> {
    this.inputs.push(input);
    if (this.inputs.length > 200) this.inputs.shift();
    let m = DIRECTIVE.exec(input.trigger.text);
    if (m?.[5] !== undefined) {
      // [mock:limit for=<agent id> until=<ISO time>]: a usage-limit failure, for that agent only.
      const opts = Object.fromEntries(m[5].trim().split(/\s+/).filter(Boolean).map((kv) => kv.split('=') as [string, string]));
      if (!opts.for || opts.for === input.agentId) {
        await sleep(this.chunkMs, input.signal);
        throw new AdapterError(`mock usage limit reached${opts.until ? `, resets at ${opts.until}` : ''}`);
      }
      m = null;
    }
    if (m?.[4]) {
      await sleep(this.chunkMs, input.signal);
      throw new AdapterError('mock failure');
    }
    if (m?.[3]) {
      const steps = Math.max(1, Math.round(this.slowMs / 500));
      // Sleep to fixed points from the start, so per-step overhead never adds up.
      const start = Date.now();
      for (let i = 0; i < steps; i++) {
        await sleep(Math.max(0, start + ((i + 1) * this.slowMs) / steps - Date.now()), input.signal);
        input.onDelta(i === 0 ? 'slow' : '.');
      }
      return { inputTokens: null, outputTokens: null };
    }
    if (m?.[6]) {
      await this.steps(input, m[7] ? Number(m[7]) : null);
      input.onDelta('steps done');
      return { inputTokens: null, outputTokens: null };
    }
    let reply: string;
    if (m?.[1] !== undefined) reply = m[1];
    else if (m?.[2]) reply = `@${input.agentId === 'mock-a' ? 'mock-b' : 'mock-a'} [mock:loop]`;
    else reply = 'echo: ' + input.trigger.text.replace(/@/g, '');
    for (const part of chunks(reply, 4)) {
      await sleep(this.chunkMs, input.signal);
      input.onDelta(part);
    }
    return { inputTokens: null, outputTokens: null };
  }

  /** [mock:steps] and [mock:steps N]; see docs/contract/activity.md. */
  private async steps(input: TurnInput, reads: number | null): Promise<void> {
    const send = (u: ActivityUpdate) => input.onActivity?.(u);
    if (reads !== null) {
      for (let i = 0; i < reads; i++) send({ key: `r${i}`, kind: 'read', status: 'done', path: `file-${i}.txt` });
      return;
    }
    const sample: [ActivityUpdate, ActivityUpdate['status']][] = [
      [{ key: 's1', kind: 'read', status: 'running', path: 'index.html' }, 'done'],
      [{ key: 's2', kind: 'search', status: 'running', detail: 'color:' }, 'done'],
      [{ key: 's3', kind: 'change', status: 'running', files: [{ path: 'style.css', change: 'changed' }] }, 'done'],
      [{ key: 's4', kind: 'command', status: 'running', detail: 'npm test' }, 'done'],
      [{ key: 's5', kind: 'command', status: 'running', detail: 'npm run lint' }, 'failed'],
      [{ key: 's6', kind: 'command', status: 'running', detail: 'git push' }, 'refused'],
    ];
    for (const [step, end] of sample) {
      send(step);
      await sleep(this.chunkMs, input.signal);
      send({ key: step.key, status: end });
    }
  }
}
