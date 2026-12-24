import { execFile } from 'node:child_process';
import { cleanGitHubUrl } from '../grokbot/repo.js';

/**
 * The Git remote a team shares through: `origin` if it exists, else the first one. Only GitHub
 * remotes count unless `allowAny` (tests). Runs `git remote -v` without a shell; never fetches.
 */
export function teamRemote(repoPath: string, allowAny = false): Promise<{ name: string; url: string } | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', repoPath, 'remote', '-v'], { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
      if (err) return resolve(null);
      const found: { name: string; url: string }[] = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
        if (!m) continue;
        const url = cleanGitHubUrl(m[2]!) ?? (allowAny ? m[2]!.replace(/\/\/[^@/]*@/, '//') : null);
        if (url && !found.some((f) => f.name === m[1])) found.push({ name: m[1]!, url });
      }
      resolve(found.find((f) => f.name === 'origin') ?? found[0] ?? null);
    });
  });
}
