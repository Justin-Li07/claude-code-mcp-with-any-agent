/**
 * AFK mode (phase 3, see "AFK mode" in docs/PROTOCOL.md): the session record, its validation and
 * the report. The hub (src/hub.ts) runs the sessions.
 */
import { createHash } from 'node:crypto';
import { describeChar } from './names.js';
import type { TeamGitDirs } from './teams/worktrees.js';
import type { AfkHubReport, AfkReportEntry, AfkReportKind, AfkSession } from './types.js';
import { HubError } from './types.js';

export const MAX_GOAL = 5_000;
export const MAX_COMMANDS = 20;
export const MAX_COMMAND = 200;
export const MAX_REPORT = 20_000;
export const MAX_AFK_NOTE = 2_000;
export const MAX_AFK_NOTES = 200;
export const MAX_REVIEW = 2_000;
export const MAX_LESSON = 2_000;
export const MAX_LESSON_CHARS = 10_000;
/** Pending approvals one agent may have across a session's room and teams. */
export const MAX_AFK_PENDING = 10;
export const STUCK_FAILED = 5;
export const STUCK_UNCHANGED = 12;
/** When an agent's reset time is unknown, it is tried again after this long. */
export const UNKNOWN_RESET_MS = 60 * 60_000;

export type AfkNoteKind = 'question' | 'decision' | 'blocked';

/** What the hub keeps about a session besides the public fields. Never sent to clients. */
export interface AfkInternal extends AfkSession {
  git: TeamGitDirs;
  /** Folder the room's turns run in: the worktree root, or the same subfolder as projectPath. */
  worktreePath: string;
  baseCommit: string;
  remoteName: string | null;
  standingApprovalId: string | null;
  /** Teams the room started during the session. */
  teamIds: string[];
  failedInRow: number;
  unchangedInRow: number;
  fingerprint: string | null;
  log: { kind: AfkNoteKind; agentId: string; roomId: string; text: string; at: string }[];
  /**
   * Grok Bot commits that were not merged when their room's work ended. branch is the bot's. Without
   * a state: merged unreviewed by a hub version before the review came first.
   */
  pendingReviews: { roomId: string; mergedBy: string; branch: string; commit: string; at: string; state?: 'waiting' | 'reviewed' | 'conflict' }[];
  reviews: { roomId: string; agentId: string; branch: string; commit: string; summary: string; at: string }[];
  /** Requests over the pending-approval limit. */
  held: { agentId: string; roomId: string; title: string; at: string }[];
  lessonIds: string[];
  /** Turns cancelled or dropped by the owner's stop. Missing in sessions stored before it existed. */
  cancelled?: { roomId: string; agentId: string; running: boolean }[];
  /** Pushes under the standing approval that were already sending when the session ended. */
  pushesAtEnd?: string[];
  /** Pushes and fetches that failed because Git was not signed in to the remote, or timed out. */
  gitProblems?: { roomId: string; code: 'not_signed_in' | 'timeout'; what: 'push' | 'fetch'; at: string }[];
}

/** The public shape, without internal fields. */
export function publicAfk(s: AfkInternal): AfkSession {
  return {
    id: s.id,
    roomId: s.roomId,
    goal: s.goal,
    leadId: s.leadId,
    branch: s.branch,
    turnsUsed: s.turnsUsed,
    turnsByAgent: s.turnsByAgent.map((t) => ({ ...t })),
    allowedCommands: [...s.allowedCommands],
    publish: s.publish,
    restingAgents: s.restingAgents.map((r) => ({ ...r })),
    status: s.status,
    endReason: s.endReason,
    leadReport: s.leadReport,
    hubReport: s.hubReport,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
  };
}

function bad(message: string): HubError {
  return new HubError(400, 'invalid_request', message);
}

export function goalField(v: unknown): string {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > MAX_GOAL) throw bad(`goal must be 1 to ${MAX_GOAL.toLocaleString('en-US')} characters`);
  return v.trim();
}

/**
 * Allowed commands: exact command lines. Parentheses would break Claude Code's `Bash(...)` rule
 * syntax, a leading `-` reads as an option, and line breaks would let one entry hold several.
 */
export function commandsField(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_COMMANDS) throw bad(`allowedCommands must be a list of at most ${MAX_COMMANDS} commands`);
  const out: string[] = [];
  for (const c of v) {
    if (typeof c !== 'string') throw bad('each allowed command must be text');
    const cmd = c.trim().replace(/\s+/g, ' ');
    if (!cmd || cmd.length > MAX_COMMAND) throw bad(`each allowed command must be 1 to ${MAX_COMMAND} characters`);
    // Checked before trimming, which would drop some of them silently.
    const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\S ]/u.exec(c.replace(/[\r\n\t]/g, ''));
    if (hidden)
      throw bad(`an allowed command contains ${describeChar(hidden[0])}, a character you cannot see or tell from a space, so the command would not be what it looks like. Type the command again without it`);
    if (/[\u0000-\u001f\u007f()]/.test(c) || cmd.startsWith('-'))
      throw bad('an allowed command cannot contain line breaks, control characters or parentheses, or start with -');
    // Exact commands only: Claude Code reads `*` as a wildcard and `cmd:*` as a prefix rule.
    if (cmd.includes('*'))
      throw bad(`"${cmd}" contains *, which Claude Code would read as a wildcard or prefix rule. Allowed commands must be exact, such as "npm test"; list each command you allow on its own`);
    if (!out.includes(cmd)) out.push(cmd);
  }
  return out;
}

export function publishField(v: unknown): AfkSession['publish'] {
  if (v === undefined || v === null) return 'hold';
  if (v !== 'hold' && v !== 'team-branches') throw bad("publish must be 'hold' or 'team-branches'");
  return v;
}

export function textField(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max)
    throw new HubError(400, field === 'text' ? 'invalid_text' : 'invalid_request', `${field} must be 1 to ${max.toLocaleString('en-US')} characters`);
  return v.trim();
}

export function fingerprintOf(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface ReportContext {
  /** An agent's current name, or its id if it was deleted. */
  name: (agentId: string) => string;
  teams: { id: string; name: string; status: string; branch: string | null; starterId: string | null; starterName: string }[];
  pending: { id: string; roomId: string; agentId: string; title: string }[];
  lessons: { id: string; text: string; createdAt: string }[];
  /** Null when the worktree could not be read. */
  work: { commitCount: number; commits: { hash: string; author: string; subject: string }[]; files: string[] } | null;
  workProblem: string | null;
}

export const REPORT_KINDS: AfkReportKind[] = ['ending', 'work', 'teams', 'approvals', 'questions', 'decisions', 'blocked', 'reviews', 'lessons', 'turns'];

/** Files listed in the report; the rest are counted. */
export const MAX_REPORT_FILES = 200;

const HOW: Record<AfkSession['status'], string> = {
  running: 'The session is still running.',
  finished: 'The lead finished the session.',
  stopped: 'The session was stopped.',
  limit: 'The session ended because every agent taking part reached its usage limit.',
  stuck: 'The session ended because it was stuck.',
};

const SECTION_TITLES: Record<AfkReportKind, string> = {
  ending: 'How it ended',
  work: 'Work',
  teams: 'Teams',
  approvals: 'Waiting for the owner',
  questions: 'Questions for the owner',
  decisions: 'Decisions',
  blocked: 'Blocked commands',
  reviews: 'Reviews of Grok Bot code',
  lessons: 'Lessons added',
  turns: 'Turns used',
};

function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The hub's part of the report. Every entry's text is written here from facts the hub made or
 * checked (ids it made, counts, times, the owner's own settings); everything an agent supplied
 * (notes, reviews, lessons, request titles, agent names, branch names from team names, commit
 * messages, commit authors and file paths) goes only in a quote.
 */
export function buildHubReport(s: AfkInternal, ctx: ReportContext): AfkHubReport {
  const sections = new Map<AfkReportKind, AfkReportEntry[]>(REPORT_KINDS.map((k) => [k, []]));
  const add = (kind: AfkReportKind, text: string, quote: AfkReportEntry['quote'] = null) => sections.get(kind)!.push({ text, quote });
  const agent = (id: string, text: string): AfkReportEntry['quote'] => ({ agentId: id, agentName: ctx.name(id), text });

  add('ending', HOW[s.status] + (s.endReason ? ` ${s.endReason}` : ''));
  add('ending', `Session ${s.id} worked on branch ${s.branch}, in the worktree ${s.git.root}. Both are kept.`);
  add('ending', s.publish === 'hold' ? 'Publishing: everything was held for the owner.' : "Publishing: pushing this session's team branches was approved in advance.");
  add('ending', s.allowedCommands.length ? `Allowed commands: ${s.allowedCommands.join(', ')}.` : 'Allowed commands: none.');
  add('ending', `Started ${s.startedAt}, ended ${s.endedAt ?? 'not yet'}.`);
  for (const id of s.pushesAtEnd ?? [])
    add('ending', `Request ${id} was already pushing when the session ended. It was allowed to finish; its result is in the Approvals list. No other push started after the end.`);
  for (const c of s.cancelled ?? [])
    add('ending', c.running ? `A running turn in room ${c.roomId} was cancelled by the owner's stop. The agent:` : `A queued turn in room ${c.roomId} was dropped by the owner's stop. The agent:`, agent(c.agentId, ''));

  for (const g of s.gitProblems ?? [])
    add(
      'work',
      g.code === 'not_signed_in'
        ? `A ${g.what} in room ${g.roomId} at ${g.at} failed because Git is not signed in to the remote's host. Sign in once in a terminal (for GitHub: gh auth login, then gh auth setup-git); the session carried on.`
        : `A ${g.what} in room ${g.roomId} at ${g.at} took too long and was stopped; the session carried on.`,
    );
  if (!ctx.work) add('work', `The hub could not read the worktree${ctx.workProblem ? `: ${ctx.workProblem}` : '.'}`);
  else {
    const w = ctx.work;
    add('work', `${plural(w.commitCount, 'commit')} on the session's branch since it started.`);
    for (const c of w.commits) add('work', `Commit ${c.hash.slice(0, 12)}; its author and message:`, { agentId: null, agentName: c.author, text: c.subject });
    if (w.commitCount > w.commits.length) add('work', `${w.commitCount - w.commits.length} older commits are not listed.`);
    add('work', `${plural(w.files.length, 'file')} changed in the worktree since the session started, committed or not.`);
    for (const f of w.files.slice(0, MAX_REPORT_FILES)) add('work', 'Changed file:', { agentId: null, agentName: '', text: f });
    if (w.files.length > MAX_REPORT_FILES) add('work', `${w.files.length - MAX_REPORT_FILES} more files are not listed.`);
  }

  if (!ctx.teams.length) add('teams', 'The room started no teams during the session.');
  for (const t of ctx.teams) {
    add('teams', `Team ${t.id}: ${t.status}. Its name:`, { agentId: t.starterId, agentName: t.starterName, text: t.name });
    if (t.branch) add('teams', `Team ${t.id} worked on its own branch:`, { agentId: t.starterId, agentName: t.starterName, text: t.branch });
  }

  if (!ctx.pending.length && !s.held.length) add('approvals', 'Nothing is waiting for the owner.');
  for (const a of ctx.pending) add('approvals', `Approval ${a.id}, in room ${a.roomId}, is waiting for the owner. Its title:`, agent(a.agentId, a.title));
  for (const h of s.held)
    add('approvals', `Not requested, because it was over the limit of ${MAX_AFK_PENDING} pending approvals, in room ${h.roomId} at ${h.at}. Its title:`, agent(h.agentId, h.title));

  const notes = (kind: AfkReportKind, noteKind: AfkNoteKind, label: string) => {
    const items = s.log.filter((l) => l.kind === noteKind);
    if (!items.length) add(kind, 'None.');
    for (const l of items) add(kind, `${label}, recorded in room ${l.roomId} at ${l.at}:`, agent(l.agentId, l.text));
  };
  notes('questions', 'question', 'A question for the owner');
  notes('decisions', 'decision', 'A decision');
  notes('blocked', 'blocked', 'A blocked command');

  if (!s.reviews.length && !s.pendingReviews.length) add('reviews', 'No Grok Bot code was reviewed or left waiting during the session.');
  for (const r of s.reviews) add('reviews', `Reviewed: Grok Bot commit ${r.commit.slice(0, 12)} in room ${r.roomId}, at ${r.at}. The review:`, agent(r.agentId, r.summary));
  for (const p of s.pendingReviews)
    add(
      'reviews',
      p.state
        ? `Not merged: Grok Bot commit ${p.commit.slice(0, 12)} in room ${p.roomId} (${{ waiting: 'nobody recorded a review', reviewed: 'reviewed, but the merge did not succeed', conflict: 'it conflicts with the branch' }[p.state]}). The bot's branch:`
        : `Not reviewed: the merge of commit ${p.commit.slice(0, 12)} in room ${p.roomId}. No local agent takes a turn where that commit is. The merged branch:`,
      agent(p.mergedBy, p.branch),
    );

  if (!ctx.lessons.length) add('lessons', 'None.');
  for (const l of ctx.lessons) add('lessons', `Lesson ${l.id}, added at ${l.createdAt}:`, agent(s.leadId, l.text));

  add('turns', `${plural(s.turnsUsed, 'agent turn')} in total.`);
  for (const t of s.turnsByAgent) add('turns', `${plural(t.turns, 'turn')} by:`, agent(t.agentId, ''));

  return { sections: REPORT_KINDS.map((kind) => ({ kind, entries: sections.get(kind)! })) };
}

/**
 * The system message for the end of a session: only the hub's own text, under the hub's own
 * section titles, and a count of the quoted items that the AFK panel shows as the agents'.
 */
export function reportSystemMessage(s: AfkInternal, report: AfkHubReport): string {
  const lines: string[] = [`AFK session ${s.id} ended.`];
  let quotes = 0;
  for (const sec of report.sections) {
    lines.push('', SECTION_TITLES[sec.kind] + ':');
    for (const e of sec.entries) {
      if (e.quote) quotes++;
      lines.push(`- ${e.text}${e.quote ? ' (quoted in the AFK panel)' : ''}`);
    }
  }
  lines.push(
    '',
    quotes
      ? `${plural(quotes, 'item')} written by agents (names, notes, reviews, lessons, request titles, branch names, commit messages and file paths) ${quotes === 1 ? 'is' : 'are'} in the AFK panel, shown as theirs.`
      : 'Nothing written by agents is quoted in this report.',
  );
  return lines.join('\n');
}

/** Reads a usage-limit failure from a CLI's error text. until is null when no reset time is given. */
export function usageLimitOf(message: string, now = Date.now()): { until: string | null } | null {
  if (!/usage limit|limit reached|rate limit|quota (?:exceeded|exhausted)|resource_exhausted|out of (?:credits|usage)|hit your (?:usage )?limit/i.test(message)) return null;
  const epoch = /\|(\d{10})\b/.exec(message);
  if (epoch) return { until: new Date(Number(epoch[1]) * 1000).toISOString() };
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(message);
  if (iso && !Number.isNaN(Date.parse(iso[1]!))) return { until: new Date(Date.parse(iso[1]!)).toISOString() };
  const rel = /try again in (\d+(?:\.\d+)?)\s*(second|minute|hour|day)s?/i.exec(message);
  if (rel) {
    const unit = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }[rel[2]!.toLowerCase() as 'second'];
    return { until: new Date(now + Number(rel[1]) * unit).toISOString() };
  }
  return { until: null };
}
