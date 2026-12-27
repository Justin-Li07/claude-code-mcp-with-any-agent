// Plain warnings about a command, from its text alone. They say "may": no warning does not mean safe.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CommandWarning } from './types.js';

/** Programs that run a file, a project's own scripts, or a build the project describes. */
const RUNNERS = new Set(
  `node nodejs deno bun bunx tsx ts-node nodemon python python2 python3 py pythonw uv poetry pipenv ruby perl php lua rscript julia java groovy scala swift
   bash sh zsh dash ksh fish wsl powershell pwsh cmd cscript wscript mshta rundll32 osascript source eval exec iex invoke-expression invoke-command start start-process
   npm npx pnpm yarn corepack make gmake nmake just task rake gradle gradlew mvn mvnw ant sbt bazel cargo go dotnet msbuild cmake ctest ninja meson
   pytest tox nox unittest jest vitest mocha ava playwright cypress karma eslint prettier webpack vite rollup parcel tsc turbo nx lerna gulp grunt husky lint-staged pre-commit
   docker docker-compose podman vagrant terraform ansible ansible-playbook act phpunit rspec bundle composer mix flutter dart ng next nuxt astro storybook electron`.split(/\s+/),
);
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|pyw|rb|pl|php|sh|bash|zsh|ps1|psm1|bat|cmd|exe|com|vbs|wsf|msi|jar|lua|r|command)$/i;
const DELETERS = new Set('rm rmdir rd del erase unlink shred truncate remove-item ri clear-content format mkfs dd'.split(' '));
const NETWORK = new Set(
  'curl wget ssh scp sftp ftp rsync telnet nc ncat netcat ping nslookup dig gh glab hub invoke-webrequest iwr invoke-restmethod irm start-bitstransfer bitsadmin certutil yt-dlp aria2c aws az gcloud gsutil rclone'.split(' '),
);
const PUBLISHERS = new Set('vercel netlify wrangler twine surge heroku flyctl fly eas'.split(' '));
const INSTALLERS = new Set('npx bunx uvx winget choco scoop brew apt apt-get dnf yum pacman apk snap msiexec install-module install-package'.split(' '));

interface Word {
  text: string;
  quoted: boolean;
  /** First word of a command, after VAR=value. */
  first: boolean;
}

/** Splits without interpreting: good enough for a warning, never for a decision. */
function words(command: string): Word[] {
  const out: Word[] = [];
  let first = true;
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\r?\n|[;|&(){}`<>]|\$\()|([^\s"'`;|&(){}<>]+)/g;
  for (const m of command.matchAll(re)) {
    if (m[3]) {
      first = m[3] !== '<' && m[3] !== '>'; // what follows > is a file, not a program
      continue;
    }
    const text = m[1] ?? m[2] ?? m[4] ?? '';
    const quoted = m[4] === undefined;
    if (!quoted && /^[A-Za-z_]\w*=/.test(text)) continue;
    out.push({ text, quoted, first });
    // Double quotes still run what is inside $( ) or backticks.
    if (m[1] !== undefined && /\$\(|`/.test(m[1])) out.push(...words(m[1].replace(/"/g, ' ')));
    first = false;
  }
  return out;
}

const program = (w: string) => w.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|com|ps1)$/i, '').toLowerCase();

/** The absolute path a word names, or null when it is not a path. */
function asPath(word: string, cwd: string): string | null {
  const w = word.replace(/^--?[\w-]+=/, '');
  if (/^[a-z][\w+.-]+:\/\//i.test(w) || /^\/dev\/(?:null|stdin|stdout|stderr)$/.test(w)) return null;
  const drive = /^\/([a-zA-Z])(\/.*)?$/.exec(w);
  // In Git Bash /c/x is C:\x. A lone /c is more likely an option of cmd.
  if (process.platform === 'win32' && drive) return drive[2] ? path.resolve(`${drive[1]}:${drive[2]}`) : null;
  if (process.platform === 'win32' && /^\/[\w?-]{1,3}$/.test(w)) return null;
  if (path.isAbsolute(w) || /^\.\.?(?:[\\/]|$)/.test(w) || /[\\/]\.\.(?:[\\/]|$)/.test(w)) return path.resolve(cwd, w);
  return null;
}

function outside(word: string, cwd: string): boolean {
  if (/^~(?:[\\/]|$|\w)/.test(word) || /\$\{?(?:HOME|OLDPWD|TMPDIR|TEMP|TMP|USERPROFILE|APPDATA)\b|\$env:|%\w+%/i.test(word)) return true;
  const p = asPath(word, cwd);
  if (!p) return false;
  const rel = path.relative(cwd, p);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

/** A file of the project started by its name, which Windows also does without `./`. */
function startsFile(word: string, cwd: string): boolean {
  if (/[\\/]/.test(word)) return !/^(?:[A-Za-z]:)?[\\/]/.test(word) || !outside(word, cwd);
  if (!/^[\w.-]+$/.test(word)) return false;
  return ['', '.exe', '.cmd', '.bat', '.com', '.ps1', '.sh'].some((ext) => existsSync(path.join(cwd, word + ext)));
}

export function commandWarnings(command: string, cwd: string): CommandWarning[] {
  const ws = words(command);
  // Quoted text is an argument, except as the program itself: "C:\Program Files\nodejs\node.exe" x.js
  const names = ws.filter((w) => w.first || !w.quoted).map((w) => program(w.text));
  const has = (set: Set<string>) => names.some((n) => set.has(n));
  const plain = ' ' + ws.map((w) => (w.quoted && !w.first ? '""' : program(w.text) || w.text)).join(' ').toLowerCase() + ' ';
  const out: CommandWarning[] = [];

  // `python3.12` and `pip3` too. A question about the version alone runs nothing of the project.
  const runner = names.some((n) => RUNNERS.has(n) || RUNNERS.has(n.replace(/[\d.]+$/, '')));
  const versionOnly = /^\s*[\w.-]+\s+(?:--version|-v|-V|version|--help)\s*$/.test(command);
  if (!versionOnly && (runner || ws.some((w) => (w.first && startsFile(w.text, cwd)) || (w.first && w.text === '.') || (w.first && SCRIPT.test(w.text) && !w.text.includes(':')))))
    out.push('runs_project_file');
  if (/ git (?:\S+ )*?push | (?:npm|pnpm|yarn|bun|cargo|poetry|uv|dotnet nuget|gem|docker|podman|helm)(?: \S+)*? (?:publish|push) | (?:gh|glab) \w+ (?:create|merge|edit|upload|close|comment|review|delete) | (?:\S+ )?deploy /.test(plain) || has(PUBLISHERS))
    out.push('may_publish');
  if (has(DELETERS) || / git (?:\S+ )*?(?:clean|rm|reset|restore|checkout|stash|gc|prune) | git (?:\S+ )*?(?:branch|tag|worktree|push) (?:\S+ )*?(?:-d|--delete|remove|--force|-f) | -delete | --delete | (?:docker|podman) (?:\S+ )*?(?:rm|rmi|prune) /.test(plain))
    out.push('deletes');
  const installs = has(INSTALLERS) || / (?:npm|pnpm|yarn|bun) (?:\S+ )*?(?:i|install|add|ci|create|init|dlx|exec|update|up|upgrade) | (?:pip[\d.]*|pipx|gem|cargo|go|composer|bundle|dotnet|poetry|uv|conda|mamba|code) (?:\S+ )*?(?:install|add|get|require|update|sync|tool) | yarn $/.test(plain);
  if (installs) out.push('installs');
  if (installs || out.includes('may_publish') || has(NETWORK) || / git (?:\S+ )*?(?:clone|fetch|pull|push|ls-remote|submodule) | (?:docker|podman) (?:\S+ )*?(?:pull|push|run|build) /.test(plain) || /\b(?:https?|ftp|ssh|wss?):\/\//i.test(command))
    out.push('uses_network');
  if (ws.some((w) => outside(w.text, cwd))) out.push('outside_folder');
  return out;
}
