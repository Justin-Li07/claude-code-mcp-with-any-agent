/**
 * Making sure the ngrok the hub starts ends with the hub (docs/PROTOCOL.md, "Grok Bot connection").
 *
 * The Microsoft Store's ngrok leaves the job that Windows ends together with the hub, so it stayed
 * running when the hub's process was killed or its console window closed. A small keeper process,
 * detached from the hub and connected to it by a pipe, starts ngrok and stops it when the pipe
 * closes, however the hub ended. For the rare case that the keeper was killed as well, the hub also
 * records which process it started, and stops that one at its next start if it can prove it is the
 * same.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

/** Runs in the keeper: argv is '1' or '0' (ngrok detached, for tests), then the program and its arguments. */
const KEEPER = String.raw`
const { spawn } = require('node:child_process');
const [apart, file, ...args] = process.argv.slice(1);
const child = spawn(file, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: apart === '1' });
let over = false;
const stop = () => {
  if (over) return;
  child.kill('SIGKILL');
  setTimeout(stop, 300);
};
child.on('error', () => process.exit(127));
child.on('spawn', () => { if (process.connected) process.send({ pid: child.pid }); });
child.on('exit', (code) => { over = true; process.exit(code ?? 1); });
process.on('disconnect', stop);
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, stop);
if (!process.connected) stop();
`;

/** Starts a program under a keeper. The keeper passes the program's output and exit code on. */
export function spawnKept(file: string, args: string[], env: NodeJS.ProcessEnv, apart = false): ChildProcess {
  return spawn(process.execPath, ['-e', KEEPER, '--', apart ? '1' : '0', file, ...args], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    detached: true,
    env,
  });
}

/** What tells one process from another that later gets the same number. */
export interface ProcessIdentity {
  pid: number;
  started: string;
  command: string;
}

export interface NgrokRecord {
  ngrok: ProcessIdentity;
  hub: ProcessIdentity;
}

function output(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, env }, (err, stdout) => resolve(err ? null : stdout));
  });
}

function powershell(script: string, input: unknown): Promise<string | null> {
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Values go in through the environment, never into the script's text.
  return output(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { ...process.env, HUB_INPUT: JSON.stringify(input) });
}

const PS_READ = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$in = $env:HUB_INPUT | ConvertFrom-Json
function Read-One($id) {
  $c = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$id)
  if ($c) { @{ pid = [int]$c.ProcessId; started = $c.CreationDate.ToUniversalTime().ToString('o'); command = [string]$c.CommandLine } }
}
`;

/** Reads the identity of running processes. Null if the system cannot tell; missing ones are left out. */
export async function identify(pids: number[]): Promise<ProcessIdentity[] | null> {
  if (process.platform === 'win32') {
    const out = await powershell(`${PS_READ}\nConvertTo-Json -Compress @(foreach ($id in $in) { Read-One $id })`, pids);
    try {
      return out === null ? null : (JSON.parse(out.trim() || '[]') as ProcessIdentity[]);
    } catch {
      return null;
    }
  }
  const found: ProcessIdentity[] = [];
  for (const pid of pids) {
    // lstart is always 24 characters in the C locale. ps exits with 1 when there is no such process.
    const line = await output('ps', ['-ww', '-o', 'lstart=,command=', '-p', String(pid)], { ...process.env, LC_ALL: 'C' });
    const m = /^\s*(.{24})\s+(.+?)\s*$/.exec(line ?? '');
    if (m) found.push({ pid, started: m[1]!, command: m[2]! });
  }
  return found;
}

const same = (a: ProcessIdentity | undefined, b: ProcessIdentity) => !!a && a.pid === b.pid && a.started === b.started && a.command === b.command && b.command !== '';

/**
 * Stops the recorded ngrok if it still runs: only when its number, start time and command line all
 * match, and the hub that started it is gone. Returns what it found; 'unknown' and 'in_use' change
 * nothing.
 */
export async function stopLeftover(r: NgrokRecord): Promise<'stopped' | 'gone' | 'in_use' | 'unknown'> {
  // This process is not "another hub", even if it got the same number.
  const own = r.hub.pid === process.pid;
  if (process.platform === 'win32') {
    // One call that holds the process open, so its number cannot pass to another one in between.
    const out = await powershell(
      `${PS_READ}
function Test-Same($a, $b) { $a -and $b.command -and $a.started -ceq $b.started -and $a.command -ceq $b.command }
if (-not $in.own -and (Test-Same (Read-One $in.hub.pid) $in.hub)) { 'in_use'; exit }
$p = Get-Process -Id $in.ngrok.pid -ErrorAction SilentlyContinue
if (-not $p) { 'gone'; exit }
$null = $p.Handle
if (-not (Test-Same (Read-One $in.ngrok.pid) $in.ngrok)) { 'gone'; exit }
$p.Kill()
if ($p.WaitForExit(5000)) { 'stopped' } else { 'unknown' }`,
      { own, hub: r.hub, ngrok: r.ngrok },
    );
    const word = out?.trim();
    return word === 'stopped' || word === 'gone' || word === 'in_use' ? word : 'unknown';
  }
  const now = await identify([r.ngrok.pid, r.hub.pid]);
  if (!now) return 'unknown';
  if (!own && same(now.find((p) => p.pid === r.hub.pid), r.hub)) return 'in_use';
  if (!same(now.find((p) => p.pid === r.ngrok.pid), r.ngrok)) return 'gone';
  try {
    process.kill(r.ngrok.pid, 'SIGKILL');
    return 'stopped';
  } catch {
    return 'unknown';
  }
}
