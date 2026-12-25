/**
 * Keeps the computer awake while an AFK session runs, if the system allows it (see "When it ends"
 * in docs/PROTOCOL.md). Each call starts a small helper process; the returned function ends it.
 * Nothing here is given any text from agents: the commands are fixed.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export type KeepAwake = (reason: string) => () => void;

/** For tests and when real agents are off: does nothing. */
export const noKeepAwake: KeepAwake = () => () => {};

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by the PowerShell thread until it is killed.
const WINDOWS_SCRIPT =
  "$s = Add-Type -Name P -Namespace AgentHub -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'; " +
  '[void]$s::SetThreadExecutionState([uint32]2147483649); while ($true) { Start-Sleep -Seconds 3600 }';

export const systemKeepAwake: KeepAwake = () => {
  let child: ChildProcess | null = null;
  try {
    if (process.platform === 'win32') {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    } else {
      child = spawn('systemd-inhibit', ['--what=idle:sleep', '--who=agent-hub', '--why=AFK session', '--mode=block', 'sleep', 'infinity'], { stdio: 'ignore' });
    }
    // A missing program only means the computer may sleep; the session goes on.
    child.on('error', () => {});
    child.unref();
  } catch {
    child = null;
  }
  const stop = () => {
    process.removeListener('exit', stop);
    try {
      child?.kill();
    } catch {
      // already gone
    }
  };
  // The helper must not outlive the hub (on Windows a child keeps running after its parent).
  process.once('exit', stop);
  return stop;
};
