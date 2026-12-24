import { execFile } from 'node:child_process';
import path from 'node:path';
import { cleanGitHubUrl } from '../grokbot/repo.js';
import { nonInteractiveGitEnv } from './worktrees.js';

/**
 * The Git remote a team shares through: `origin` if it exists, else the first one. Read only from
 * the project's own config file (`<commonDir>/config`, without includes or worktree config), so
 * nothing inside a worktree decides it. Only GitHub remotes count unless `allowAny` (tests).
 * Runs `git config --file` without a shell; never fetches.
 */
export function teamRemote(commonDir: string, allowAny = false): Promise<{ name: string; url: string } | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['config', '--file', path.join(commonDir, 'config'), '--get-regexp', '^remote\\..*\\.url$'],
      { cwd: commonDir, windowsHide: true, timeout: 15_000, env: nonInteractiveGitEnv(process.env) },
      (err, stdout) => {
        if (err) return resolve(null);
        const found: { name: string; url: string }[] = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = /^remote\.(.+)\.url (\S+)$/.exec(line.trim());
          if (!m) continue;
          const url = cleanGitHubUrl(m[2]!) ?? (allowAny ? m[2]!.replace(/\/\/[^@/]*@/, '//') : null);
          if (url && !found.some((f) => f.name === m[1])) found.push({ name: m[1]!, url });
        }
        resolve(found.find((f) => f.name === 'origin') ?? found[0] ?? null);
      },
    );
  });
}
