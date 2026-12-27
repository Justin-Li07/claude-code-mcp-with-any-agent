import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import path from 'node:path';

const isWindows = process.platform === 'win32';

/** Finds an executable on PATH, like `where` or `which`. On Windows only PATHEXT extensions count. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = isWindows
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

export interface Launch {
  command: string;
  /** Arguments that come before the caller's own arguments. */
  prefixArgs: string[];
}

/**
 * Works out how to start an executable without a shell.
 * Windows `.cmd` and `.bat` files can only run through cmd.exe, which would re-parse every argument,
 * so for npm's standard shims we start node with the shim's target script directly.
 * Returns null for a batch file we cannot unwrap; callers then report the agent as unavailable.
 */
export function resolveLaunch(file: string): Launch | null {
  const ext = path.extname(file).toLowerCase();
  if (!isWindows || (ext !== '.cmd' && ext !== '.bat')) return { command: file, prefixArgs: [] };
  let body: string;
  try {
    body = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  // npm / cmd-shim: "%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*
  const m = body.match(/"%~?dp0%?\\([^"%]+?\.(?:c|m)?js)"\s+%\*/i);
  if (!m) return null;
  const dir = path.dirname(file);
  const script = path.resolve(dir, m[1]!);
  if (!existsSync(script)) return null;
  const localNode = path.join(dir, 'node.exe');
  const node = existsSync(localNode) ? localNode : process.execPath;
  return { command: node, prefixArgs: [script] };
}

/** Kills a process and all of its children. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (isWindows) {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      /* already gone is fine */
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }, 2000).unref();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Longest wait for a killed process tree to be gone. */
const TREE_GONE_MS = 60_000;

/** Kills a process and all of its children, and resolves when none of them is left. */
export async function stopTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  let gone: () => boolean;
  if (isWindows) {
    // taskkill names every process of the tree it found, so each one can be waited for.
    const pids = new Set([pid]);
    if (child.exitCode === null && child.signalCode === null) {
      const out = await new Promise<string>((resolve) => {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, (_err, stdout, stderr) => resolve(`${stdout}\n${stderr}`));
      });
      for (const n of out.match(/\d+/g) ?? []) if (Number(n) > 4 && Number(n) !== process.pid) pids.add(Number(n));
    }
    gone = () => ![...pids].some(alive);
  } else {
    killTree(child);
    gone = () => !alive(-pid); // the whole process group
  }
  const end = Date.now() + TREE_GONE_MS;
  while (!gone() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
}

/**
 * Windows: whether a program runs with this folder as its working folder, even one that its parent
 * left behind. Removing a folder in use fails with EBUSY; a worktree is never empty (it holds
 * `.git`), so otherwise nothing is removed and it fails with ENOTEMPTY. Elsewhere: false.
 */
export function folderInUse(dir: string): boolean {
  if (!isWindows || !existsSync(path.join(dir, '.git'))) return false;
  try {
    rmdirSync(dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EBUSY';
  }
  return false;
}

export interface RunOptions {
  launch: Launch;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  signal: AbortSignal;
  onStdout: (chunk: string) => void;
  /** Kill if the process runs longer than this. */
  timeoutMs?: number;
  /** While this returns true, the time does not count toward `timeoutMs`. */
  paused?: () => boolean;
}

export interface RunResult {
  code: number | null;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
}

/**
 * Starts a process with an argument array (never a shell) and streams its stdout. After an abort or
 * a timeout it settles only when the process and its children are gone.
 */
export function runProcess(opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      resolve({ code: null, stderr: '', aborted: true, timedOut: false });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(opts.launch.command, [...opts.launch.prefixArgs, ...opts.args], {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        windowsHide: true,
        detached: !isWindows, // own process group, so killTree can signal the group
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stderr = '';
    let aborted = false;
    let timedOut = false;
    let stopping: Promise<void> | null = null;
    const onAbort = () => {
      aborted = true;
      stopping ??= stopTree(child);
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const tooLong = () => {
      timedOut = true;
      stopping ??= stopTree(child);
    };
    let timer: NodeJS.Timeout | null = null;
    if (opts.timeoutMs && opts.paused) {
      const { paused } = opts;
      const step = Math.max(10, Math.min(5_000, opts.timeoutMs / 20));
      let left = opts.timeoutMs;
      timer = setInterval(() => {
        if (paused()) return;
        left -= step;
        if (left > 0) return;
        clearInterval(timer!);
        tooLong();
      }, step);
    } else if (opts.timeoutMs) timer = setTimeout(tooLong, opts.timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => opts.onStdout(d));
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (stderr.length < 20_000) stderr += d;
    });
    child.stdin!.on('error', () => {
      /* process may exit before reading stdin */
    });
    child.stdin!.end(opts.stdin ?? '');
    child.on('error', (err) => {
      opts.signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      opts.signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      const done = () => resolve({ code, stderr, aborted, timedOut });
      if (stopping) void stopping.then(done);
      else done();
    });
  });
}

/** Runs a short command (such as a status check) and returns its exit code and stdout. Never uses a shell. */
export async function runQuick(
  launch: Launch,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
  timeoutMs = 15_000,
  maxStdout = 50_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const ac = new AbortController();
  let stdout = '';
  try {
    const res = await runProcess({
      launch,
      args,
      cwd,
      // Status checks must never open a browser or sign-in page by themselves: BROWSER names no
      // real program, standard input is closed at once, and a hung check is killed.
      env: { ...env, BROWSER: 'none' },
      signal: ac.signal,
      timeoutMs,
      onStdout: (d) => {
        if (stdout.length < maxStdout) stdout += d;
      },
    });
    return { code: res.timedOut ? null : res.code, stdout, stderr: res.stderr };
  } catch {
    return { code: null, stdout: '', stderr: '' };
  }
}

/** Splits a stream of text into complete lines. */
export class LineSplitter {
  private buf = '';
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (line.trim()) this.onLine(line);
    }
  }
  end(): void {
    if (this.buf.trim()) this.onLine(this.buf.replace(/\r$/, ''));
    this.buf = '';
  }
}
