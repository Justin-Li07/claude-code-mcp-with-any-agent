import { realpathSync } from 'node:fs';
import path from 'node:path';
import { abortError } from './adapters/types.js';

/** Normalised real path for comparing folders: resolved, real, and lowercased on Windows. */
export function folderKey(p: string): string {
  let real: string;
  try {
    real = realpathSync.native(p);
  } catch {
    real = path.resolve(p);
  }
  real = real.replace(/[\\/]+$/, '') + path.sep;
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function overlaps(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

interface Waiter {
  folders: string[];
  names: string[];
  resolve: (release: () => void) => void;
}

/**
 * Locks for turns that must not run together: edit turns in the same or nested folders,
 * and any two turns of one Grok Bot. Waiters are served first in, first out when possible.
 */
export class TurnLocks {
  private heldFolders: string[] = [];
  private heldNames = new Set<string>();
  private waiters: Waiter[] = [];

  private free(folders: string[], names: string[]): boolean {
    return (
      names.every((n) => !this.heldNames.has(n)) &&
      folders.every((f) => this.heldFolders.every((h) => !overlaps(f, h)))
    );
  }

  private take(folders: string[], names: string[]): () => void {
    this.heldFolders.push(...folders);
    names.forEach((n) => this.heldNames.add(n));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const f of folders) this.heldFolders.splice(this.heldFolders.indexOf(f), 1);
      names.forEach((n) => this.heldNames.delete(n));
      this.drain();
    };
  }

  private drain(): void {
    for (let i = 0; i < this.waiters.length; ) {
      const w = this.waiters[i]!;
      // Do not let a later waiter jump ahead of an earlier one it conflicts with.
      const blockedByEarlier = this.waiters
        .slice(0, i)
        .some((e) => e.names.some((n) => w.names.includes(n)) || e.folders.some((f) => w.folders.some((g) => overlaps(f, g))));
      if (!blockedByEarlier && this.free(w.folders, w.names)) {
        this.waiters.splice(i, 1);
        w.resolve(this.take(w.folders, w.names));
      } else i++;
    }
  }

  /** Waits for the locks. Rejects with an AbortError if the signal fires first. */
  acquire(folders: string[], names: string[], signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortError());
    if (folders.length === 0 && names.length === 0) return Promise.resolve(() => {});
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        folders,
        names,
        resolve: (release) => {
          signal.removeEventListener('abort', onAbort);
          resolve(release);
        },
      };
      const onAbort = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(abortError());
        this.drain();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
      this.drain();
    });
  }
}
