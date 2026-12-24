// AFK mode (phase 3): pure helpers shared by the room view, the sidebar and the report.
// See "AFK mode (phase 3)" in docs/PROTOCOL.md.

import { ApiError } from '../api/client';
import {
  AFK_LEAD_PROVIDERS,
  type AfkSession,
  type AfkStatus,
  type Agent,
  type Approval,
  type Room,
} from '../api/types';

/** Newest first, by startedAt; one entry per id. */
export function upsertSession(list: AfkSession[], s: AfkSession): AfkSession[] {
  const rest = list.filter((x) => x.id !== s.id);
  const next = [s, ...rest];
  next.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  return next;
}

export function runningSession(list: AfkSession[]): AfkSession | null {
  return list.find((s) => s.status === 'running') ?? null;
}

// ---------------------------------------------------------------- the /afk command

/**
 * What the composer should do with its text. `/afk <goal>` opens the start dialog; anything else
 * that starts with "/afk" (such as "/afkx") is held back too, so it is never posted by accident.
 */
export type AfkCommand = { kind: 'none' } | { kind: 'afk'; goal: string } | { kind: 'unknown' };

export function parseAfkCommand(text: string): AfkCommand {
  const t = text.replace(/^\s+/, '');
  if (!/^\/afk/i.test(t)) return { kind: 'none' };
  const m = /^\/afk(?![\p{L}\p{N}_-])[\s:]*([\s\S]*)$/iu.exec(t);
  if (!m) return { kind: 'unknown' };
  return { kind: 'afk', goal: m[1].trim() };
}

// ---------------------------------------------------------------- can this room start a session?

export interface StartBlock {
  code: string;
  /** Plain words for the owner. */
  text: string;
}

export function canLead(a: Agent): boolean {
  return AFK_LEAD_PROVIDERS.includes(a.provider) && a.teamRoomId === null;
}

/**
 * Reasons this room cannot start a session that the app can see before asking the hub. The hub
 * checks again (for example whether the folder is a Git repository with a commit).
 */
export function startBlocks(room: Room, agents: Agent[], opts: { running: AfkSession | null; busy: boolean }): StartBlock[] {
  const out: StartBlock[] = [];
  if (room.team) out.push({ code: 'team_room', text: AFK_ERROR_TEXT.team_room });
  if (opts.running) out.push({ code: 'afk_running', text: AFK_ERROR_TEXT.afk_running });
  if (!room.projectPath) out.push({ code: 'not_a_repository', text: 'This room has no project folder. Away mode works in a Git project, so give the room a project folder first.' });
  if (room.access !== 'edit') out.push({ code: 'needs_edit_access', text: AFK_ERROR_TEXT.needs_edit_access });
  if (opts.busy && !opts.running) out.push({ code: 'room_busy', text: AFK_ERROR_TEXT.room_busy });
  if (!agents.some(canLead)) out.push({ code: 'invalid_lead', text: 'No agent in this room can lead a session. A lead must be a Claude or GPT agent; add one in Settings.' });
  return out;
}

// ---------------------------------------------------------------- errors

/** Plain words for every error the AFK routes document. */
export const AFK_ERROR_TEXT: Record<string, string> = {
  invalid_request: 'The hub did not accept these settings. Check the goal and the allowed commands.',
  invalid_lead: 'That agent cannot lead a session. Pick a Claude or GPT agent that is in this room.',
  needs_edit_access: 'Agents can only read files in this room. Away mode needs edit access: change it in Settings first.',
  not_a_repository: 'The project folder is not a Git repository with at least one commit, so the hub cannot make a separate worktree for the session.',
  sharing_off: 'Pushing team branches needs "Share to GitHub" on in this room’s Settings. Choose "Hold everything" instead, or turn sharing on first.',
  room_busy: 'Agents are working in this room right now. Wait until they finish, or stop them, then start the session.',
  afk_running: 'Away mode is already running in this room. Stop it first if you want different settings.',
  team_room: 'This is a team’s room. Away mode runs only in ordinary rooms; start it from the room that started the team.',
  unsafe_git_config: 'The project’s Git settings could run programs the hub does not trust, so it will not make a worktree. Check the repository’s Git config.',
  worktree_redirected: 'The worktree folder points somewhere else on disk, so the hub refused to use it.',
  afk_ended: 'This session has already ended.',
  not_found: 'The hub does not know this session or room. It may have been deleted.',
  not_signed_in: 'This browser is signed out. Open a new sign-in link from the hub.',
  network: 'Cannot reach the hub. Is the server running?',
};

export function afkErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'invalid_request' && err.message) return `${AFK_ERROR_TEXT.invalid_request} The hub said: ${err.message}`;
    return AFK_ERROR_TEXT[err.code] ?? err.message;
  }
  return 'Something went wrong. Try again.';
}

// ---------------------------------------------------------------- words

export const AFK_STATUS_LABEL: Record<AfkStatus, string> = {
  running: 'Running',
  finished: 'Finished',
  stopped: 'Stopped',
  limit: 'Out of usage',
  stuck: 'Stuck',
};

/** What each ending means, in plain words; shown beside the hub's own endReason. */
export const AFK_STATUS_MEANING: Record<AfkStatus, string> = {
  running: 'The agents are working on the goal.',
  finished: 'The lead said the goal is done and wrote a report.',
  stopped: 'It was stopped: by you, by stopping or deleting the room, or because the hub restarted. A session never resumes by itself.',
  limit: 'Every agent that could lead reached its subscription usage limit.',
  stuck: 'Turns kept failing, or many turns in a row changed nothing.',
};

export function statusLabel(s: string): string {
  return (AFK_STATUS_LABEL as Record<string, string>)[s] ?? 'Unknown status';
}

export function statusMeaning(s: string): string {
  return (AFK_STATUS_MEANING as Record<string, string>)[s] ?? 'The hub reported a status this app does not know.';
}

/** "2 h 05 min", "12 min", "under a minute". Elapsed only: the app never shows time left. */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return 'under a minute';
  const totalMin = Math.floor(ms / 60_000);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`;
  return `${m} min`;
}

export function elapsedOf(s: AfkSession, now: number): number {
  const start = Date.parse(s.startedAt);
  const end = s.endedAt ? Date.parse(s.endedAt) : now;
  return Number.isNaN(start) || Number.isNaN(end) ? NaN : Math.max(0, end - start);
}

export function formatWhen(iso: string | null): string {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ---------------------------------------------------------------- report sections

/** Our own headings. The hub's kinds never become headings by themselves. */
export const REPORT_HEADINGS: Record<string, string> = {
  ending: 'How it ended',
  work: 'Work in the worktree',
  teams: 'Teams',
  approvals: 'Waiting for you',
  questions: 'Questions for you',
  decisions: 'Decisions the agents made',
  blocked: 'Blocked commands',
  reviews: 'Reviews of Grok Bot code',
  lessons: 'Lessons added',
  turns: 'Turns used',
};

export function reportHeading(kind: string): string {
  return Object.prototype.hasOwnProperty.call(REPORT_HEADINGS, kind) ? REPORT_HEADINGS[kind] : 'Other details from the hub';
}

// ---------------------------------------------------------------- standing approval (team-branches)

/**
 * Whether an approval looks like the hub's standing approval: no push, approved the moment it was
 * made, with the hub's title. An agent can choose the same title for request_approval, but such a
 * request starts pending, so it is never approved at the moment it is made.
 */
export function isStandingApproval(a: Approval): boolean {
  if (a.push !== null || a.status !== 'approved' || !a.decidedAt || !/^AFK session: push /.test(a.title)) return false;
  const made = Date.parse(a.createdAt);
  const decided = Date.parse(a.decidedAt);
  return !Number.isNaN(made) && !Number.isNaN(decided) && Math.abs(decided - made) < 2000;
}

/** A push approved at once under a standing approval: its note (written by the hub) names it. */
export function isCoveredPush(a: Approval): boolean {
  return a.push !== null && a.status === 'approved' && /standing approval/i.test(a.note ?? '') && !!a.decidedAt && Math.abs(Date.parse(a.decidedAt) - Date.parse(a.createdAt)) < 2000;
}

/** The standing approval the hub records when a team-branches session starts. */
export function standingApproval(s: AfkSession, approvals: Approval[]): Approval | null {
  if (s.publish !== 'team-branches') return null;
  const start = Date.parse(s.startedAt);
  const found = approvals
    .filter((a) => a.roomId === s.roomId && isStandingApproval(a))
    .filter((a) => Number.isNaN(start) || Date.parse(a.createdAt) >= start - 60_000)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  return found[0] ?? null;
}

/** Pushes the standing approval covered: approved at once, with a note naming it. */
export function coveredPushes(standing: Approval | null, approvals: Approval[]): Approval[] {
  if (!standing) return [];
  return approvals
    .filter((a) => a.id !== standing.id && isCoveredPush(a) && (a.note ?? '').includes(standing.id))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

/** Rooms that belong to a session: its room and the teams that room started. */
export function sessionRoomIds(s: AfkSession, rooms: Room[]): string[] {
  return [s.roomId, ...rooms.filter((r) => r.team?.parentRoomId === s.roomId).map((r) => r.id)];
}

// ---------------------------------------------------------------- start dialog defaults

export interface AfkDraft {
  goal: string;
  leadId: string;
  commands: string[];
  publish: AfkSession['publish'];
  /** The newest session used team-branches; the dialog says so instead of carrying it over silently. */
  lastUsedTeamBranches: boolean;
}

/** Filled in from the room's newest session. Publishing always starts at hold. */
export function draftFrom(goal: string, sessions: AfkSession[], agents: Agent[]): AfkDraft {
  const last = sessions[0] ?? null;
  const leads = agents.filter(canLead);
  const leadId = last && leads.some((a) => a.id === last.leadId) ? last.leadId : leads[0]?.id ?? '';
  return {
    goal,
    leadId,
    commands: last ? last.allowedCommands.slice() : [],
    publish: 'hold',
    lastUsedTeamBranches: last?.publish === 'team-branches',
  };
}

/** Check commands as the hub does. Returns the cleaned list, or a message. */
export function checkCommands(lines: string[]): { ok: true; commands: string[] } | { ok: false; error: string } {
  const out: string[] = [];
  for (const raw of lines) {
    const c = raw.trim().replace(/\s+/g, ' ');
    if (!c) continue;
    if (c.length > 200) return { ok: false, error: `Each command can have at most 200 characters.` };
    if (/[()]/.test(c)) return { ok: false, error: `A command cannot contain ( or ): “${c.slice(0, 60)}”.` };
    if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'A command cannot contain control characters.' };
    if (c.startsWith('-')) return { ok: false, error: `A command cannot start with -: “${c.slice(0, 60)}”.` };
    if (!out.includes(c)) out.push(c);
  }
  if (out.length > 20) return { ok: false, error: 'At most 20 allowed commands.' };
  return { ok: true, commands: out };
}
