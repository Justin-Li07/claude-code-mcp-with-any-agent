// What the hub remembers about Grok Bot commits (PROTOCOL: "Grok Bot code: review first, merge
// after"): the ones waiting for a review or a merge, with the folder that holds their objects, and
// the ones found in a project folder without a review.
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Store } from '../db.js';
import type { BotCommitFile } from '../types.js';
import type { TeamGitDirs } from './worktrees.js';

/** A commit fetched for a team or session, not merged. */
export interface WaitingCommit {
  roomId: string;
  commit: string;
  branch: string;
  requestedBy: string;
  reviewerId: string | null;
  createdAt: string;
  state: 'waiting' | 'reviewed' | 'conflict';
  git: TeamGitDirs;
  /** Folder of its Git objects, in the hub's data folder. */
  store: string;
  /** The difference to review: from the worktree's commit to what the merge leaves. */
  from: string;
  to: string;
  /** The first 200, as shown (invisible characters written out). */
  files: BotCommitFile[];
  totalFiles: number;
  conflicts: string[];
  problem: string | null;
}

/** A commit that is, or may be, in a project folder although nobody reviewed it. */
export interface UnreviewedCommit {
  commit: string;
  /** The common Git folder of the project it was found in. Any other clone is checked too. */
  commonDir: string;
  branch: string;
  mergedBy: string;
  roomId: string;
  at: string;
  /** The commits its changes lie between, to list its files. */
  before?: string;
  after?: string;
  /** Written by hub versions that merged before the review: worktrees where a merge was started and not finished. */
  merging?: string[];
  merged?: boolean;
}

const WAITING_KEY = 'grokbot_waiting_commits';
/** The key of v1.31 to v1.33, so commits merged unreviewed by those versions stay known. */
const UNREVIEWED_KEY = 'unreviewed_grokbot_commits';
const TRUSTED_KEY = 'grokbot_trusted_commits';
const MAX_TRUSTED = 200;

interface Trusted {
  /** Reviewed by a local agent or accepted by the owner. */
  reviewed: string[];
  /** Made by the hub itself: share_branch commits and merges. */
  made: string[];
}

export class BotCommits {
  private readonly dir: string;

  constructor(
    private readonly db: Store,
    dataDir: string,
  ) {
    this.dir = path.join(dataDir, 'quarantine');
  }

  private read<T>(key: string, none: T): T {
    try {
      const v = JSON.parse(this.db.getMeta(key) ?? 'null') as T | null;
      return v && Array.isArray(v) === Array.isArray(none) ? v : none;
    } catch {
      return none;
    }
  }

  waiting(roomId?: string): WaitingCommit[] {
    const all = this.read<WaitingCommit[]>(WAITING_KEY, []);
    return roomId === undefined ? all : all.filter((r) => r.roomId === roomId);
  }

  find(roomId: string, commit: string): WaitingCommit | undefined {
    return this.waiting(roomId).find((r) => r.commit === commit);
  }

  /** Adds a record, or replaces the one of the same room and commit. */
  save(rec: WaitingCommit): void {
    const all = this.waiting();
    const i = all.findIndex((r) => r.roomId === rec.roomId && r.commit === rec.commit);
    if (i < 0) all.push(rec);
    else all[i] = rec;
    this.db.setMeta(WAITING_KEY, JSON.stringify(all));
  }

  /** Forgets records and deletes the code they hold. Returns them. */
  remove(pred: (r: WaitingCommit) => boolean): WaitingCommit[] {
    const all = this.waiting();
    const gone = all.filter(pred);
    if (!gone.length) return gone;
    this.db.setMeta(WAITING_KEY, JSON.stringify(all.filter((r) => !gone.includes(r))));
    for (const r of gone) this.deleteStore(r.store);
    return gone;
  }

  newStore(): string {
    return path.join(this.dir, randomBytes(12).toString('hex'));
  }

  /** Deletes a store. Only a folder directly inside the quarantine folder. */
  deleteStore(store: string): void {
    if (path.dirname(path.resolve(store)) !== path.resolve(this.dir)) return;
    try {
      rmSync(store, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A virus scanner may hold a file. It is data, not in any repository, and goes at the next start.
    }
  }

  /** At startup: drops records of rooms that are gone, and stores no record names. */
  cleanUp(): void {
    this.remove((r) => !this.db.getRoom(r.roomId));
    if (!existsSync(this.dir)) return;
    const used = new Set(this.waiting().map((r) => path.resolve(r.store)));
    for (const name of readdirSync(this.dir)) {
      const p = path.resolve(this.dir, name);
      if (!used.has(p)) this.deleteStore(p);
    }
  }

  unreviewed(): UnreviewedCommit[] {
    return this.read<UnreviewedCommit[]>(UNREVIEWED_KEY, []);
  }

  addUnreviewed(u: UnreviewedCommit): void {
    this.db.setMeta(UNREVIEWED_KEY, JSON.stringify([...this.unreviewed().filter((x) => x.commit !== u.commit), u]));
  }

  private trusted(): Trusted {
    const t = this.read<Partial<Trusted>>(TRUSTED_KEY, {});
    return { reviewed: t.reviewed ?? [], made: t.made ?? [] };
  }

  reviewedCommits(): string[] {
    return this.trusted().reviewed;
  }

  isMade(commit: string): boolean {
    return this.trusted().made.includes(commit);
  }

  /** Remembers a commit as reviewed or accepted (and so no longer unreviewed), or as the hub's own. */
  trust(kind: keyof Trusted, commit: string): void {
    const t = this.trusted();
    t[kind] = [...t[kind].filter((c) => c !== commit), commit].slice(-MAX_TRUSTED);
    this.db.setMeta(TRUSTED_KEY, JSON.stringify(t));
    if (kind === 'reviewed') this.db.setMeta(UNREVIEWED_KEY, JSON.stringify(this.unreviewed().filter((x) => x.commit !== commit)));
  }
}
