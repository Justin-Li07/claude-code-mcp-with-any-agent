import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Detection, Driver, TurnResult } from './adapters/types.js';
import { AdapterError, abortError, isAbort } from './adapters/types.js';
import type { AgentRecord, Store, TeamInternal } from './db.js';
import { newId, nowIso } from './db.js';
import type { Feature, FeatureFactory, FeatureHost, TurnAdditions, TurnContext } from './features/feature.js';
import { FEATURES } from './features/index.js';
import { folderKey, overlaps, TurnLocks } from './locks.js';
import { folderInUse } from './spawn.js';
import { resolveMentions } from './mentions.js';
import { buildPrompt } from './prompt.js';
import type { SecretStore } from './secrets.js';
import type { Access, AfkSession, Agent, AgentOption, Approval, ApprovalDiff, ApprovalStatus, Author, HubEvent, MemoryHit, Message, Note, Notice, Provider, Room, Task, TaskStatus, Team, TurnEnded, Usage } from './types.js';
import {
  buildHubReport,
  commandsField,
  fingerprintOf,
  goalField,
  MAX_AFK_NOTE,
  MAX_AFK_NOTES,
  MAX_AFK_PENDING,
  MAX_LESSON,
  MAX_LESSON_CHARS,
  MAX_REPORT,
  MAX_REVIEW,
  publicAfk,
  publishField,
  reportSystemMessage,
  STUCK_FAILED,
  STUCK_UNCHANGED,
  textField,
  UNKNOWN_RESET_MS,
  usageLimitOf,
  type AfkInternal,
  type ReportContext,
} from './afk.js';
import { cleanName, firstUnsafeChar, unsafeNameMessage } from './names.js';
import { noKeepAwake, type KeepAwake } from './awake.js';
import { HubError } from './types.js';
import { checkWebhookUrl } from './webhook-url.js';
import type { TeamPromptInfo } from './prompt.js';
import { teamRemote } from './teams/remote.js';
import { changedFiles, commitTeamWorktree, currentRemoteUrl, diffAgainstRemote, mergeBotBranch as mergeBotBranchGit, mergeLeftNothing, pushTeamCommit, headContains, redactCredentials, remoteBranchHasCommit, TeamSharingError } from './teams/sharing.js';
import { createTeamWorktree, findTeamGitDirs, getTeamWorktreeStatus, inspectProject, isTeamWorktreeError, projectContains, removeTeamWorktree, sessionWork, teamHead, worktreeFingerprint, type TeamGitDirs } from './teams/worktrees.js';

export const DEFAULT_TURN_LIMIT = 8;
const AUTH_FAILURE_MS = 2 * 60_000;
export const APPROVAL_TTL_MS = 7 * 24 * 60 * 60_000;
/** Providers whose CLI gets the hub's MCP tools for each turn. */
const MCP_PROVIDERS: ReadonlySet<Provider> = new Set(['claude', 'gpt']);
/** recall notices: at most one per room in this time. */
const RECALL_NOTICE_MS = 10 * 60_000;
/** Providers whose web tools the hub can switch off for a room with webAccess false. */
const WEB_SWITCH_PROVIDERS = new Set<string>(['claude', 'gpt', 'mock']);

/** Who is calling the MCP tools: the owner (owner key) or an agent during its turn. */
export type Caller = { kind: 'owner' } | { kind: 'agent'; agentId: string; roomId: string };
const SEEDED = [
  { id: 'claude', name: 'Claude', provider: 'claude' },
  { id: 'gemini', name: 'Gemini', provider: 'gemini' },
  { id: 'grok', name: 'Grok', provider: 'grok' },
  { id: 'gpt', name: 'GPT', provider: 'gpt' },
] as const;
/** One-button options: the providers offered, in order, with their supported setup steps. */
const OPTION_PROVIDERS: { provider: AgentOption['provider']; name: string; setup: AgentOption['setup'] }[] = [
  {
    provider: 'claude',
    name: 'Claude',
    setup: {
      install: { text: 'Install Claude Code', command: null, url: 'https://code.claude.com/docs' },
      signIn: { text: 'Run claude once and sign in with your Claude plan', command: 'claude', url: null },
    },
  },
  {
    provider: 'gpt',
    name: 'GPT',
    setup: {
      install: { text: 'Install Codex CLI', command: 'npm install -g @openai/codex', url: null },
      signIn: { text: 'Sign in with your ChatGPT plan', command: 'codex login', url: null },
    },
  },
  {
    provider: 'gemini',
    name: 'Gemini',
    setup: {
      install: { text: 'Install Gemini CLI', command: 'npm install -g @google/gemini-cli', url: null },
      signIn: {
        text: 'Run gemini once and choose "Sign in with Google", with a Google AI Pro or Ultra account (free accounts no longer work)',
        command: 'gemini',
        url: null,
      },
    },
  },
];
const MOCKS = [
  { id: 'mock-a', name: 'Mock A' },
  { id: 'mock-b', name: 'Mock B' },
] as const;
const PROVIDERS: Provider[] = ['claude', 'gemini', 'grok', 'grokbot', 'gpt', 'mock'];
const LOCAL_PROVIDERS: Provider[] = ['claude', 'gemini', 'grok', 'gpt', 'mock'];

export interface HubOptions {
  store: Store;
  secrets: SecretStore;
  drivers: Partial<Record<Provider, Driver>>;
  dataDir: string;
  mockAgents: boolean;
  /** True when the Grok Bot gateway is listening. */
  gatewayEnabled: boolean;
  /** Plain reason shown on Grok Bots when the gateway is off. */
  gatewayOffReason?: string;
  /** Tests only: accept http:// and local webhook addresses. */
  allowUnsafeWebhooks?: boolean;
  turnLimit?: number;
  /** Teams that may run at once (MAX_ACTIVE_TEAMS); default 4. */
  maxActiveTeams?: number;
  /** Tests only: allow team remotes that are not on GitHub. */
  allowNonGitHubRemotes?: boolean;
  /** Keeps the computer awake during an AFK session; returns the function that ends it. */
  keepAwake?: KeepAwake;
  /** Tests only: features instead of the built-in ones. */
  features?: FeatureFactory[];
}

export const DEFAULT_MAX_ACTIVE_TEAMS = 4;
/** Teams a room may start between messages from the owner. */
export const MAX_TEAMS_BETWEEN_OWNER = 8;

interface Waiter {
  onStart(message: Message): void;
  onEnd(message: Message): void;
  onCancel(reason: string): void;
}

interface QueuedTurn {
  agentId: string;
  triggerId: string;
  waiter?: Waiter;
}

interface RunningTurn {
  agentId: string;
  abort: AbortController;
  messageId: string | null;
  /** Set right before the agent starts: the folder it works in. */
  startedIn?: string;
  /** Set when merge_bot_branch ended this turn; the system message that says so. */
  endedForReview?: { noteId: string };
  /** The room was stopped, or the turn cancelled some other way. */
  cancelled?: boolean;
  /** Settles when the turn is over and every program it started is gone. */
  over?: Promise<void>;
  /** `turn.ended` was sent. */
  endSent?: boolean;
}

/** A running merge of Grok Bot code into a worktree. */
interface MergeGate {
  folder: string;
  over: Promise<void>;
}

interface RoomRuntime {
  queue: QueuedTurn[];
  running: RunningTurn | null;
}

export type EventScope = { roomId: string | null; /** Also to the app-wide socket. */ appWide?: boolean };

/** Slug for agent ids: no accents, lowercase, runs of other characters become `-`, at most 40. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

const SYSTEM_DIRS_WIN = ['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information', 'recovery', 'boot'];
const SYSTEM_DIRS_POSIX = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/sbin', '/sys', '/usr', '/var', '/System', '/Library', '/private'];

/** Validates a room's projectPath and returns its absolute form. */
export function validateProjectPath(input: unknown): string {
  const bad = (why: string) => new HubError(400, 'invalid_project_path', why);
  if (typeof input !== 'string' || !input.trim()) throw bad('projectPath must be a folder path');
  const p = input.trim();
  if (!path.isAbsolute(p)) throw bad('projectPath must be an absolute path');
  const resolved = path.resolve(p);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw bad('projectPath does not exist');
  }
  if (!st.isDirectory()) throw bad('projectPath is not a folder');
  if (path.parse(resolved).root.replace(/[\\/]+$/, '') === resolved.replace(/[\\/]+$/, '')) throw bad('projectPath cannot be a drive root');
  if (process.platform === 'win32') {
    const rel = resolved.slice(path.parse(resolved).root.length).toLowerCase();
    const first = rel.split(/[\\/]/)[0] ?? '';
    if (SYSTEM_DIRS_WIN.includes(first)) throw bad('projectPath cannot be a system folder');
  } else {
    if (SYSTEM_DIRS_POSIX.some((d) => resolved === d || resolved.startsWith(d + '/'))) throw bad('projectPath cannot be a system folder');
  }
  return resolved;
}

function str(v: unknown, field: string, { max = 100_000, allowEmpty = false } = {}): string {
  if (typeof v !== 'string') throw new HubError(400, 'invalid_request', `${field} must be a string`);
  if (!allowEmpty && !v.trim()) throw new HubError(400, 'invalid_request', `${field} cannot be empty`);
  if (v.length > max) throw new HubError(400, 'invalid_request', `${field} is too long`);
  return v;
}

export const MAX_NOTE_CHARS = 500;
export const MAX_NOTES = 100;
/** Newest notes put in each turn's prompt. */
const PROMPT_NOTES = 30;

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function teamEnded(r: Room): boolean {
  return r.team?.status === 'finished' || r.team?.status === 'stopped';
}

function boolField(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw new HubError(400, 'invalid_request', `${field} must be true or false`);
  return v;
}

/** Agents never take API keys; free keys are later work (PROTOCOL: No paid usage). */
function refuseApiKey(body: Record<string, unknown>): void {
  if ('apiKey' in body || 'apiKeyIsFree' in body)
    throw new HubError(400, 'api_key_not_supported', 'Agents cannot use API keys. Every agent uses its own CLI sign-in with your plan');
}

/**
 * The one check for a name the owner types or an agent chooses (PROTOCOL: Names and invisible
 * characters): 1 to `max` characters, with no control, line-separator, direction or invisible
 * characters, refused with plain words.
 */
function checkedName(v: unknown, max: number, label = 'The name'): string {
  if (typeof v !== 'string') throw new HubError(400, 'invalid_name', `${label} must be text of 1 to ${max} characters`);
  const bad = firstUnsafeChar(v.trim());
  if (bad) throw new HubError(400, 'invalid_name', unsafeNameMessage(bad, label));
  const name = v.trim();
  const n = Array.from(name).length;
  if (n < 1 || n > max) throw new HubError(400, 'invalid_name', `${label} must be 1 to ${max} characters`);
  return name;
}

/** A helper's name, chosen by whoever starts the team (possibly an agent): at most 60 characters. */
function helperNameField(v: unknown): string {
  return checkedName(v, 60, 'A helper name');
}

/** A push under a standing approval whose session ended before it started sending. */
class StandingEndedError extends Error {}

/** Where the unreviewed Grok Bot commits are kept, in the meta table. */
const UNREVIEWED_KEY = 'unreviewed_grokbot_commits';

interface UnreviewedCommit {
  commit: string;
  /** The common Git folder of the project it was merged in. Any other clone is checked too. */
  commonDir: string;
  branch: string;
  mergedBy: string;
  roomId: string;
  at: string;
  /** The worktree's commit before and after the merge, to list its files again. */
  before?: string;
  after?: string;
  /**
   * Worktrees a merge of this commit was started in and not finished: they count as containing it.
   * Written before Git changes a file, so a crash in between leaves the hold in place.
   */
  merging?: string[];
  /** False until a first merge of it finished. Missing in older records: finished. */
  merged?: boolean;
}

/** A push whose result the hub could not confirm: the commit may or may not be on the remote. */
class PushUnconfirmedError extends Error {}

function unconfirmedWords(commit: string): string {
  return `The hub could not confirm whether commit ${commit} reached the remote. Check the remote branch for it before asking again.`;
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Agent and team names: at most 80 characters. */
function nameField(v: unknown): string {
  return checkedName(v, 80);
}

/** Room names: at most 200 characters. */
function roomNameField(v: unknown): string {
  return checkedName(v, 200, 'The room name');
}

/**
 * The hub: agents, rooms, messages, tasks, usage and turn-taking.
 * Emits `event` with (HubEvent, EventScope). Room-scoped events carry the room id.
 */
export class Hub extends EventEmitter {
  readonly store: Store;
  private readonly secrets: SecretStore;
  /** Ids chosen for agents that are not saved yet. */
  private readonly reservedAgentIds = new Set<string>();
  private readonly drivers: Partial<Record<Provider, Driver>>;
  private readonly dataDir: string;
  private readonly mockAgents: boolean;
  private gatewayEnabled: boolean;
  private gatewayOffReason: string;
  private readonly allowUnsafeWebhooks: boolean;
  private readonly turnLimit: number;
  private readonly locks = new TurnLocks();
  /** Turn tokens for /mcp, by token. Each lasts for one turn. */
  private readonly turnCallers = new Map<string, { agentId: string; roomId: string }>();
  private mcpUrl: string | null = null;
  private readonly runtimes = new Map<string, RoomRuntime>();
  private readonly detections = new Map<Provider, Detection>();
  private readonly authFailures = new Map<Provider, { reason: string; until: number }>();
  /** agentId -> room ids with a running turn. */
  private readonly busy = new Map<string, Set<string>>();
  /** grokbot id -> key state. */
  private readonly keyState = new Map<string, { has: boolean; error: string | null }>();
  /** Live text of streaming messages. */
  private readonly liveText = new Map<string, string>();

  constructor(opts: HubOptions) {
    super();
    this.setMaxListeners(0);
    this.store = opts.store;
    this.secrets = opts.secrets;
    this.drivers = opts.drivers;
    this.dataDir = opts.dataDir;
    this.mockAgents = opts.mockAgents;
    this.gatewayEnabled = opts.gatewayEnabled;
    this.gatewayOffReason =
      opts.gatewayOffReason ?? 'The Grok Bot gateway is off. Set GATEWAY_TOKEN (at least 32 characters) and GATEWAY_PUBLIC_HOST';
    this.allowUnsafeWebhooks = opts.allowUnsafeWebhooks ?? false;
    this.turnLimit = opts.turnLimit ?? DEFAULT_TURN_LIMIT;
    this.maxActiveTeams = opts.maxActiveTeams ?? DEFAULT_MAX_ACTIVE_TEAMS;
    this.allowNonGitHubRemotes = opts.allowNonGitHubRemotes ?? false;
    this.keepAwake = opts.keepAwake ?? noKeepAwake;
    this.pushApproved = (a) => this.pushTeamApproval(a);
    this.pushDiff = (a) => this.teamPushDiff(a);
    this.features = (opts.features ?? FEATURES).map((make) => make(this.featureHost()));
    const files = this.features.find((f) => f.filesOf);
    if (files) this.store.filesOf = (id) => files.filesOf!(id);
  }

  /** The features in src/features; each works through the FeatureHost below. */
  readonly features: Feature[];

  private featureHost(): FeatureHost {
    return {
      db: this.store.db,
      dataDir: this.dataDir,
      emit: (event, roomId, o) => {
        // A room deleted meanwhile has nobody to tell.
        if (!this.shutDown) this.emit('event', event, { roomId, appWide: o?.appWide } satisfies EventScope);
      },
      room: (id) => this.mustRoom(id),
      message: (id) => this.getMessage(id),
      agent: (id) => {
        const a = this.record(id);
        return a ? { id: a.id, name: a.name, provider: a.provider } : null;
      },
      roomFolder: (id) => this.roomFolder(this.mustRoom(id)),
      isBusy: (id) => this.isActive(id),
      toolRoom: (caller, id) => this.mustRoom(caller.kind === 'agent' ? this.agentRoom(caller, id) : str(id, 'roomId')).id,
      reviewHold: (id) => this.reviewHoldFor(this.mustRoom(id)),
      lockFolder: (id, signal) => this.locks.acquire([folderKey(this.roomFolder(this.mustRoom(id)))], [], signal),
      ownerAway: (id) => {
        const parent = this.store.getRoom(id)?.team?.parentRoomId;
        return !!this.afkFor(id) || (!!parent && this.afkRunning.has(parent));
      },
      postSystem: (id, text) => void this.postSystem(id, text),
    };
  }

  private roomChanged(id: string): void {
    for (const f of this.features) {
      try {
        f.roomChanged?.(id);
      } catch (err) {
        console.error(`Feature ${f.name}, roomChanged: ${(err as Error).message}`);
      }
    }
  }

  async closeFeatures(): Promise<void> {
    await this.eachFeature('close', (f) => f.close?.());
  }

  /** Runs one hook of every feature. A feature's failure is logged and never breaks a turn. */
  private async eachFeature(what: string, run: (f: Feature) => unknown): Promise<void> {
    for (const f of this.features) {
      try {
        await run(f);
      } catch (err) {
        console.error(`Feature ${f.name}, ${what}: ${(err as Error).message}`);
      }
    }
  }

  private readonly maxActiveTeams: number;
  private readonly allowNonGitHubRemotes: boolean;
  private readonly keepAwake: KeepAwake;

  /** Seeds agents, recovers from a previous run and checks which providers are available. */
  async init(): Promise<void> {
    const s = this.store;
    if (!s.getMeta('seeded')) {
      for (const a of SEEDED) {
        if (!s.agentIdUsed(a.id))
          s.insertAgent({ ...a, model: null, instructions: '', webhookUrl: null, teamRoomId: null, createdAt: nowIso() });
      }
      s.setMeta('seeded', '1');
    }
    if (this.mockAgents) {
      for (const m of MOCKS) {
        if (!s.agentIdUsed(m.id))
          s.insertAgent({ ...m, provider: 'mock', model: null, instructions: '', webhookUrl: null, teamRoomId: null, createdAt: nowIso() });
      }
    }
    s.failInterruptedMessages('The server restarted');
    await this.recoverAfk();
    await Promise.all(s.listAgents().filter((a) => a.provider === 'grokbot').map((a) => this.refreshKeyState(a.id)));
    await this.detect();
    this.pushRecovery = this.recoverPushes().catch((e: Error) => console.error(`Push recovery: ${e.message}`));
  }

  /** Settles when pushes left `pushing` by a previous run have been checked; for tests. */
  pushRecovery: Promise<void> = Promise.resolve();

  /**
   * At startup: a push that was running when the hub stopped is settled by reading the remote.
   * The commit there means `approved`; anything else, including a remote that cannot be read, `failed`.
   */
  private async recoverPushes(): Promise<void> {
    for (const a of this.store.listApprovals('pushing')) {
      let failure: string | null = null;
      let unconfirmed = false;
      try {
        const target = await this.pushTarget(a);
        const url = this.store.getApprovalPushUrl(a.id);
        if (!a.push || !target || !url) throw new Error('the team or its worktree no longer exists');
        const landed = await remoteBranchHasCommit({ git: target.git, remote: target.remoteName, url, branch: a.push.branch, commit: a.push.commit, requireGitHub: !this.allowNonGitHubRemotes });
        if (!landed) failure = 'The hub restarted during the push, and the commit is not on the remote branch.';
      } catch (err) {
        failure = `The hub restarted during the push and could not read the remote (${(err as Error).message}). ${unconfirmedWords(a.push?.commit ?? '')}`;
        unconfirmed = true;
      }
      const prior = a.note;
      const label = unconfirmed ? 'Push not confirmed' : 'Push failed';
      this.store.setApprovalStatus(a.id, failure ? 'failed' : 'approved', failure ? (prior ? `${prior}\n\n${label}: ${failure}` : `${label}: ${failure}`) : prior);
      const outcome = this.store.getApproval(a.id)!;
      this.emitApproval(outcome);
      this.afterDecision(outcome, failure, unconfirmed);
    }
  }

  private detecting: Promise<void> | null = null;
  private lastOptions = '';

  /** Re-runs provider detection and announces changes. */
  detect(): Promise<void> {
    if (this.detecting) return this.detecting;
    this.detecting = this.runDetect().finally(() => {
      this.detecting = null;
      this.emitOptionsIfChanged();
    });
    return this.detecting;
  }

  private async runDetect(): Promise<void> {
    const providers = Object.keys(this.drivers) as Provider[];
    await Promise.all(
      providers.map(async (p) => {
        let d: Detection;
        try {
          d = await this.drivers[p]!.detect();
        } catch (err) {
          d = { available: false, reason: `Could not check ${p}: ${(err as Error).message}`, model: null };
        }
        this.detections.set(p, d);
      }),
    );
    for (const a of this.visibleAgents()) this.emitAgent(a.id);
  }

  private emitOptionsIfChanged(): void {
    const options = this.agentOptions();
    const key = JSON.stringify(options);
    if (key === this.lastOptions) return;
    this.lastOptions = key;
    this.emitEvent({ type: 'agent-options.updated', options }, null);
  }

  /** One entry each for claude, gpt and gemini: whether it is ready, and how to set it up. */
  agentOptions(): AgentOption[] {
    const agents = this.store.listAgents();
    return OPTION_PROVIDERS.map(({ provider, name, setup }) => {
      const d = this.detecting ? undefined : this.detections.get(provider);
      const state: AgentOption['state'] = !d ? 'checking' : d.available ? 'ready' : d.kind ?? 'error';
      return {
        provider,
        state,
        reason: d && !d.available ? d.reason ?? 'Not available' : null,
        version: null,
        defaults: { id: this.makeAgentId(name, provider), name, model: null },
        agentIds: agents.filter((a) => a.provider === provider && !a.teamRoomId).map((a) => a.id),
        setup,
      };
    });
  }

  /** Checks every CLI again, then returns the options. */
  async refreshAgentOptions(): Promise<AgentOption[]> {
    const run = this.detect();
    this.emitOptionsIfChanged(); // checking
    await run;
    return this.agentOptions();
  }

  /** The model an agent of this provider uses when it has none set, if known. */
  providerModel(p: Provider): string | null {
    return this.detections.get(p)?.model ?? null;
  }

  setGateway(enabled: boolean, offReason?: string): void {
    this.gatewayEnabled = enabled;
    if (offReason) this.gatewayOffReason = offReason;
  }

  private emitEvent(ev: HubEvent, roomId: string | null): void {
    this.emit('event', ev, { roomId } satisfies EventScope);
  }


  // Notes and memory ---------------------------------------------------------------------------

  private noteText(v: unknown): string {
    if (typeof v !== 'string' || !v.trim() || v.trim().length > MAX_NOTE_CHARS)
      throw new HubError(400, 'invalid_text', `text must be 1 to ${MAX_NOTE_CHARS} characters`);
    return v.trim();
  }

  listNotes(roomId: string): Note[] {
    this.mustRoom(roomId);
    return this.store.listNotes(roomId);
  }

  /** remember: saves a short note for everyone in the room. Never removes old notes by itself. */
  remember(caller: Caller, body: Record<string, unknown>, clientName = ''): Note {
    const roomId = caller.kind === 'agent' ? this.agentRoom(caller, body.roomId) : str(body.roomId, 'roomId');
    this.mustRoom(roomId);
    const text = this.noteText(body.text);
    if (this.store.countNotes(roomId) >= MAX_NOTES)
      throw new HubError(409, 'notes_full', `This room already has ${MAX_NOTES} notes. The owner can delete some in the app`);
    let author: Note['author'];
    if (caller.kind === 'agent') {
      const a = this.record(caller.agentId);
      author = { kind: 'agent', id: caller.agentId, name: a?.name ?? caller.agentId };
    } else author = { kind: 'agent', id: null, name: this.mcpAuthor(clientName).name };
    const note: Note = { id: newId('note'), roomId, author, text, createdAt: nowIso(), updatedAt: null, lesson: false };
    this.store.insertNote(note);
    this.emitEvent({ type: 'note.updated', note }, roomId);
    return note;
  }

  updateNote(id: string, body: Record<string, unknown>): Note {
    const n = this.store.getNote(id);
    if (!n) throw new HubError(404, 'not_found', 'No such note');
    let text: string;
    if (n.lesson) {
      // Lessons keep their own limits: 2,000 characters each, 10,000 for the room's lessons together.
      text = textField(body.text, 'text', MAX_LESSON);
      if (this.store.lessonChars(n.roomId) - n.text.length + text.length > MAX_LESSON_CHARS)
        throw new HubError(409, 'lessons_full', `The room's lessons would be over ${MAX_LESSON_CHARS.toLocaleString('en-US')} characters`);
    } else text = this.noteText(body.text);
    this.store.updateNoteText(id, text, nowIso());
    const note = this.store.getNote(id)!;
    this.emitEvent({ type: 'note.updated', note }, note.roomId);
    return note;
  }

  deleteNote(id: string): void {
    const n = this.store.getNote(id);
    if (!n) throw new HubError(404, 'not_found', 'No such note');
    this.store.deleteNote(id);
    this.emitEvent({ type: 'note.deleted', roomId: n.roomId, noteId: id }, n.roomId);
  }

  private searchArgs(body: Record<string, unknown>): { words: string[]; limit: number } {
    const query = str(body.query, 'query', { max: 500 });
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 10);
    const limit = body.limit === undefined || body.limit === null ? 20 : body.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new HubError(400, 'invalid_request', 'limit must be a whole number from 1 to 50');
    return { words, limit };
  }

  /**
   * search_memory: past messages and notes containing every word of the query. An agent in a
   * turn searches the rooms it belongs to; the owner's MCP clients search every room.
   */
  searchMemory(caller: Caller, body: Record<string, unknown>): MemoryHit[] {
    const { words, limit } = this.searchArgs(body);
    let rooms = this.store.listRooms();
    // An agent searches the rooms it belongs to (PROTOCOL: search_memory).
    if (caller.kind === 'agent') rooms = rooms.filter((r) => r.agentIds.includes(caller.agentId));
    if (body.roomId !== undefined && body.roomId !== null) {
      const id = String(body.roomId);
      if (!rooms.some((r) => r.id === id)) throw new HubError(404, 'unknown_room', 'No room with that id that you can search');
      rooms = rooms.filter((r) => r.id === id);
    }
    return this.store.searchMemory(rooms.map((r) => r.id), words, limit).map((h) => ({ ...h, text: clip(h.text, 2000) }));
  }

  /** recall with a query: the same search, only in rooms recall can reach. */
  recallSearch(query: unknown, room: string | undefined, limit: number): MemoryHit[] {
    const { words } = this.searchArgs({ query });
    let rooms = this.recallable();
    if (room !== undefined) {
      const byId = rooms.filter((r) => r.id === room);
      const matches = byId.length ? byId : rooms.filter((r) => r.name.trim().toLowerCase() === room.trim().toLowerCase());
      if (!matches.length) throw new HubError(404, 'unknown_room', 'No room with that name or id can be recalled');
      if (matches.length > 1) throw new HubError(409, 'ambiguous_room', 'Several rooms have that name. Call recall without room to list them, then use the id');
      rooms = matches;
    }
    const hits = this.store.searchMemory(rooms.map((r) => r.id), words, limit);
    this.noteRecall(rooms.filter((r) => hits.some((h) => h.roomId === r.id)));
    return hits.map((h) => ({ ...h, text: clip(h.text, 2000) }));
  }

  private lastRecallNotice = new Map<string, number>();

  /**
   * recall runs outside any turn, so its reads are shown as notices: at most one per room every
   * 10 minutes. Team names are written by agents, so a team room is named by its id.
   */
  private noteRecall(rooms: Room[]): void {
    const now = Date.now();
    for (const r of rooms) {
      const last = this.lastRecallNotice.get(r.id);
      if (last !== undefined && now - last < RECALL_NOTICE_MS) continue;
      this.lastRecallNotice.set(r.id, now);
      this.addNotice('recall_used', `A Grok Bot used recall to read ${r.team ? `team ${r.id}` : `the room "${r.name}"`}.`);
    }
  }

  // Teams --------------------------------------------------------------------------------------

  private setTeam(roomId: string, patch: Partial<Team>): void {
    const room = this.store.getRoom(roomId);
    if (!room?.team) return;
    this.store.updateRoom(roomId, { team: { ...room.team, ...patch } });
    this.emitRoom(roomId);
  }

/**
   * After a turn in a working team with nothing queued: a member's turn gives the lead the next
   * turn; the lead's own turn (without finish_team) pauses the team, freeing its slot.
   */
  private teamIdleCheck(roomId: string, agentId: string, triggerId: string, pauseText?: string): void {
    const room = this.store.getRoom(roomId);
    if (!room?.team || room.team.status !== 'working' || room.paused) return;
    const rt = this.runtime(roomId);
    if (rt.queue.length > 0) return;
    const lead = this.store.getTeamInternal(roomId)?.leadId;
    if (!lead) return;
    if (agentId !== lead && room.agentIds.includes(lead)) {
      rt.queue.push({ agentId: lead, triggerId });
      return;
    }
    this.store.updateRoom(roomId, { paused: true });
    this.setTeam(roomId, { status: 'paused' });
    this.postSystem(roomId, pauseText ?? 'Paused: the lead ended a turn without handing off to a member or calling finish_team. Post a message here to continue.');
    const note = this.postSystem(
      room.team.parentRoomId,
      pauseText
        ? `Team ${roomId} paused because its lead could not answer. Open it and post a message there to continue.`
        : `Team ${roomId} paused because its lead handed off to nobody, without finishing. Open it and post a message there to continue.`,
    );
    this.activateTeams();
    this.afkTeamPaused(room.team.parentRoomId, note.id);
  }

  /** The teams a room started, oldest first. */
  listTeams(roomId: string): Room[] {
    this.mustRoom(roomId);
    return this.store.listRooms().filter((r) => r.team?.parentRoomId === roomId);
  }

  /** What a turn's prompt says about the team it runs in. */
  private teamPromptInfo(room: Room, agentId: string): TeamPromptInfo | undefined {
    if (!room.team) return undefined;
    const internal = this.store.getTeamInternal(room.id);
    const parent = this.store.getRoom(room.team.parentRoomId);
    return {
      name: room.name,
      goal: room.team.goal,
      parentName: parent?.name ?? 'its parent room',
      isLead: internal?.leadId === agentId,
      branch: room.team.branch,
      canShare: room.shareToGitHub && !!internal?.worktreePath,
    };
  }

  /**
   * Starts a team (MCP start_team). An agent may start one only from its own room, and a team
   * cannot start teams. Returns the team's room, and a finishKey for an owner-key client.
   */
  async startTeam(caller: Caller, body: Record<string, unknown>, clientName = ''): Promise<{ room: Room; finishKey?: string }> {
    const parentId = caller.kind === 'agent' ? this.agentRoom(caller, body.roomId) : str(body.roomId, 'roomId');
    const parent = this.mustRoom(parentId);
    if (parent.team) throw new HubError(403, 'teams_cannot_start_teams', 'A team cannot start teams');
    if (caller.kind === 'agent' && caller.roomId !== parentId) throw new HubError(403, 'teams_cannot_start_teams', 'Start teams only from your own room');
    const afk = this.afkRunning.get(parentId) ?? null;
    // The limit on team starts does not apply in an AFK session's room.
    if (!afk && this.store.getTeamsSinceOwner(parentId) >= MAX_TEAMS_BETWEEN_OWNER)
      throw new HubError(409, 'too_many_teams', `This room has started ${MAX_TEAMS_BETWEEN_OWNER} teams since the owner last posted. The owner must post before another can start`);
    const name = nameField(body.name);
    const goal = str(body.goal, 'goal', { max: 20_000 }).trim();
    const turnLimit = body.turnLimit === undefined || body.turnLimit === null ? DEFAULT_TURN_LIMIT : body.turnLimit;
    if (typeof turnLimit !== 'number' || !Number.isInteger(turnLimit) || turnLimit < 1 || turnLimit > 50)
      throw new HubError(400, 'invalid_request', 'turnLimit must be a whole number from 1 to 50');
    if (!Array.isArray(body.members) || body.members.length < 1 || body.members.length > 10)
      throw new HubError(400, 'invalid_request', 'members must list 1 to 10 members');

    // Check every member before creating anything.
    type Planned = { agentId: string } | { helper: { name: string; provider: Provider; model: string | null; instructions: string } };
    const planned: Planned[] = [];
    for (const m of body.members as unknown[]) {
      if (!m || typeof m !== 'object') throw new HubError(400, 'invalid_request', 'Each member is { agentId } or { name, provider, model?, instructions }');
      const o = m as Record<string, unknown>;
      if (o.agentId !== undefined) {
        const rec = typeof o.agentId === 'string' ? this.record(o.agentId) : null;
        if (!rec) throw new HubError(400, 'invalid_agent', `Unknown agent: ${String(o.agentId)}`);
        if (rec.teamRoomId) throw new HubError(400, 'invalid_agent', `${rec.id} is a helper in another team`);
        planned.push({ agentId: rec.id });
      } else {
        const provider = o.provider as Provider;
        if (!PROVIDERS.includes(provider) || provider === 'grokbot' || (provider === 'mock' && !this.mockAgents))
          throw new HubError(400, 'invalid_provider', 'A helper provider must be claude, gemini, grok or gpt; a helper cannot be a Grok Bot');
        planned.push({
          helper: {
            name: helperNameField(o.name),
            provider,
            model: this.modelField(o.model),
            instructions: o.instructions == null ? '' : str(o.instructions, 'instructions', { allowEmpty: true, max: 20_000 }),
          },
        });
      }
    }
    const first = planned[0]!;
    const leadProvider = 'agentId' in first ? this.record(first.agentId)!.provider : first.helper.provider;
    if (leadProvider === 'grokbot') throw new HubError(400, 'invalid_lead', 'The first member is the lead and must be a local agent, not a Grok Bot');
    if (!MCP_PROVIDERS.has(leadProvider) && leadProvider !== 'mock')
      throw new HubError(400, 'invalid_lead', 'The lead needs the hub tools to finish the team, so it must be a Claude or GPT agent');

    const id = newId('room');
    const shortId = id.slice(-6).toLowerCase();
    let worktree: { path: string; root: string; branch: string; baseCommit: string; uncommittedInParent: boolean; git: TeamGitDirs } | null = null;
    if (parent.projectPath && parent.access === 'edit') {
      const info = await inspectProject(parent.projectPath).catch(() => null);
      if (info?.isRepo && info.hasCommits) {
        try {
          // During an AFK session a team branches from the session's current commit.
          const baseCommit = afk ? await teamHead(afk.git) : undefined;
          worktree = await createTeamWorktree({ projectPath: parent.projectPath, teamName: name, shortId, worktreesDir: path.join(this.dataDir, 'worktrees'), baseCommit });
        } catch (err) {
          if (isTeamWorktreeError(err)) throw new HubError(409, err.code, err.message);
          throw err;
        }
      }
    }
    const agentIds: string[] = [];
    for (const p of planned) {
      if ('agentId' in p) {
        if (!agentIds.includes(p.agentId)) agentIds.push(p.agentId);
        continue;
      }
      const hid = this.makeAgentId(p.helper.name, p.helper.provider);
      this.store.insertAgent({ id: hid, ...p.helper, webhookUrl: null, teamRoomId: id, createdAt: nowIso() });
      agentIds.push(hid);
    }
    const starter = caller.kind === 'agent' ? this.record(caller.agentId) : null;
    const startedBy = starter ? { id: starter.id, name: starter.name } : { id: null, name: this.mcpAuthor(clientName).name };
    let remoteName: string | null = null;
    if (worktree) remoteName = (await teamRemote(worktree.git.commonDir, this.allowNonGitHubRemotes))?.name ?? null;
    const room: Room = {
      id,
      name,
      projectPath: parent.projectPath,
      agentIds,
      paused: false,
      createdAt: nowIso(),
      access: parent.access,
      recall: parent.recall,
      shareToGitHub: parent.shareToGitHub,
      webAccess: parent.webAccess,
      commands: parent.commands,
      team: { parentRoomId: parentId, goal, startedBy, leadId: agentIds[0]!, branch: worktree?.branch ?? null, turnLimit, status: 'waiting', summary: null },
    };
    let finishKey: string | undefined;
    if (caller.kind === 'owner') finishKey = randomBytes(32).toString('base64url');
    this.store.insertRoom(room);
    this.store.setTeamInternal({
      roomId: id,
      leadId: agentIds[0]!,
      starterAgentId: starter?.id ?? null,
      finishKeyHash: finishKey ? createHash('sha256').update(finishKey).digest('hex') : null,
      worktreePath: worktree?.path ?? null,
      worktreeRoot: worktree?.root ?? null,
      baseCommit: worktree?.baseCommit ?? null,
      remoteName,
      gitDir: worktree?.git.gitDir ?? null,
      commonDir: worktree?.git.commonDir ?? null,
    });
    if (!room.projectPath) mkdirSync(this.roomFolder(room), { recursive: true });
    this.store.setTeamsSinceOwner(parentId, this.store.getTeamsSinceOwner(parentId) + 1);
    if (afk && afk.status === 'running') {
      afk.teamIds.push(id);
      this.saveAfk(afk);
    }
    for (const a of agentIds) if (this.record(a)?.teamRoomId === id) this.emitAgent(a);
    this.noteGrokBots(id, agentIds);
    this.emitEvent({ type: 'room.updated', room }, id);
    // Team names and goals are written by agents, so system messages leave them out.
    // A name an MCP client chose for itself is quoted and labelled, so it cannot read as the app's own words.
    const starterLabel = starter ? startedBy.name : `An MCP client that calls itself ${this.quoteClientName(clientName)}`;
    this.postSystem(parentId, `${starterLabel} started a team (${id}) with ${agentIds.map((a) => this.sysName(a)).join(', ')}. It is in this room's teams list.`);
    if (worktree) {
      // Branch names come from the team name an agent chose, so system messages name the team room id.
      this.postSystem(id, `Team ${id} works in its own worktree and branch, in the hub's data folder.`);
      if (worktree.uncommittedInParent)
        this.postSystem(id, 'The project has uncommitted changes. They are not in this team\'s worktree, which starts from the last commit.');
    }
    this.activateTeams();
    return { room: this.mustRoom(id), finishKey };
  }

  /** Starts waiting teams, oldest first, while fewer than MAX_ACTIVE_TEAMS are working or paused. */
  private activateTeams(): void {
    const teams = this.store.listRooms().filter((r) => r.team);
    // Paused teams do not count: they run nothing until the owner continues them.
    let active = teams.filter((r) => r.team!.status === 'working').length;
    for (const r of teams) {
      if (active >= this.maxActiveTeams) break;
      if (r.team!.status !== 'waiting') continue;
      const internal = this.store.getTeamInternal(r.id);
      const lead = internal?.leadId;
      this.setTeam(r.id, { status: 'working' });
      active++;
      // A paused team the owner continued while the running teams were full: answer that message.
      const resume = internal?.resumeMessageId ? this.store.getMessage(internal.resumeMessageId) : null;
      if (internal?.resumeMessageId) this.store.setTeamInternal({ ...internal, resumeMessageId: null });
      if (resume) {
        const { targets } = resolveMentions(resume.text, r.agentIds, null);
        const queue = targets.length ? targets : r.agentIds.slice(0, 1);
        this.enqueue(r.id, queue.map((agentId) => ({ agentId, triggerId: resume.id })));
        continue;
      }
      // The hub starts the team by giving the lead the goal.
      // The goal is the starter's words, so it is posted as theirs and not as a system message.
      const goal = this.insert(r.id, { kind: 'agent', id: r.team!.startedBy.id, name: r.team!.startedBy.name }, r.team!.goal, null);
      if (lead) this.enqueue(r.id, [{ agentId: lead, triggerId: goal.id }]);
    }
  }

  /**
   * Ends a team (MCP finish_team). Only its lead, during a turn in the team room, or the owner-key
   * client that started it with its finishKey. The summary goes to the parent room with the lead
   * as author, and the agent that started the team gets a turn there.
   */
  finishTeam(caller: Caller, body: Record<string, unknown>): Room {
    const roomId = caller.kind === 'agent' ? this.agentRoom(caller, body.roomId) : str(body.roomId, 'roomId');
    const room = this.mustRoom(roomId);
    if (!room.team) throw new HubError(400, 'not_a_team', 'This room is not a team');
    const internal = this.store.getTeamInternal(roomId);
    if (caller.kind === 'agent') {
      if (caller.roomId !== roomId || internal?.leadId !== caller.agentId) throw new HubError(403, 'not_the_lead', "Only the team's lead can finish it");
    } else {
      const key = typeof body.finishKey === 'string' ? body.finishKey : '';
      const hash = createHash('sha256').update(key).digest('hex');
      if (!internal?.finishKeyHash || !key || hash !== internal.finishKeyHash)
        throw new HubError(403, 'invalid_finish_key', 'finish_team needs the finishKey that start_team returned');
    }
    if (teamEnded(room)) throw new HubError(409, 'team_ended', `This team has already ${room.team.status}`);
    const summary = str(body.summary, 'summary', { max: 20_000 }).trim();
    const rt = this.runtimes.get(roomId);
    if (rt) this.dropQueued(rt, () => true, 'The team finished');
    this.store.updateRoom(roomId, { paused: false });
    this.setTeam(roomId, { status: 'finished', summary });
    const parent = this.store.getRoom(room.team.parentRoomId);
    if (parent) {
      const lead = internal ? this.record(internal.leadId) : null;
      // The summary is the lead's text, so it is never posted as a system message.
      const author: Author = lead ? { kind: 'agent', id: lead.id, name: lead.name } : { kind: 'agent', id: internal?.leadId ?? null, name: 'Team lead' };
      // Mentions in a summary never start turns.
      const msg = this.insert(parent.id, author, `Team "${room.name}" finished.\n\n${summary}`, null);
      const starter = internal?.starterAgentId;
      if (starter && parent.agentIds.includes(starter) && !parent.paused) this.enqueue(parent.id, [{ agentId: starter, triggerId: msg.id }]);
    }
    this.activateTeams();
    return this.mustRoom(roomId);
  }

  /**
   * The Git folders every hub Git command for this team runs against. Recorded when the team was
   * made; for a team made before that, found once from the project's repository (never from files
   * in the worktree) and stored.
   */
  private async teamGit(room: Room, internal: TeamInternal): Promise<TeamGitDirs> {
    const worktreesDir = path.join(this.dataDir, 'worktrees');
    const root =
      internal.worktreeRoot ??
      (internal.worktreePath ? path.join(worktreesDir, path.relative(worktreesDir, internal.worktreePath).split(/[\\/]/)[0] ?? '') : null);
    if (!root) throw new HubError(409, 'no_worktree', 'This team has no worktree');
    if (internal.gitDir && internal.commonDir) return { root, gitDir: internal.gitDir, commonDir: internal.commonDir };
    const found = room.projectPath ? await findTeamGitDirs(room.projectPath, root).catch(() => null) : null;
    if (!found)
      throw new HubError(
        409,
        'not_a_team_worktree',
        `This team was made before the hub recorded its Git folders, and its worktree ${root} is no longer registered in the project's repository, so the hub will not run Git for it. Delete the team; its branch is kept.`,
      );
    this.store.setTeamInternal({ ...internal, worktreeRoot: internal.worktreeRoot ?? root, gitDir: found.gitDir, commonDir: found.commonDir });
    return found;
  }

  /** Removes a team's worktree (when clean) and helpers, before its room is deleted. */
  private async removeTeamParts(room: Room): Promise<void> {
    const internal = this.store.getTeamInternal(room.id);
    if (internal?.worktreePath && room.projectPath && existsSync(internal.worktreePath)) {
      try {
        await removeTeamWorktree({ git: await this.teamGit(room, internal), worktreesDir: path.join(this.dataDir, 'worktrees') });
      } catch (err) {
        if (err instanceof HubError) throw err;
        if (isTeamWorktreeError(err) && err.code === 'uncommitted_changes') throw new HubError(409, 'uncommitted_changes', err.message);
        throw new HubError(409, isTeamWorktreeError(err) ? err.code : 'remove_failed', (err as Error).message);
      }
    }
    for (const a of this.store.listAgents()) {
      if (a.teamRoomId !== room.id) continue;
      await this.deleteAgent(a.id).catch(() => {});
    }
    this.store.deleteTeamInternal(room.id);
  }

  /**
   * The worktree a sharing tool works on, after checking the caller: a team's, or, in an AFK
   * session's room, the session's own.
   */
  private async sharingTarget(caller: Caller, roomId: unknown): Promise<{ room: Room; git: TeamGitDirs; branch: string | null; remoteName: string; agentId: string }> {
    if (caller.kind !== 'agent') throw new HubError(403, 'not_an_agent', "Only a team's local agents can use this tool during their turn");
    const id = this.agentRoom(caller, roomId);
    const room = this.mustRoom(id);
    const afk = room.team ? null : this.afkRunning.get(id);
    if (afk && caller.roomId === id) {
      if (!room.shareToGitHub) throw new HubError(403, 'sharing_off', 'Sharing to GitHub is off for this room. Only the owner can turn it on');
      if (!afk.remoteName) throw new HubError(409, 'remote_not_found', 'The project has no GitHub remote to share through');
      return { room, git: afk.git, branch: afk.branch, remoteName: afk.remoteName, agentId: caller.agentId };
    }
    const internal = this.store.getTeamInternal(id);
    if (!room.team || !internal || caller.roomId !== id) throw new HubError(400, 'not_a_team', 'Use this tool in your team room');
    if (!room.shareToGitHub) throw new HubError(403, 'sharing_off', 'Sharing to GitHub is off for this team. Only the owner can turn it on');
    if (!internal.worktreePath) throw new HubError(409, 'no_worktree', 'This team has no worktree, because the project is not a Git repository or access is read');
    if (!internal.remoteName) throw new HubError(409, 'remote_not_found', 'The project has no GitHub remote to share through');
    return { room, git: await this.teamGit(room, internal), branch: room.team.branch, remoteName: internal.remoteName, agentId: caller.agentId };
  }

  /**
   * share_branch: commits the worktree, then asks the owner to approve pushing the branch. During
   * an AFK session with publish 'team-branches', the session's standing approval approves it at once.
   */
  async shareBranch(caller: Caller, body: Record<string, unknown>): Promise<Approval> {
    const { room, git, branch: teamBranch, remoteName, agentId } = await this.sharingTarget(caller, body.roomId);
    const message = str(body.message, 'message', { max: 5000 }).trim();
    // Only the team's own branch, recorded when the team was made, and the exact remote URL now,
    // which the approval stores and the push later uses.
    if (!teamBranch) throw new HubError(409, 'not_a_team_worktree', 'This team has no branch of its own');
    const afk = this.afkFor(room.id);
    const standing = afk?.publish === 'team-branches' ? afk.standingApprovalId : null;
    if (!standing) this.approvalSlot(agentId, room.id, `Push ${teamBranch}`);
    let commit;
    let pushUrl: string;
    try {
      pushUrl = await currentRemoteUrl(git, remoteName, !this.allowNonGitHubRemotes);
      commit = await commitTeamWorktree({ git, message, branch: teamBranch });
    } catch (err) {
      if (err instanceof TeamSharingError) throw new HubError(409, err.code, err.message);
      throw err;
    }
    const n = commit.files.length;
    const where = room.team ? `team ${room.id}` : `AFK session ${afk?.id ?? ''}`.trim();
    const push = { remote: redactCredentials(pushUrl), branch: teamBranch, commit: commit.commit, files: commit.files };
    if (!standing) {
      this.postSystem(room.id, `Committed ${commit.commit.slice(0, 12)} on the branch of ${where} (${n} file${n === 1 ? '' : 's'}). The request in the Approvals list has the hub's own file list and diff.`);
      return this.requestApproval(agentId, room.id, { title: `Push ${teamBranch}`, details: message }, push, pushUrl);
    }
    let a = this.requestApproval(agentId, room.id, { title: `Push ${teamBranch}`, details: message }, push, pushUrl, standing);
    const session = afk!;
    try {
      // After the owner's Stop no new push starts: checked again right before `git push`. A push
      // already sending then is allowed to finish, and the session's report says so.
      await this.pushTeamApproval(a, () => {
        if (session.status !== 'running') throw new StandingEndedError();
        const set = this.standingPushes.get(session.id) ?? new Set<string>();
        set.add(a.id);
        this.standingPushes.set(session.id, set);
      });
      this.store.setApprovalStatus(a.id, 'approved', a.note);
      a = this.store.getApproval(a.id)!;
      this.emitApproval(a);
      this.postSystem(room.id, `Committed ${commit.commit.slice(0, 12)} on the branch of ${where} (${n} file${n === 1 ? '' : 's'}) and pushed it under the AFK session's standing approval ${standing}. Request ${a.id} in the Approvals list has the hub's own file list.`);
    } catch (err) {
      if (err instanceof StandingEndedError) {
        this.store.setApprovalStatus(a.id, 'failed', `${a.note}\n\nNot pushed: the AFK session ended before the push started, so its standing approval no longer covered it. Nothing was sent.`);
        a = this.store.getApproval(a.id)!;
        this.emitApproval(a);
        this.postSystem(room.id, `Committed ${commit.commit.slice(0, 12)} on the branch of ${where}, but the AFK session ended before the push started, so nothing was pushed. Request ${a.id} in the Approvals list says so.`);
        return a;
      }
      const failure = (err as Error).message || 'The push failed';
      const unconfirmed = err instanceof PushUnconfirmedError;
      this.store.setApprovalStatus(a.id, 'failed', `${a.note}\n\n${unconfirmed ? 'Push not confirmed' : 'Push failed'}: ${failure}`);
      a = this.store.getApproval(a.id)!;
      this.emitApproval(a);
      this.postSystem(
        room.id,
        unconfirmed
          ? `Committed ${commit.commit.slice(0, 12)} on the branch of ${where}, but the hub could not confirm whether the push under the standing approval reached the remote. Check the remote branch before asking again. Request ${a.id} in the Approvals list has the reason.`
          : `Committed ${commit.commit.slice(0, 12)} on the branch of ${where}, but the push under the standing approval failed. Request ${a.id} in the Approvals list has the reason.`,
      );
    } finally {
      this.standingPushes.get(session.id)?.delete(a.id);
    }
    return a;
  }

  /** Pushes under a standing approval that have started sending, by session id. */
  private readonly standingPushes = new Map<string, Set<string>>();

  /** The worktree and remote a push approval belongs to: a team's, or an AFK session's. */
  private async pushTarget(a: Approval): Promise<{ git: TeamGitDirs; remoteName: string } | null> {
    const internal = this.store.getTeamInternal(a.roomId);
    const room = this.store.getRoom(a.roomId);
    if (internal?.worktreePath && internal.remoteName && room) return { git: await this.teamGit(room, internal), remoteName: internal.remoteName };
    const s = a.push ? this.store.listAfk<AfkInternal>(a.roomId).find((x) => x.branch === a.push!.branch) : undefined;
    if (s?.remoteName) return { git: s.git, remoteName: s.remoteName };
    return null;
  }

  private async pushTeamApproval(a: Approval, beforePush?: () => void): Promise<void> {
    if (!a.push) throw new Error('The team or its worktree no longer exists');
    const url = this.store.getApprovalPushUrl(a.id);
    if (!url) throw new Error('This request has no recorded remote URL. Nothing was pushed; ask for a new approval');
    const target = await this.pushTarget(a);
    if (!target) throw new Error('The team or its worktree no longer exists');
    const remote = { git: target.git, remote: target.remoteName, url, branch: a.push.branch, commit: a.push.commit, requireGitHub: !this.allowNonGitHubRemotes, beforePush };
    try {
      await pushTeamCommit(remote);
    } catch (err) {
      if (err instanceof StandingEndedError) throw err;
      if (err instanceof TeamSharingError) this.afkGitProblem(a.roomId, err.code, 'push');
      // A push stopped by the time limit, or failing for an unclear reason, may still have arrived.
      if (err instanceof TeamSharingError && (err.code === 'timeout' || err.code === 'push_failed')) {
        let landed: boolean | null;
        try {
          landed = await remoteBranchHasCommit(remote);
        } catch {
          landed = null;
        }
        if (landed) return;
        if (landed === null) throw new PushUnconfirmedError(`${err.message} ${unconfirmedWords(a.push.commit)}`);
      }
      throw new Error((err as Error).message);
    }
  }

  private async teamPushDiff(a: Approval): Promise<ApprovalDiff> {
    const target = a.push ? await this.pushTarget(a) : null;
    if (!a.push || !target) throw new HubError(404, 'no_diff', 'The team or its worktree no longer exists');
    const git = target.git;
    let d;
    try {
      d = await diffAgainstRemote({ git, remote: target.remoteName, url: this.store.getApprovalPushUrl(a.id) ?? undefined, branch: a.push.branch, commit: a.push.commit, requireGitHub: !this.allowNonGitHubRemotes });
    } catch (err) {
      if (err instanceof TeamSharingError) throw new HubError(409, err.code, err.message);
      throw err;
    }
    return {
      approvalId: a.id,
      remote: d.remoteUrl,
      branch: d.branch,
      // null when the team branch is not on the remote yet (the patch then starts from where it
      // meets the remote's default branch, or from nothing).
      base: d.baseSource === 'remote_branch' ? d.base : null,
      commit: d.commit,
      files: d.files.map((f) => ({
        path: f.path,
        oldPath: null,
        status: f.status === 'type_changed' ? 'modified' : f.status,
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        binary: f.binary,
      })),
      patch: d.patch,
      truncated: d.patchTruncated,
    };
  }

  /** merge_bot_branch: merges a Grok Bot's branch at the commit it named into the team branch. */
  async mergeBotBranch(caller: Caller, body: Record<string, unknown>): Promise<{ merged: boolean; before: string; after: string; files: { path: string; status: string; review: string | null }[] }> {
    const { room, git, remoteName, agentId } = await this.sharingTarget(caller, body.roomId);
    const branch = str(body.branch, 'branch', { max: 200 }).trim();
    const commit = str(body.commit, 'commit', { max: 64 }).trim().toLowerCase();
    if (!branch.startsWith('grokbot/')) throw new HubError(400, 'invalid_request', 'branch must be a grokbot/... branch');
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new HubError(400, 'invalid_request', 'commit must be the full 40-character hash the bot named');
    const afk = this.afkFor(room.id);
    if (afk?.publish === 'hold')
      throw new HubError(409, 'afk_hold', 'This AFK session holds publishing for the owner, so Grok Bots cannot deliver code now. They can still discuss and review');
    const listed = (files: { path: string; status: string; category: string | null }[]) => files.map((f) => ({ path: f.path, status: f.status, review: f.category }));
    // Already merged here and waiting for a review: the same call lists its files again, for the
    // turn that carries on after the merge.
    const waiting = (await this.unreviewedIn(git).catch(() => [])).find((u) => u.commit === commit);
    if (waiting?.before && waiting.after)
      return { merged: false, before: waiting.after, after: waiting.after, files: listed(await changedFiles(git, waiting.before, waiting.after)) };
    let open: () => void = () => {};
    const gate: MergeGate = { folder: folderKey(git.root), over: new Promise((r) => (open = r)) };
    let ended: RunningTurn[] = [];
    let recorded = false;
    const pending = { roomId: room.id, mergedBy: agentId, branch, commit, at: nowIso() };
    try {
      const r = await mergeBotBranchGit({
        git,
        remote: remoteName,
        branch,
        commit,
        requireGitHub: !this.allowNonGitHubRemotes,
        // Everything is fetched and checked. From here until the merge is recorded, no turn starts
        // in this worktree, and the turns in it, this one included, are ended and gone first.
        beforeMerge: async () => {
          if ([...this.merges].some((m) => overlaps(m.folder, gate.folder))) throw new HubError(409, 'merge_running', 'Another merge into this worktree is running. Try again after it');
          this.merges.add(gate);
          this.mergeCount++;
          ended = this.turnsIn(gate.folder);
          await this.endTurnsForMerge(ended, git.root);
          if (this.shutDown || !this.store.getRoom(room.id) || ended.some((t) => t.cancelled) || (afk && afk.status !== 'running'))
            throw new HubError(409, 'room_stopped', 'The room was stopped before the merge. Nothing was merged');
        },
        // Until a local agent reviews this code, every turn whose worktree contains this commit, in
        // any room or team, is held. The commit is tracked, not the room, and it is recorded before
        // Git changes a file, so a crash or a failed step after the merge cannot lose it.
        merging: () => {
          this.mergeStarted({ commit, commonDir: git.commonDir, branch, mergedBy: agentId, roomId: room.id, at: pending.at }, git.root);
          recorded = true;
          if (afk?.status === 'running') {
            afk.pendingReviews.push(pending);
            this.saveAfk(afk);
          }
        },
      });
      if (r.merged) this.mergeFinished(commit, git.root, r.before, r.after);
      const files = listed(r.files);
      const review = files.filter((f) => f.review);
      // Branch and file names come from the bot, so the system message gives only counts.
      const lines = [
        `Merged a Grok Bot branch at commit ${commit} into the branch of ${room.team ? `team ${room.id}` : 'this AFK session'}: ${files.length} changed file${files.length === 1 ? '' : 's'}. This code is untrusted; the hub did not run it.`,
      ];
      if (review.length) lines.push(`${review.length} of them need review before anything is run.`);
      if (r.merged) lines.push('To list the files, call merge_bot_branch again with the same branch and commit. After reviewing them, a local agent calls record_review.');
      this.postSystem(room.id, lines.join('\n'));
      return { merged: r.merged, before: r.before, after: r.after, files };
    } catch (err) {
      const e = err instanceof TeamSharingError ? new HubError(409, err.code, err.message) : err;
      if (err instanceof TeamSharingError) this.afkGitProblem(room.id, err.code, 'fetch');
      // The record goes only when Git shows that nothing of the merge is left. After a timeout Git
      // may still be stopping, so it stays then.
      const clean = recorded && !(err instanceof TeamSharingError && err.code === 'timeout') && !this.shutDown && (await mergeLeftNothing(git, commit));
      if (clean && !this.shutDown) {
        this.mergeUndone(commit, git.root);
        if (afk) {
          afk.pendingReviews = afk.pendingReviews.filter((p) => p !== pending);
          this.saveAfk(afk);
        }
      }
      // The turn that asked is over, so the room hears why. Only the hub's own code, no bot text.
      if (ended.length && !this.shutDown && this.store.getRoom(room.id))
        this.postSystem(room.id, `The Grok Bot branch at commit ${commit} ${recorded && !clean ? 'may be merged only in part' : 'was not merged'} (${e instanceof HubError ? e.code : 'internal_error'}).${recorded && !clean ? ' Its worktree needs a review with record_review before anything is run there.' : ''}`);
      throw e;
    } finally {
      this.merges.delete(gate);
      open();
    }
  }

  /** Merges of Grok Bot code running now. No turn starts in their worktrees until they are over. */
  private readonly merges = new Set<MergeGate>();
  /** Goes up with every merge, so a turn can tell that one ran while it was waiting. */
  private mergeCount = 0;
  /** How long a merge waits for ended turns and their programs to be gone. */
  private mergeWaitMs = 30_000;

  /** Local agents' turns running in a folder, or in one inside or around it. */
  private turnsIn(folder: string): RunningTurn[] {
    return [...this.runtimes.values()]
      .map((rt) => rt.running)
      .filter((t): t is RunningTurn => !!t?.startedIn && overlaps(t.startedIn, folder) && this.record(t.agentId)?.provider !== 'grokbot');
  }

  /**
   * Ends the turns before a merge writes unreviewed code where their programs work, and waits until
   * those programs are gone. Throws if they do not go; then nothing may be merged.
   */
  private async endTurnsForMerge(turns: RunningTurn[], root: string): Promise<void> {
    for (const [roomId, rt] of this.runtimes) {
      const t = rt.running;
      if (!t || !turns.includes(t)) continue;
      if (!t.abort.signal.aborted) {
        const note = this.postSystem(
          roomId,
          `${cap(this.sysName(t.agentId))}'s turn was ended here, because a Grok Bot branch is being merged and nothing may run in its worktree meanwhile. The same agent gets a new turn after the merge; until a local agent calls record_review it gets no allowed commands.`,
        );
        t.endedForReview = { noteId: note.id };
      }
      t.abort.abort();
    }
    const end = Date.now() + this.mergeWaitMs;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.mergeWaitMs)));
    const gone = await Promise.race([Promise.all(turns.map((t) => t.over)).then(() => true), late]);
    clearTimeout(timer);
    if (!gone) throw new HubError(409, 'turn_still_running', 'A program of a turn in this worktree did not stop. Nothing was merged. Try again later');
    // A program its parent left behind can still have the worktree as its folder.
    while (folderInUse(root)) {
      if (Date.now() >= end) throw new HubError(409, 'turn_still_running', 'A program is still running in this worktree. Nothing was merged. Close it and try again');
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  // AFK mode (phase 3) -------------------------------------------------------------------------

  /** Running sessions, by room. The same objects are stored on every change. */
  private readonly afkRunning = new Map<string, AfkInternal>();
  /** Rooms whose session is being started (the worktree is being made). */
  private readonly afkStarting = new Set<string>();
  /** Timers that bring resting agents back, by session id then agent id. */
  private readonly afkTimers = new Map<string, Map<string, NodeJS.Timeout>>();
  /** Ends keeping the computer awake, by session id. */
  private readonly afkAwake = new Map<string, () => void>();

  /** The running session a room belongs to: its own, or the one of the room that started its team. */
  afkFor(roomId: string): AfkInternal | null {
    const own = this.afkRunning.get(roomId);
    if (own) return own;
    const room = this.store.getRoom(roomId);
    const parent = room?.team ? this.afkRunning.get(room.team.parentRoomId) : undefined;
    return parent && parent.teamIds.includes(roomId) ? parent : null;
  }

  /** The session's room and the teams it started. */
  private afkRooms(s: AfkInternal): string[] {
    return [s.roomId, ...s.teamIds];
  }

  private saveAfk(s: AfkInternal): void {
    this.store.saveAfk(s);
    this.emitEvent({ type: 'afk.updated', session: publicAfk(s) }, s.roomId);
  }

  listAfk(roomId: string): AfkSession[] {
    this.mustRoom(roomId);
    return this.store.listAfk<AfkInternal>(roomId).map((s) => publicAfk(this.afkRunning.get(roomId)?.id === s.id ? this.afkRunning.get(roomId)! : s));
  }

  /** GET /api/afk?status=: sessions in every room, newest first. */
  listAllAfk(status: unknown): AfkSession[] {
    if (status !== null && status !== undefined && !['running', 'finished', 'stopped', 'limit', 'stuck'].includes(status as string))
      throw new HubError(400, 'invalid_request', 'status must be running, finished, stopped, limit or stuck');
    return this.store
      .listAfk<AfkInternal>()
      .map((x) => publicAfk(this.afkRunning.get(x.roomId)?.id === x.id ? this.afkRunning.get(x.roomId)! : x))
      .filter((x) => !status || x.status === status);
  }

  /** Agents whose CLI gets the hub's tools, so they can drive a session. */
  private canDrive(agentId: string): boolean {
    const a = this.record(agentId);
    return !!a && (MCP_PROVIDERS.has(a.provider) || (a.provider === 'mock' && this.mockAgents));
  }

  /** POST /api/rooms/:id/afk, from the signed-in browser only. */
  async startAfk(roomId: string, body: Record<string, unknown>): Promise<AfkSession> {
    const room = this.mustRoom(roomId);
    const goal = goalField(body.goal);
    const allowedCommands = commandsField(body.allowedCommands);
    const publish = publishField(body.publish);
    let leadId: string;
    if (body.leadId !== undefined && body.leadId !== null) {
      if (typeof body.leadId !== 'string' || !room.agentIds.includes(body.leadId) || !this.canDrive(body.leadId))
        throw new HubError(400, 'invalid_lead', 'leadId must be an agent in this room that can use the hub tools (Claude or GPT)');
      leadId = body.leadId;
    } else {
      const first = room.agentIds.find((a) => this.canDrive(a));
      if (!first) throw new HubError(400, 'invalid_lead', 'The room needs a Claude or GPT agent to lead the session');
      leadId = first;
    }
    if (room.team) throw new HubError(409, 'team_room', "AFK sessions run in ordinary rooms, not in a team's room");
    if (room.access !== 'edit') throw new HubError(409, 'needs_edit_access', 'The room needs edit access for an AFK session');
    if (!room.projectPath) throw new HubError(409, 'not_a_repository', 'The room has no project folder');
    const info = await inspectProject(room.projectPath).catch(() => null);
    if (!info?.isRepo || !info.hasCommits) throw new HubError(409, 'not_a_repository', 'The project folder is not a Git repository with at least one commit');
    if (publish === 'team-branches' && !room.shareToGitHub) throw new HubError(409, 'sharing_off', "publish 'team-branches' needs Share to GitHub on in this room");
    if (this.afkRunning.has(roomId) || this.afkStarting.has(roomId)) throw new HubError(409, 'afk_running', 'This room already has a running AFK session');
    if (this.isActive(roomId)) throw new HubError(409, 'room_busy', 'A turn is running or queued in this room. Wait for it, or stop the room');
    this.afkStarting.add(roomId);
    try {
      const id = newId('afk');
      let wt;
      try {
        wt = await createTeamWorktree({ projectPath: room.projectPath, teamName: 'afk', shortId: id.slice(-8), worktreesDir: path.join(this.dataDir, 'worktrees') });
      } catch (err) {
        if (isTeamWorktreeError(err)) throw new HubError(409, err.code === 'not_a_repository' || err.code === 'no_commits' ? 'not_a_repository' : err.code, err.message);
        throw err;
      }
      // The room may have changed while the worktree was made.
      const now = this.store.getRoom(roomId);
      if (!now || this.isActive(roomId)) throw new HubError(409, 'room_busy', 'A turn started in this room meanwhile. Nothing was started; the new worktree is kept');
      const remoteName = (await teamRemote(wt.git.commonDir, this.allowNonGitHubRemotes).catch(() => null))?.name ?? null;
      const s: AfkInternal = {
        id,
        roomId,
        goal,
        leadId,
        branch: wt.branch,
        turnsUsed: 0,
        turnsByAgent: [],
        allowedCommands,
        publish,
        restingAgents: [],
        status: 'running',
        endReason: null,
        leadReport: null,
        hubReport: null,
        startedAt: nowIso(),
        endedAt: null,
        git: wt.git,
        worktreePath: wt.path,
        baseCommit: wt.baseCommit,
        remoteName,
        standingApprovalId: null,
        teamIds: [],
        failedInRow: 0,
        unchangedInRow: 0,
        fingerprint: null,
        log: [],
        pendingReviews: [],
        reviews: [],
        held: [],
        lessonIds: [],
      };
      if (publish === 'team-branches') {
        const a: Approval = {
          id: newId('apr'),
          roomId,
          agentId: leadId,
          title: `AFK session: push this session's team/... branches`,
          details: `Approved by the owner when starting AFK session ${id}. While the session runs, share_branch in its room or one of its teams is approved at once. It covers nothing else and ends with the session.`,
          push: null,
          status: 'approved',
          note: `Standing approval for AFK session ${id}`,
          createdAt: s.startedAt,
          decidedAt: s.startedAt,
          standing: true,
          coveredBy: null,
        };
        this.store.insertApproval(a);
        this.emitApproval(a);
        s.standingApprovalId = a.id;
      }
      s.fingerprint = await this.afkFingerprint(s).catch(() => null);
      this.afkRunning.set(roomId, s);
      this.store.setStreak(roomId, 0);
      this.store.setTeamsSinceOwner(roomId, 0);
      if (now.paused) {
        this.store.updateRoom(roomId, { paused: false });
        this.emitRoom(roomId);
      }
      this.saveAfk(s);
      for (const r of this.store.listRooms()) if (r.id === roomId || r.team?.parentRoomId === roomId) this.roomChanged(r.id);
      this.afkAwake.set(s.id, this.keepAwake(`AFK session ${s.id}`));
      this.postSystem(
        roomId,
        `AFK session ${s.id} started. The agents work on branch ${s.branch} in a separate worktree in the hub's data folder, not in the project folder. It runs until the lead finishes, you stop it, it is stuck, or every agent is resting at its usage limit.`,
      );
      if (wt.uncommittedInParent) this.postSystem(roomId, "The project has uncommitted changes. They are not in the session's worktree, which starts from the last commit.");
      if (now.agentIds.some((x) => this.record(x)?.provider === 'grokbot'))
        this.postSystem(
          roomId,
          s.publish === 'hold'
            ? "This room has a Grok Bot. With hold, no code is pushed and nothing else is published, but each Grok Bot turn still sends the room's recent conversation to Grok's cloud."
            : "This room has a Grok Bot. Each Grok Bot turn sends the room's recent conversation to Grok's cloud, and the hub cannot check what a Grok Bot pushes to its own branches.",
        );
      const msg = this.insert(roomId, { kind: 'user', id: null, name: 'You' }, `AFK goal: ${goal}`, null);
      this.enqueue(roomId, [{ agentId: leadId, triggerId: msg.id }]);
      return publicAfk(s);
    } finally {
      this.afkStarting.delete(roomId);
    }
  }

  /** POST /api/afk/:id/stop. */
  async stopAfk(id: string): Promise<AfkSession> {
    const stored = this.store.getAfk<AfkInternal>(id);
    if (!stored) throw new HubError(404, 'not_found', 'No such AFK session');
    const s = this.afkRunning.get(stored.roomId);
    if (!s || s.id !== id) throw new HubError(409, 'afk_ended', `This session has already ended (${stored.status})`);
    return this.endAfk(s, 'stopped', 'The owner stopped it.', true);
  }

  /** Who takes the next turn in the session's room: the lead, or the first agent that can drive and is not resting. */
  private afkDriver(s: AfkInternal): string | null {
    const room = this.store.getRoom(s.roomId);
    if (!room) return null;
    const resting = new Set(s.restingAgents.map((r) => r.agentId));
    if (room.agentIds.includes(s.leadId) && !resting.has(s.leadId) && this.record(s.leadId)) return s.leadId;
    return room.agentIds.find((a) => this.canDrive(a) && !resting.has(a)) ?? null;
  }

  /**
   * Gives the session's driver a turn in its room if nothing is queued there, and nothing is
   * running unless the call comes from the end of that running turn.
   */
  private afkNudge(s: AfkInternal, triggerId: string, fromTurn = false): void {
    if (s.status !== 'running') return;
    const rt = this.runtime(s.roomId);
    if ((rt.running && !fromTurn) || rt.queue.length) return;
    const next = this.afkDriver(s);
    if (next) this.enqueue(s.roomId, [{ agentId: next, triggerId }]);
  }

  /** Counts a turn that starts in the session's room or one of its teams. */
  private afkCountTurn(roomId: string, agentId: string): void {
    const s = this.afkFor(roomId);
    if (!s) return;
    s.turnsUsed++;
    const t = s.turnsByAgent.find((x) => x.agentId === agentId);
    if (t) t.turns++;
    else s.turnsByAgent.push({ agentId, turns: 1 });
    this.saveAfk(s);
  }

  private async afkFingerprint(s: AfkInternal): Promise<string> {
    const rooms = this.afkRooms(s);
    const files = await worktreeFingerprint(s.git).catch((e: Error) => `unreadable: ${e.message}`);
    return fingerprintOf({
      files,
      tasks: rooms.map((r) => (this.store.getRoom(r) ? this.store.listTasks(r) : [])),
      teams: s.teamIds.map((r) => this.store.getRoom(r)?.team?.status ?? 'deleted'),
      approvals: this.store.listApprovals(null).filter((a) => rooms.includes(a.roomId)).map((a) => [a.id, a.status]),
    });
  }

  /**
   * After a turn in a session's room or team: usage limits, then (in the room) the stuck checks
   * and handing the next turn to the lead.
   */
  private async afkAfterTurn(roomId: string, agentId: string, turn: QueuedTurn, final: Message): Promise<void> {
    const s = this.afkFor(roomId);
    if (!s) return;
    const limit = final.status === 'failed' && final.error ? usageLimitOf(final.error) : null;
    if (limit) this.afkRest(s, agentId, limit.until);
    if (s.status !== 'running' || roomId !== s.roomId || turn.waiter || final.status === 'stopped') return;
    if (final.status === 'failed' && !limit) s.failedInRow++;
    else if (final.status === 'complete') s.failedInRow = 0;
    const fp = await this.afkFingerprint(s).catch(() => null);
    if (s.status !== 'running') return;
    if (fp !== null && fp === s.fingerprint) s.unchangedInRow++;
    else {
      s.unchangedInRow = 0;
      s.fingerprint = fp;
    }
    if (s.failedInRow >= STUCK_FAILED) {
      this.endAfk(s, 'stuck', `${STUCK_FAILED} turns in a row failed in the session's room.`).catch((e: Error) => console.error(`AFK: ${e.message}`));
      return;
    }
    if (s.unchangedInRow >= STUCK_UNCHANGED) {
      this.endAfk(s, 'stuck', `${STUCK_UNCHANGED} turns in a row left the worktree, the tasks, the teams and the approvals unchanged.`).catch((e: Error) => console.error(`AFK: ${e.message}`));
      return;
    }
    this.saveAfk(s);
    // A failed turn is tried again on the same message; otherwise the lead answers the reply.
    this.afkNudge(s, final.status === 'failed' ? turn.triggerId : final.id, true);
  }

  /** An agent reached its usage limit: it rests, and the others continue. */
  private afkRest(s: AfkInternal, agentId: string, until: string | null): void {
    const name = cap(this.sysName(agentId));
    const existing = s.restingAgents.find((r) => r.agentId === agentId);
    if (existing) existing.until = until;
    else s.restingAgents.push({ agentId, until });
    for (const r of this.afkRooms(s)) {
      const rt = this.runtimes.get(r);
      if (!rt || !rt.queue.some((q) => q.agentId === agentId)) continue;
      this.dropQueued(rt, (q) => q.agentId === agentId, 'The agent is resting at its usage limit');
      this.postSystem(r, `${name} reached its usage limit, so its queued turns were dropped.`);
    }
    let timers = this.afkTimers.get(s.id);
    if (!timers) this.afkTimers.set(s.id, (timers = new Map()));
    const old = timers.get(agentId);
    if (old) clearTimeout(old);
    const delay = until ? Math.max(0, Date.parse(until) - Date.now()) : UNKNOWN_RESET_MS;
    const timer = setTimeout(() => this.afkRejoin(s, agentId), Math.min(delay, 2_147_000_000));
    timer.unref();
    timers.set(agentId, timer);
    this.postSystem(
      s.roomId,
      until
        ? `${name} reached its usage limit and rests until ${until}. The other agents continue.`
        : `${name} reached its usage limit and did not say when it resets. The hub tries it again in an hour. The other agents continue.`,
    );
    const room = this.store.getRoom(s.roomId);
    const resting = new Set(s.restingAgents.map((r) => r.agentId));
    const drivers = (room?.agentIds ?? []).filter((a) => this.canDrive(a));
    if (drivers.every((a) => resting.has(a))) {
      this.endAfk(s, 'limit', 'Every agent that can use the hub tools is resting at its usage limit.').catch((e: Error) => console.error(`AFK: ${e.message}`));
      return;
    }
    this.saveAfk(s);
  }

  private afkRejoin(s: AfkInternal, agentId: string): void {
    this.afkTimers.get(s.id)?.delete(agentId);
    if (s.status !== 'running') return;
    s.restingAgents = s.restingAgents.filter((r) => r.agentId !== agentId);
    this.saveAfk(s);
    const msg = this.postSystem(s.roomId, `${cap(this.sysName(agentId))} is back from its usage limit.`);
    this.afkNudge(s, msg.id);
  }

  /**
   * A push or fetch that failed because Git is not signed in to the remote, or took too long.
   * The session records it for the report and carries on; the agent's tool call gets the error.
   */
  private afkGitProblem(roomId: string, code: string, what: 'push' | 'fetch'): void {
    if (code !== 'not_signed_in' && code !== 'timeout') return;
    const s = this.afkFor(roomId);
    if (!s) return;
    (s.gitProblems ??= []).push({ roomId, code, what, at: nowIso() });
    this.saveAfk(s);
  }

  /** Whether an agent is resting in the session this room belongs to. */
  private afkResting(roomId: string, agentId: string): boolean {
    return !!this.afkFor(roomId)?.restingAgents.some((r) => r.agentId === agentId);
  }

  /** A team of a session paused: the lead gets a turn in the session's room to decide what to do. */
  private afkTeamPaused(parentId: string, messageId: string): void {
    const s = this.afkRunning.get(parentId);
    if (s) this.afkNudge(s, messageId);
  }

  private async afkReportContext(s: AfkInternal): Promise<ReportContext> {
    const rooms = this.afkRooms(s);
    let work: ReportContext['work'] = null;
    let workProblem: string | null = null;
    try {
      work = await sessionWork(s.git, s.baseCommit);
    } catch (err) {
      workProblem = (err as Error).message;
    }
    return {
      name: (id) => this.store.getAgent(id)?.name ?? id,
      teams: s.teamIds
        .map((id) => this.store.getRoom(id))
        .filter((r): r is Room => !!r?.team)
        .map((r) => ({ id: r.id, name: r.name, status: r.team!.status, branch: r.team!.branch, starterId: r.team!.startedBy.id, starterName: r.team!.startedBy.name })),
      pending: this.store.listApprovals('pending').filter((a) => rooms.includes(a.roomId) && a.createdAt >= s.startedAt),
      lessons: s.lessonIds.map((id) => this.store.getNote(id)).filter((n): n is Note => !!n),
      work,
      workProblem,
    };
  }

  /**
   * Ends a session. Queued turns in its room are dropped (the running one is stopped only when
   * the owner stops it); running turns in its teams finish. The worktree and branch are kept.
   */
  private async endAfk(s: AfkInternal, status: Exclude<AfkSession['status'], 'running'>, reason: string, ownerStop = false): Promise<AfkSession> {
    if (s.status !== 'running') return publicAfk(s);
    s.status = status;
    s.endReason = reason;
    const sending = [...(this.standingPushes.get(s.id) ?? [])];
    if (sending.length) s.pushesAtEnd = sending;
    s.endedAt = nowIso();
    if (ownerStop) {
      // The owner's stop really stops: turns in the room and the session's teams are cancelled
      // with the room Stop's own code, and those teams stop. Files already changed stay.
      s.cancelled = [];
      for (const r of this.afkRooms(s)) {
        const rt = this.runtimes.get(r);
        if (!rt) continue;
        if (rt.running) s.cancelled.push({ roomId: r, agentId: rt.running.agentId, running: true });
        for (const q of rt.queue) s.cancelled.push({ roomId: r, agentId: q.agentId, running: false });
      }
      for (const id of s.teamIds) {
        const team = this.store.getRoom(id);
        if (!team?.team) continue;
        if (!teamEnded(team)) {
          this.setTeam(id, { status: 'stopped' });
          this.postSystem(team.team.parentRoomId, `Team ${id} was stopped before it finished.`);
        }
        this.cancelTurns(id, 'The owner stopped the AFK session');
      }
      this.cancelTurns(s.roomId, 'The owner stopped the AFK session');
      this.activateTeams();
    }
    if (this.afkRunning.get(s.roomId) === s) this.afkRunning.delete(s.roomId);
    for (const t of this.afkTimers.get(s.id)?.values() ?? []) clearTimeout(t);
    this.afkTimers.delete(s.id);
    this.afkAwake.get(s.id)?.();
    this.afkAwake.delete(s.id);
    const rt = this.runtimes.get(s.roomId);
    if (rt) this.dropQueued(rt, () => true, 'The AFK session ended');
    if (this.store.getRoom(s.roomId)) this.store.setStreak(s.roomId, 0);
    s.hubReport = buildHubReport(s, await this.afkReportContext(s));
    this.saveAfk(s);
    if (this.store.getRoom(s.roomId)) {
      // The lead's words are its own message, never part of the hub's. Mentions in it start no turns.
      if (s.leadReport !== null) {
        const lead = this.store.getAgent(s.leadId);
        this.insert(s.roomId, { kind: 'agent', id: s.leadId, name: lead?.name ?? s.leadId }, s.leadReport, null);
      }
      this.postSystem(s.roomId, reportSystemMessage(s, s.hubReport));
    }
    return publicAfk(s);
  }

  /** At startup: a session that was running when the hub stopped never resumes by itself. */
  private async recoverAfk(): Promise<void> {
    for (const s of this.store.listAfk<AfkInternal>()) {
      if (s.status !== 'running') continue;
      await this.endAfk(s, 'stopped', 'The hub restarted, and a session never resumes by itself.').catch(() => {});
    }
  }

  /** The session and caller for an AFK tool; only agents in a turn in the session's room or teams. */
  private afkCall(caller: Caller, roomId: unknown): { s: AfkInternal; roomId: string; agentId: string } {
    if (caller.kind !== 'agent') throw new HubError(403, 'not_an_agent', 'Only agents taking a turn in an AFK session can use this tool');
    const id = this.agentRoom(caller, roomId);
    const s = this.afkFor(id);
    if (!s) throw new HubError(409, 'not_in_afk', 'No AFK session is running in this room');
    return { s, roomId: id, agentId: caller.agentId };
  }

  private afkLeadCall(caller: Caller, roomId: unknown): { s: AfkInternal; agentId: string } {
    const c = this.afkCall(caller, roomId);
    if (c.roomId !== c.s.roomId || caller.kind !== 'agent' || caller.roomId !== c.s.roomId || c.agentId !== c.s.leadId)
      throw new HubError(403, 'not_the_lead', "Only the session's lead, in the session's room, can use this tool");
    return c;
  }

  /** MCP finish_afk. */
  async finishAfk(caller: Caller, body: Record<string, unknown>): Promise<AfkSession> {
    const { s } = this.afkLeadCall(caller, body.roomId);
    s.leadReport = textField(body.report, 'report', MAX_REPORT);
    return this.endAfk(s, 'finished', 'The lead called finish_afk.');
  }

  /** MCP afk_note. */
  afkNote(caller: Caller, body: Record<string, unknown>): { ok: true } {
    const { s, roomId, agentId } = this.afkCall(caller, body.roomId);
    const kind = body.kind;
    if (kind !== 'question' && kind !== 'decision' && kind !== 'blocked') throw new HubError(400, 'invalid_request', "kind must be 'question', 'decision' or 'blocked'");
    const text = textField(body.text, 'text', MAX_AFK_NOTE);
    if (s.log.length >= MAX_AFK_NOTES) throw new HubError(409, 'afk_notes_full', `This session already has ${MAX_AFK_NOTES} notes`);
    s.log.push({ kind, agentId, roomId, text, at: nowIso() });
    this.saveAfk(s);
    return { ok: true };
  }

  /** MCP record_lesson: a note with lesson true, by the lead. */
  recordLesson(caller: Caller, body: Record<string, unknown>): Note {
    const { s, agentId } = this.afkLeadCall(caller, body.roomId);
    const text = textField(body.text, 'text', MAX_LESSON);
    if (this.store.lessonChars(s.roomId) + text.length > MAX_LESSON_CHARS)
      throw new HubError(409, 'lessons_full', `The room's lessons would be over ${MAX_LESSON_CHARS.toLocaleString('en-US')} characters. The owner can edit or clear them`);
    const a = this.record(agentId);
    const note: Note = { id: newId('note'), roomId: s.roomId, author: { kind: 'agent', id: agentId, name: a?.name ?? agentId }, text, createdAt: nowIso(), updatedAt: null, lesson: true };
    this.store.insertNote(note);
    s.lessonIds.push(note.id);
    this.saveAfk(s);
    this.emitEvent({ type: 'note.updated', note }, s.roomId);
    return note;
  }

  // Unreviewed Grok Bot commits ---------------------------------------------------------------

  /** Grok Bot commits merged by merge_bot_branch and not yet reviewed, kept across restarts. */
  private unreviewed(): UnreviewedCommit[] {
    try {
      const v = JSON.parse(this.store.getMeta(UNREVIEWED_KEY) ?? '[]') as UnreviewedCommit[];
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }

  private saveUnreviewed(list: UnreviewedCommit[]): void {
    this.store.setMeta(UNREVIEWED_KEY, JSON.stringify(list));
  }

  /** Records a commit right before Git merges it into the worktree `root`. */
  private mergeStarted(u: UnreviewedCommit, root: string): void {
    const list = this.unreviewed();
    const old = list.find((x) => x.commit === u.commit);
    if (old) {
      old.merged ??= true;
      old.merging = [...(old.merging ?? []), root];
    } else list.push({ ...u, merged: false, merging: [root] });
    this.saveUnreviewed(list);
  }

  private mergeFinished(commit: string, root: string, before: string, after: string): void {
    const list = this.unreviewed();
    for (const x of list) if (x.commit === commit) Object.assign(x, { merged: true, before, after, merging: (x.merging ?? []).filter((r) => r !== root) });
    this.saveUnreviewed(list);
  }

  /** The merge into `root` failed and left nothing. Another worktree's record of the commit stays. */
  private mergeUndone(commit: string, root: string): void {
    const list = this.unreviewed();
    for (const x of list) if (x.commit === commit) x.merging = (x.merging ?? []).filter((r) => r !== root);
    this.saveUnreviewed(list.filter((x) => x.commit !== commit || x.merged !== false || x.merging!.length > 0));
  }

  /** The worktree a room's turns run in: an AFK session's, or a team's. */
  private async worktreeOf(room: Room): Promise<TeamGitDirs | null> {
    const own = this.afkRunning.get(room.id);
    if (own) return own.git;
    const internal = room.team ? this.store.getTeamInternal(room.id) : null;
    if (internal?.worktreePath) return this.teamGit(room, internal);
    return null;
  }

  /** The unreviewed commits a worktree's HEAD contains, or that a merge there began to bring in. Throws if that cannot be read. */
  private async unreviewedIn(git: TeamGitDirs): Promise<UnreviewedCommit[]> {
    const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    // Every recorded commit, whatever repository it was merged in: a second clone may hold it too.
    const list = this.unreviewed();
    if (!list.length) return [];
    const found = new Set(await headContains(git, list.map((u) => u.commit)));
    return list.filter((u) => found.has(u.commit) || u.merging?.some((r) => same(r, git.root)));
  }

  /** The unreviewed commits in the folder a room's turns work in. Throws if that cannot be read. */
  private async unreviewedFor(room: Room): Promise<UnreviewedCommit[]> {
    const git = await this.worktreeOf(room);
    if (git) return this.unreviewedIn(git);
    // The owner's own checkout, which may contain a team's or a session's branch by now.
    if (!room.projectPath) return [];
    const list = this.unreviewed();
    const found = new Set(await projectContains(room.projectPath, list.map((u) => u.commit)));
    return list.filter((u) => found.has(u.commit));
  }

  /**
   * Whether a turn in this room must go without allowed commands and with Codex read-only, during
   * an AFK session or not. Held when it cannot be told.
   */
  private async reviewHoldFor(room: Room): Promise<boolean> {
    if (!this.unreviewed().length) return false;
    try {
      return (await this.unreviewedFor(room)).length > 0;
    } catch {
      return true;
    }
  }

  /** MCP record_review: a local agent reviewed the Grok Bot code in this room's folder, during a session or after it. */
  async recordReview(caller: Caller, body: Record<string, unknown>): Promise<{ ok: true; commits: string[] }> {
    if (caller.kind !== 'agent') throw new HubError(403, 'not_an_agent', 'Only agents taking a turn can record a review');
    const roomId = this.agentRoom(caller, body.roomId);
    const { agentId } = caller;
    const s = this.afkFor(roomId);
    const a = this.record(agentId);
    if (!a || a.provider === 'grokbot') throw new HubError(403, 'not_a_local_agent', 'Only a local agent, not a Grok Bot, can record a review');
    const summary = textField(body.summary, 'summary', MAX_REVIEW);
    // The review covers exactly the unreviewed Grok Bot commits this room's worktree contains now.
    const room = this.mustRoom(roomId);
    const covered = await this.unreviewedFor(room).catch(() => null);
    if (covered === null) throw new HubError(409, 'review_unknown', "The hub could not read this room's folder, so it cannot tell which Grok Bot commits it contains. Nothing was recorded");
    if (!covered.length) throw new HubError(409, 'no_review_needed', "This room's folder contains no Grok Bot code waiting for a review");
    const commits = new Set(covered.map((u) => u.commit));
    this.saveUnreviewed(this.unreviewed().filter((u) => !commits.has(u.commit)));
    const at = nowIso();
    for (const u of covered) s?.reviews.push({ roomId, agentId, branch: u.branch, commit: u.commit, summary, at });
    for (const other of this.afkRunning.values()) {
      other.pendingReviews = other.pendingReviews.filter((p) => !commits.has(p.commit));
      if (other !== s) this.saveAfk(other);
    }
    if (s) this.saveAfk(s);
    this.postSystem(
      roomId,
      `${cap(this.sysName(a.id))} recorded a review of ${covered.length === 1 ? 'the Grok Bot commit' : `${covered.length} Grok Bot commits`} in this room's folder (${covered.map((u) => u.commit.slice(0, 12)).join(', ')}). ${s ? "The session's allowed commands apply" : "Codex's write access applies"} again from the next turn wherever no other unreviewed Grok Bot commit remains.`,
    );
    return { ok: true, commits: [...commits] };
  }

  /** DELETE /api/rooms/:id/lessons. */
  deleteLessons(roomId: string): void {
    this.mustRoom(roomId);
    for (const id of this.store.deleteLessons(roomId)) this.emitEvent({ type: 'note.deleted', roomId, noteId: id }, roomId);
  }

  /** During a session, an agent may have up to 10 pending approvals across its rooms; over that, the request is held for the report. */
  private approvalSlot(agentId: string, roomId: string, title: string): void {
    const s = this.afkFor(roomId);
    const pending = this.store.listApprovals('pending').filter((a) => a.agentId === agentId);
    if (!s) {
      if (pending.some((a) => a.roomId === roomId))
        throw new HubError(409, 'approval_pending', 'You already have a request waiting for the owner in this room. Wait for the decision');
      return;
    }
    const rooms = this.afkRooms(s);
    if (pending.filter((a) => rooms.includes(a.roomId)).length >= MAX_AFK_PENDING) {
      s.held.push({ agentId, roomId, title, at: nowIso() });
      this.saveAfk(s);
      throw new HubError(409, 'approval_limit', `You already have ${MAX_AFK_PENDING} requests waiting for the owner in this session. This one is listed in the report; carry on with other work`);
    }
  }

  // Turn tokens and approvals ------------------------------------------------------------------

  /** Where local agents reach the hub's MCP tools, once the server listens. */
  setMcpUrl(url: string): void {
    this.mcpUrl = url;
  }

  /** A random token that lets an agent use the MCP tools as itself, for one turn. */
  issueTurnToken(agentId: string, roomId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.turnCallers.set(token, { agentId, roomId });
    return token;
  }

  revokeTurnToken(token: string): void {
    this.turnCallers.delete(token);
  }

  /** The agent a turn token belongs to, while its turn runs. */
  turnCaller(token: string | null): Caller | null {
    if (!token) return null;
    const c = this.turnCallers.get(token);
    return c ? { kind: 'agent', ...c } : null;
  }

  private emitApproval(a: Approval): void {
    this.emitEvent({ type: 'approval.updated', approval: a }, a.roomId);
  }

  /** Marks matching pending approvals expired. */
  private expireApprovals(pred: (a: Approval) => boolean, reason: string): void {
    for (const a of this.store.listApprovals('pending')) {
      if (!pred(a)) continue;
      if (this.store.decideApproval(a.id, 'expired', reason, nowIso())) this.emitApproval(this.store.getApproval(a.id)!);
    }
  }

  /** Approvals older than 7 days expire. */
  expireOldApprovals(now = Date.now()): void {
    this.expireApprovals((a) => now - Date.parse(a.createdAt) >= APPROVAL_TTL_MS, 'Not decided within 7 days');
  }

  /**
   * An agent asks the owner to approve publishing. One pending approval per agent per room.
   * Asking ends the matter for that turn; the agent gets a turn after the decision.
   */
  requestApproval(
    agentId: string,
    roomId: string,
    body: { title: unknown; details: unknown },
    push: Approval['push'] = null,
    pushUrl: string | null = null,
    /** An AFK session's standing approval that approves this request at once. */
    standing: string | null = null,
  ): Approval {
    const room = this.mustRoom(roomId);
    const agent = this.record(agentId);
    if (!agent || !room.agentIds.includes(agentId)) throw new HubError(400, 'invalid_agent', `${agentId} is not in this room`);
    const title = str(body.title, 'title', { max: 200 }).trim();
    const details = typeof body.details === 'string' ? body.details : str(body.details, 'details');
    if (details.length > 20_000) throw new HubError(400, 'invalid_request', 'details is too long (at most 20,000 characters)');
    this.expireOldApprovals();
    if (!standing) this.approvalSlot(agentId, roomId, title);
    const created = nowIso();
    const a: Approval = standing
      ? { id: newId('apr'), roomId, agentId, title, details, push, status: push ? 'pushing' : 'approved', note: `Approved in advance by the AFK session's standing approval ${standing}`, createdAt: created, decidedAt: created, standing: false, coveredBy: standing }
      : { id: newId('apr'), roomId, agentId, title, details, push, status: 'pending', note: null, createdAt: created, decidedAt: null, standing: false, coveredBy: null };
    this.store.insertApproval(a, pushUrl);
    this.emitApproval(a);
    if (standing) return a;
    // The title is the agent's own text, so it stays out of the system message.
    this.postSystem(roomId, `${cap(this.sysName(agent.id))} asked the owner for an approval. The request is in the Approvals list.`);
    return a;
  }

  /** Removes a request whose reply was never accepted, as if it had expired. */
  withdrawApproval(id: string): void {
    this.expireApprovals((a) => a.id === id, 'The reply with this request was not accepted');
  }

  listApprovals(status: unknown): Approval[] {
    this.expireOldApprovals();
    if (status !== null && status !== undefined && !['pending', 'pushing', 'approved', 'rejected', 'expired', 'failed'].includes(status as string))
      throw new HubError(400, 'invalid_request', 'status must be pending, pushing, approved, rejected, expired or failed');
    return this.store.listApprovals((status as ApprovalStatus | null) ?? null);
  }

  getApproval(id: string): Approval {
    const a = this.store.getApproval(id);
    if (!a) throw new HubError(404, 'unknown_approval', 'No approval with that id');
    return a;
  }

  /** The hub's own diff for a push approval; set by the team sharing code. */
  pushDiff: ((a: Approval) => Promise<ApprovalDiff>) | null = null;

  async approvalDiff(id: string): Promise<ApprovalDiff> {
    const a = this.getApproval(id);
    if (!a.push || !this.pushDiff) throw new HubError(404, 'no_diff', 'This approval has no push, so there is no diff');
    return this.pushDiff(a);
  }

  /** Runs an approved push; set by the team sharing code. Throws with a plain reason on failure. */
  pushApproved: ((a: Approval) => Promise<void>) | null = null;

  /** The owner decides, from a signed-in browser session only. Each approval is decided once. */
  async decideApproval(id: string, body: Record<string, unknown>): Promise<Approval> {
    this.expireOldApprovals();
    const a = this.getApproval(id);
    const decision = body.decision;
    if (decision !== 'approve' && decision !== 'reject') throw new HubError(400, 'invalid_request', "decision must be 'approve' or 'reject'");
    let note: string | null = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== 'string' || body.note.length > 2000) throw new HubError(400, 'invalid_request', 'note must be text of at most 2,000 characters');
      note = body.note.trim() || null;
    }
    if (a.status !== 'pending') throw new HubError(409, 'already_decided', `This approval is already ${a.status}`);
    // A push stays `pushing` until the hub has confirmed it reached the remote, or it failed.
    const status: ApprovalStatus = decision === 'reject' ? 'rejected' : a.push ? 'pushing' : 'approved';
    if (!this.store.decideApproval(id, status, note, nowIso())) throw new HubError(409, 'already_decided', 'This approval was already decided');
    let outcome = this.store.getApproval(id)!;
    this.emitApproval(outcome);
    let failure: string | null = null;
    let unconfirmed = false;
    if (status === 'pushing') {
      try {
        if (!this.pushApproved) throw new Error('The hub cannot push from here');
        await this.pushApproved(outcome);
        this.store.setApprovalStatus(id, 'approved', note);
        outcome = this.store.getApproval(id)!;
        this.emitApproval(outcome);
      } catch (err) {
        failure = (err as Error).message || 'The push failed';
        unconfirmed = err instanceof PushUnconfirmedError;
        const label = unconfirmed ? 'Push not confirmed' : 'Push failed';
        this.store.setApprovalStatus(id, 'failed', note ? `${note}\n\n${label}: ${failure}` : `${label}: ${failure}`);
        outcome = this.store.getApproval(id)!;
        this.emitApproval(outcome);
      }
    }
    this.afterDecision(outcome, failure, unconfirmed);
    return outcome;
  }

  /** Tells the agent the result in its room and gives it a turn there. */
  private afterDecision(a: Approval, failure: string | null, unconfirmed = false): void {
    const room = this.store.getRoom(a.roomId);
    if (!room) return;
    const verb = a.status === 'approved' || a.status === 'failed' ? 'approved' : 'rejected';
    const tail = a.status !== 'failed' ? '' : unconfirmed ? ', but the hub could not confirm whether the push reached the remote' : ', but the push failed';
    const lines = [`The owner ${verb} request ${a.id} from ${this.sysName(a.agentId)}${tail}.`];
    if (a.push && a.status === 'approved') lines.push(`The hub pushed commit ${a.push.commit} to the branch of team ${a.roomId}.`);
    if (failure) lines.push(`Reason: ${failure}`);
    if (a.note && !failure) lines.push(`The owner's note: ${a.note}`);
    const msg = this.postSystem(room.id, lines.join(' '));
    if (room.agentIds.includes(a.agentId) && !room.paused) this.enqueue(room.id, [{ agentId: a.agentId, triggerId: msg.id }]);
  }

  // Notices ------------------------------------------------------------------------------------

  private noticeSeq = -1;
  private noticeTimer: NodeJS.Timeout | null = null;

  /** Records a notice and sends it on the app-wide socket. */
  addNotice(kind: Notice['kind'], text: string): Notice {
    const n: Notice = { id: newId('ntc'), kind, text, createdAt: nowIso() };
    this.store.insertNotice(n);
    this.pollNotices();
    return n;
  }

  listNotices(): Notice[] {
    return this.store.listNotices(50);
  }

  /**
   * Sends notices not yet sent, including those written to the database by the server's own
   * commands (`npm run sign-in-link`, `npm run owner-key`) while the hub runs.
   */
  pollNotices(): void {
    if (this.noticeSeq < 0) return;
    for (const { seq, notice } of this.store.noticesAfter(this.noticeSeq)) {
      this.noticeSeq = seq;
      this.emitEvent({ type: 'notice', notice }, null);
    }
  }

  /** Starts watching for notices from the commands. */
  watchNotices(intervalMs = 2000): void {
    this.noticeSeq = this.store.lastNoticeSeq();
    this.noticeTimer = setInterval(() => this.pollNotices(), intervalMs);
    this.noticeTimer.unref();
  }

  // Agents -------------------------------------------------------------------------------------

  private visibleAgents(): AgentRecord[] {
    return this.store.listAgents().filter((a) => this.mockAgents || a.provider !== 'mock');
  }

  private record(id: string): AgentRecord | null {
    const a = this.store.getAgent(id);
    if (!a || (a.provider === 'mock' && !this.mockAgents)) return null;
    return a;
  }

  /** Why an agent cannot run now, or null if it can. */
  private unavailableReason(a: AgentRecord): string | null {
    if (a.provider === 'grokbot') {
      const ks = this.keyState.get(a.id);
      if (ks?.error) return ks.error;
      if (!ks?.has) return 'No webhook key is stored for this Grok Bot. Edit the agent and enter its key';
      if (!this.gatewayEnabled) return this.gatewayOffReason;
      return null;
    }
    const fail = this.authFailures.get(a.provider);
    if (fail && fail.until > Date.now()) return fail.reason;
    const d = this.detections.get(a.provider);
    if (!this.drivers[a.provider]) return `No adapter for ${a.provider}`;
    if (!d) return 'Still checking whether this agent is installed';
    return d.available ? null : d.reason ?? 'Not available';
  }

  /** Why an agent cannot run, in the hub's own words (the full reason may quote a CLI). */
  private unavailableCategory(a: AgentRecord): string {
    if (a.provider === 'grokbot') {
      const ks = this.keyState.get(a.id);
      if (ks?.error) return 'its webhook key could not be read';
      if (!ks?.has) return 'no webhook key is stored for it';
      if (!this.gatewayEnabled) return 'the Grok Bot gateway is off';
      return 'it is not available';
    }
    const fail = this.authFailures.get(a.provider);
    if (fail && fail.until > Date.now()) return 'its sign-in failed recently';
    const d = this.detections.get(a.provider);
    if (!this.drivers[a.provider]) return 'the hub has no adapter for it';
    if (!d) return 'the hub is still checking whether it is installed';
    return 'its CLI is not installed or not signed in';
  }

  /**
   * An agent's name for a system message. Owner-made agents are named by the owner; a helper's
   * name was chosen by whoever started its team, possibly an agent, so it is quoted and labelled.
   */
  private sysName(agentId: string): string {
    const a = this.record(agentId);
    if (!a) return agentId;
    return a.teamRoomId ? `the helper named “${a.name.replace(/[“”"]/g, "'")}”` : a.name;
  }

  toAgent(a: AgentRecord): Agent {
    const reason = this.unavailableReason(a);
    const rooms = [...(this.busy.get(a.id) ?? [])];
    let webhookHost: string | null = null;
    if (a.provider === 'grokbot' && a.webhookUrl) {
      try {
        webhookHost = new URL(a.webhookUrl).host;
      } catch {
        webhookHost = null;
      }
    }
    return {
      id: a.id,
      name: a.name,
      provider: a.provider,
      model: a.model,
      status: reason ? 'unavailable' : rooms.length ? 'busy' : 'ready',
      busyRoomIds: rooms,
      statusReason: reason,
      instructions: a.instructions,
      webhookHost,
      hasWebhookKey: a.provider === 'grokbot' ? this.keyState.get(a.id)?.has === true : false,
      teamRoomId: a.teamRoomId,
    };
  }

  listAgents(): Agent[] {
    return this.visibleAgents().map((a) => this.toAgent(a));
  }

  getAgent(id: string): Agent | null {
    const a = this.record(id);
    return a ? this.toAgent(a) : null;
  }

  private emitAgent(id: string): void {
    const a = this.record(id);
    if (a) this.emitEvent({ type: 'agent.updated', agent: this.toAgent(a) }, null);
  }

  private async refreshKeyState(id: string): Promise<void> {
    try {
      const key = await this.secrets.get(id);
      this.keyState.set(id, { has: !!key, error: null });
    } catch (err) {
      this.keyState.set(id, { has: false, error: `The credential store is not available: ${(err as Error).message}` });
    }
  }

  /** null, empty or blank means the provider default, stored as null. */
  private modelField(v: unknown): string | null {
    if (v == null) return null;
    if (typeof v !== 'string') throw new HubError(400, 'invalid_request', 'model must be a string or null');
    if (!v.trim()) return null;
    if (v.length > 200) throw new HubError(400, 'invalid_request', 'model is too long');
    return v.trim();
  }

  private makeAgentId(name: string, provider: Provider): string {
    const base = slugify(name) || provider;
    const taken = (id: string) => id === 'all' || this.reservedAgentIds.has(id) || this.store.agentIdUsed(id);
    if (!taken(base)) return base;
    for (let n = 2; ; n++) {
      const id = `${base}-${n}`;
      if (!taken(id)) return id;
    }
  }

  /** Checks a Grok Bot webhook URL with the rules for one typed by hand. */
  checkGrokBotWebhook(v: unknown): Promise<string> {
    return this.validWebhookUrl(v);
  }

  private async validWebhookUrl(v: unknown): Promise<string> {
    if (typeof v !== 'string' || !v.trim()) throw new HubError(400, 'invalid_webhook', 'webhookUrl is required for a Grok Bot');
    const problem = await checkWebhookUrl(v.trim(), this.allowUnsafeWebhooks);
    if (problem) throw new HubError(400, 'invalid_webhook', problem);
    return v.trim();
  }

  /**
   * Creates an agent. `{ provider }` alone (claude, gpt or gemini) uses the defaults and returns the
   * owner's existing agent of that provider instead, if there is one (created: false);
   * `another: true` always adds one.
   */
  async createAgent(body: Record<string, unknown>): Promise<Agent> {
    return (await this.createAgentFull(body)).agent;
  }

  async createAgentFull(body: Record<string, unknown>): Promise<{ agent: Agent; created: boolean }> {
    refuseApiKey(body);
    if (body.another !== undefined && typeof body.another !== 'boolean') throw new HubError(400, 'invalid_request', 'another must be true or false');
    const opt = OPTION_PROVIDERS.find((o) => o.provider === body.provider);
    const providerOnly = !!opt && Object.keys(body).every((k) => k === 'provider' || k === 'another');
    if (providerOnly) {
      if (body.another !== true) {
        const existing = this.store.listAgents().find((a) => a.provider === opt.provider && !a.teamRoomId);
        if (existing) return { agent: this.getAgent(existing.id)!, created: false };
      }
      body = { provider: opt.provider, name: opt.name };
    } else if (body.another !== undefined) {
      const { another: _a, ...rest } = body;
      body = rest;
    }
    return { agent: await this.createAgentFromFields(body), created: true };
  }

  private async createAgentFromFields(body: Record<string, unknown>): Promise<Agent> {
    const name = nameField(body.name);
    const provider = body.provider as Provider;
    if (!PROVIDERS.includes(provider) || (provider === 'mock' && !this.mockAgents))
      throw new HubError(400, 'invalid_provider', 'provider must be one of claude, gemini, grok, grokbot or gpt');
    const model = this.modelField(body.model);
    const instructions = body.instructions == null ? '' : str(body.instructions, 'instructions', { allowEmpty: true, max: 20_000 });
    let webhookUrl: string | null = null;
    let key: string | null = null;
    if (provider === 'grokbot') {
      webhookUrl = await this.validWebhookUrl(body.webhookUrl);
      if (typeof body.webhookKey !== 'string' || !body.webhookKey.trim())
        throw new HubError(400, 'invalid_webhook', 'webhookKey is required for a Grok Bot');
      key = body.webhookKey.trim();
    } else if (body.webhookUrl != null || body.webhookKey != null) {
      throw new HubError(400, 'invalid_webhook', 'webhookUrl and webhookKey are only for Grok Bots');
    }
    const id = this.makeAgentId(name, provider);
    // Held while the key is saved, so an agent added at the same moment gets another id.
    this.reservedAgentIds.add(id);
    try {
      if (key) {
        try {
          await this.secrets.set(id, key);
        } catch (err) {
          throw new HubError(503, 'credential_store_unavailable', (err as Error).message);
        }
        this.keyState.set(id, { has: true, error: null });
      }
      this.store.insertAgent({ id, name, provider, model, instructions, webhookUrl, teamRoomId: null, createdAt: nowIso() });
    } finally {
      this.reservedAgentIds.delete(id);
    }
    this.emitAgent(id);
    this.emitOptionsIfChanged();
    return this.getAgent(id)!;
  }

  async updateAgent(id: string, body: Record<string, unknown>): Promise<Agent> {
    refuseApiKey(body);
    const a = this.record(id);
    if (!a) throw new HubError(404, 'not_found', 'No such agent');
    if (a.provider === 'mock') throw new HubError(409, 'builtin_agent', 'Mock agents cannot be edited');
    const next = { ...a };
    if (body.name !== undefined) next.name = nameField(body.name);
    if (body.model !== undefined) next.model = this.modelField(body.model);
    if (body.instructions !== undefined) next.instructions = str(body.instructions, 'instructions', { allowEmpty: true, max: 20_000 });
    let key: string | null = null;
    if (body.webhookUrl !== undefined || body.webhookKey !== undefined) {
      if (a.provider !== 'grokbot') throw new HubError(400, 'invalid_webhook', 'webhookUrl and webhookKey are only for Grok Bots');
      if (body.webhookUrl !== undefined) next.webhookUrl = await this.validWebhookUrl(body.webhookUrl);
      if (body.webhookKey !== undefined) {
        if (typeof body.webhookKey !== 'string' || !body.webhookKey.trim())
          throw new HubError(400, 'invalid_webhook', 'webhookKey cannot be empty');
        key = body.webhookKey.trim();
      }
    }
    if (key) {
      try {
        await this.secrets.set(id, key);
      } catch (err) {
        throw new HubError(503, 'credential_store_unavailable', (err as Error).message);
      }
      this.keyState.set(id, { has: true, error: null });
    }
    this.store.updateAgent(next);
    this.emitAgent(id);
    return this.getAgent(id)!;
  }

  async deleteAgent(id: string): Promise<void> {
    const a = this.record(id);
    if (!a) throw new HubError(404, 'not_found', 'No such agent');
    if (a.provider === 'mock' && !a.teamRoomId) throw new HubError(409, 'builtin_agent', 'Mock agents cannot be deleted');
    // An AFK session it leads cannot finish without it: it ends as stopped, as if the owner had
    // stopped it (its turns are cancelled and its teams stop), and the report says why.
    for (const sess of [...this.afkRunning.values()]) {
      if (sess.status !== 'running' || sess.leadId !== id) continue;
      await this.endAfk(sess, 'stopped', `The owner deleted its lead, ${this.sysName(id)}, so the session could not go on.`, true);
    }
    // A team it leads cannot finish without it: stop the team (its work stays) and tell the parent room.
    for (const r of this.store.listRooms()) {
      if (!r.team || teamEnded(r) || this.store.getTeamInternal(r.id)?.leadId !== id) continue;
      this.setTeam(r.id, { status: 'stopped' });
      this.expireApprovals((x) => x.roomId === r.id, 'The team was stopped');
      const rt = this.runtimes.get(r.id);
      if (rt) {
        this.dropQueued(rt, () => true, 'The team was stopped');
        rt.running?.abort.abort();
      }
      this.postSystem(r.team.parentRoomId, `Team ${r.id} was stopped because its lead @${a.id} was deleted. Its work is kept.`);
      this.activateTeams();
    }
    // Its pending approvals can no longer be acted on.
    this.expireApprovals((x) => x.agentId === id, 'The agent was deleted');
    // Stop its turns and drop its queued turns everywhere.
    for (const [roomId, rt] of this.runtimes) {
      this.dropQueued(rt, (q) => q.agentId === id, 'The agent was deleted');
      if (rt.running?.agentId === id) rt.running.abort.abort();
      void roomId;
    }
    for (const room of this.store.listRooms()) {
      if (room.agentIds.includes(id)) {
        this.store.updateRoom(room.id, { agentIds: room.agentIds.filter((x) => x !== id) });
        this.emitRoom(room.id);
      }
      for (const t of this.store.listTasks(room.id)) {
        if (t.assigneeId === id) {
          const nt = { ...t, assigneeId: null };
          this.store.updateTask(nt);
          this.emitEvent({ type: 'task.updated', task: nt }, room.id);
        }
      }
    }
    this.drivers[a.provider]?.forgetAgent?.(id);
    if (a.provider === 'grokbot') {
      try {
        await this.secrets.delete(id);
      } catch {
        // The agent is deleted either way; a leftover key cannot be used without its agent.
      }
      this.keyState.delete(id);
    }
    this.store.deleteAgent(id);
    this.busy.delete(id);
    this.emitEvent({ type: 'agent.deleted', agentId: id }, null);
    this.emitOptionsIfChanged();
  }

  // Rooms --------------------------------------------------------------------------------------

  listRooms(): Room[] {
    return this.store.listRooms();
  }

  getRoom(id: string): Room | null {
    return this.store.getRoom(id);
  }

  private mustRoom(id: string): Room {
    const r = this.store.getRoom(id);
    if (!r) throw new HubError(404, 'not_found', 'No such room');
    return r;
  }

  private emitRoom(id: string): void {
    const r = this.store.getRoom(id);
    if (!r) return;
    this.emitEvent({ type: 'room.updated', room: r }, id);
    this.roomChanged(id);
  }

  private agentIdsField(v: unknown, roomId: string | null = null): string[] {
    if (!Array.isArray(v) || v.length === 0) throw new HubError(400, 'invalid_agent', 'agentIds needs at least one agent');
    const out: string[] = [];
    for (const id of v) {
      if (typeof id !== 'string' || !this.record(id)) throw new HubError(400, 'invalid_agent', `Unknown agent: ${String(id)}`);
      const team = this.record(id)!.teamRoomId;
      if (team && team !== roomId) throw new HubError(400, 'invalid_agent', `${id} is a helper that works only in its own team's room`);
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  private accessField(v: unknown): Access {
    if (v !== 'read' && v !== 'edit') throw new HubError(400, 'invalid_request', "access must be 'read' or 'edit'");
    return v;
  }

  /** Whether agents may ask the owner to run commands. 'ask' needs that feature (slice 2A). */
  private commandsField(v: unknown): Room['commands'] {
    if (v === undefined || v === 'off') return 'off';
    if (v !== 'ask') throw new HubError(400, 'invalid_request', "commands must be 'off' or 'ask'");
    if (!this.features.some((f) => f.offersCommands)) throw new HubError(400, 'not_available', 'Commands with approval are not available in this version of the hub');
    return 'ask';
  }

  private recallField(v: unknown): boolean {
    if (typeof v !== 'boolean') throw new HubError(400, 'invalid_request', 'recall must be true or false');
    return v;
  }

  /** Remembers that a room has had a Grok Bot (kept for reference; recall checks the room now). */
  private noteGrokBots(roomId: string, agentIds: string[]): void {
    if (agentIds.some((a) => this.record(a)?.provider === 'grokbot')) this.store.markHadGrokBot(roomId);
  }

  /** Rooms with recall on and a Grok Bot in them right now. Removing the last bot stops recall at once. */
  private recallable(): Room[] {
    return this.store
      .listRooms()
      .filter((r) => r.recall && r.agentIds.some((a) => { const rec = this.record(a); return !!rec && rec.provider === 'grokbot'; }));
  }

  /** Rooms a Grok Bot may look up with recall. */
  recallRooms(): { id: string; name: string }[] {
    return this.recallable().map((r) => ({ id: r.id, name: r.name }));
  }

  /**
   * Latest messages of a recall room, found by id or name. A room with recall off, or with no
   * Grok Bot in it now, gives the same error as one that does not exist.
   */
  recallMessages(ref: string, limit: number): Message[] {
    const rooms = this.recallable();
    let matches = rooms.filter((r) => r.id === ref);
    if (!matches.length) matches = rooms.filter((r) => r.name.trim().toLowerCase() === ref.trim().toLowerCase());
    if (!matches.length) throw new HubError(404, 'unknown_room', 'No room with that name or id can be recalled');
    if (matches.length > 1) throw new HubError(409, 'ambiguous_room', 'Several rooms have that name. Call recall without room to list them, then use the id');
    this.noteRecall([matches[0]!]);
    const msgs = this.store.listMessages(matches[0]!.id, null, limit + 5) ?? [];
    return msgs.filter((m) => !(m.status === 'streaming' && !this.liveText.get(m.id))).map((m) => this.withLive(m)).slice(-limit);
  }

  roomFolder(room: Room): string {
    // While an AFK session runs, the room works in the session's worktree.
    const afk = room.team ? null : this.afkRunning.get(room.id);
    if (afk) return afk.worktreePath;
    if (room.team) {
      const wt = this.store.getTeamInternal(room.id)?.worktreePath;
      if (wt) return wt;
    }
    return room.projectPath ?? path.join(this.dataDir, 'rooms', room.id);
  }

  createRoom(body: Record<string, unknown>): Room {
    const name = roomNameField(body.name);
    const agentIds = this.agentIdsField(body.agentIds);
    const projectPath = body.projectPath == null || body.projectPath === '' ? null : validateProjectPath(body.projectPath);
    const access = body.access === undefined ? 'read' : this.accessField(body.access);
    const recall = body.recall === undefined ? true : this.recallField(body.recall);
    const shareToGitHub = body.shareToGitHub === undefined ? false : boolField(body.shareToGitHub, 'shareToGitHub');
    const webAccess = body.webAccess === undefined ? true : boolField(body.webAccess, 'webAccess');
    const room: Room = {
      id: newId('room'),
      name,
      projectPath,
      agentIds,
      paused: false,
      createdAt: nowIso(),
      access,
      recall,
      shareToGitHub,
      webAccess,
      commands: this.commandsField(body.commands),
      team: null,
    };
    if (!projectPath) mkdirSync(this.roomFolder(room), { recursive: true });
    this.store.insertRoom(room);
    this.noteGrokBots(room.id, agentIds);
    this.emitEvent({ type: 'room.updated', room }, room.id);
    return room;
  }

  updateRoom(id: string, body: Record<string, unknown>): Room {
    const room = this.mustRoom(id);
    const fields: { name?: string; agentIds?: string[]; access?: Access; recall?: boolean; shareToGitHub?: boolean; webAccess?: boolean; commands?: Room['commands'] } = {};
    if (body.name !== undefined) fields.name = roomNameField(body.name);
    if (body.agentIds !== undefined) fields.agentIds = this.agentIdsField(body.agentIds, id);
    if (body.shareToGitHub !== undefined) fields.shareToGitHub = boolField(body.shareToGitHub, 'shareToGitHub');
    if (body.webAccess !== undefined) fields.webAccess = boolField(body.webAccess, 'webAccess');
    if (body.commands !== undefined) fields.commands = this.commandsField(body.commands);
    if (body.access !== undefined) fields.access = this.accessField(body.access);
    if (body.recall !== undefined) fields.recall = this.recallField(body.recall);
    if (fields.agentIds) {
      this.noteGrokBots(id, fields.agentIds);
      const removed = room.agentIds.filter((a) => !fields.agentIds!.includes(a));
      const rt = this.runtimes.get(id);
      if (rt && removed.length) {
        this.dropQueued(rt, (q) => removed.includes(q.agentId), 'The agent was removed from the room');
        if (rt.running && removed.includes(rt.running.agentId)) rt.running.abort.abort();
      }
    }
    this.store.updateRoom(id, fields);
    this.emitRoom(id);
    return this.mustRoom(id);
  }

  async deleteRoom(id: string): Promise<void> {
    const room = this.mustRoom(id);
    // A parent takes its team rooms with it. Refuse if any worktree has uncommitted work.
    const teams = this.store.listRooms().filter((r) => r.team?.parentRoomId === id);
    for (const r of [room, ...teams]) {
      const internal = r.team ? this.store.getTeamInternal(r.id) : null;
      const wt = internal?.worktreePath;
      if (!internal || !wt || !existsSync(wt)) continue;
      const git = await this.teamGit(r, internal).catch(() => null);
      const st = git ? await getTeamWorktreeStatus(git).catch(() => null) : null;
      if (st && !st.clean)
        throw new HubError(409, 'uncommitted_changes', `Team "${r.name}" has uncommitted changes in its worktree ${wt}. Commit or remove them first; nothing was deleted`);
    }
    // The session ends first, while its teams still exist, so the report lists their cancelled turns.
    const afk = this.afkRunning.get(id);
    if (afk) await this.endAfk(afk, 'stopped', 'The owner deleted the room.', true);
    for (const t of teams) await this.deleteRoom(t.id);
    if (room.team) await this.removeTeamParts(room);
    this.stopRoom(id);
    this.runtimes.delete(id);
    this.store.deleteRoom(id);
    await this.eachFeature('roomDeleted', (f) => f.roomDeleted?.(id));
    if (!room.projectPath) {
      try {
        rmSync(this.roomFolder(room), { recursive: true, force: true });
      } catch {
        // A process may still hold a file; the folder is harmless.
      }
    }
    this.emitEvent({ type: 'room.deleted', roomId: id }, id);
  }

  // Messages -----------------------------------------------------------------------------------

  private withLive(m: Message): Message {
    const live = this.liveText.get(m.id);
    return live !== undefined ? { ...m, text: live } : m;
  }

  listMessages(roomId: string, before: string | null, limit: number): Message[] {
    this.mustRoom(roomId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HubError(400, 'invalid_request', 'limit must be 1 to 200');
    const msgs = this.store.listMessages(roomId, before, limit);
    if (!msgs) throw new HubError(400, 'invalid_cursor', 'before is not a message in this room');
    return msgs.map((m) => this.withLive(m));
  }

  getMessage(id: string): Message | null {
    const m = this.store.getMessage(id);
    return m ? this.withLive(m) : null;
  }

  private insert(roomId: string, author: Author, text: string, replyTo: string | null, status: Message['status'] = 'complete', error: string | null = null, attach?: (messageId: string) => void): Message {
    const m: Message = { id: newId('msg'), roomId, author, text, status, error, replyTo, createdAt: nowIso(), files: [] };
    this.store.insertMessage(m);
    attach?.(m.id);
    m.files = this.store.filesOf(m.id);
    this.emitEvent({ type: 'message.created', message: m }, roomId);
    return m;
  }

  /**
   * With web research off, only agents whose CLI the hub can tell to turn its web tools off may
   * reply: Claude and ChatGPT. Gemini, Grok and Grok Bots fail the turn with this reason.
   */
  private webAccessProblem(room: Room, agent: AgentRecord): string | null {
    if (room.webAccess || WEB_SWITCH_PROVIDERS.has(agent.provider)) return null;
    return `Web research is off in this room, and the hub cannot turn off ${agent.name}'s own web search, so it does not reply here. Turn web research on in the room's settings, or use Claude or ChatGPT.`;
  }

  postSystem(roomId: string, text: string): Message {
    return this.insert(roomId, { kind: 'system', id: null, name: 'System' }, text, null);
  }

  private replyToField(roomId: string, v: unknown): string | null {
    if (v == null) return null;
    if (typeof v !== 'string') throw new HubError(400, 'invalid_request', 'replyTo must be a message id');
    const m = this.store.getMessage(v);
    if (!m || m.roomId !== roomId) throw new HubError(400, 'invalid_request', 'replyTo is not a message in this room');
    return v;
  }

  /** A message from the owner, through REST. Resets the turn count and clears the pause. */
  postUserMessage(roomId: string, body: Record<string, unknown>): Message {
    const room = this.mustRoom(roomId);
    const extras = this.features.map((f) => f.userMessage?.(roomId, body)).filter((x) => !!x);
    const text = str(body.text, 'text', { allowEmpty: extras.some((x) => x.allowEmptyText) });
    const replyTo = this.replyToField(roomId, body.replyTo);
    this.store.setStreak(roomId, 0);
    this.store.setTeamsSinceOwner(roomId, 0);
    if (room.paused) {
      this.store.updateRoom(roomId, { paused: false });
      this.emitRoom(roomId);
    }
    // A paused team continues now, or waits its turn if the running teams are full.
    let waitForSlot = false;
    if (room.team?.status === 'paused') {
      const working = this.store.listRooms().filter((r) => r.team?.status === 'working').length;
      waitForSlot = working >= this.maxActiveTeams;
      this.setTeam(roomId, { status: waitForSlot ? 'waiting' : 'working' });
    }
    const msg = this.insert(roomId, { kind: 'user', id: null, name: 'You' }, text, replyTo, 'complete', null, (id) => {
      for (const x of extras) x.attach?.(id);
    });
    if (waitForSlot) {
      const internal = this.store.getTeamInternal(roomId);
      if (internal) this.store.setTeamInternal({ ...internal, resumeMessageId: msg.id });
      this.postSystem(roomId, `${this.maxActiveTeams} teams are running. This team continues, starting with your message, when one of them pauses or ends.`);
      return msg;
    }
    if (room.team && (room.team.status === 'finished' || room.team.status === 'stopped')) {
      this.postSystem(roomId, `This team has ${room.team.status} and cannot be restarted, so no agent replies here.`);
      return msg;
    }
    if (room.agentIds.length === 0) {
      this.postSystem(roomId, 'This room has no agents. Add an agent to the room to get a reply.');
      return msg;
    }
    const { targets, unknown } = resolveMentions(text, room.agentIds, null);
    this.reportUnknown(roomId, unknown);
    const hasMention = targets.length > 0 || unknown.length > 0;
    // During an AFK session the owner's message is guidance; without a mention it goes to the lead.
    const afk = this.afkRunning.get(roomId);
    const first = afk ? this.afkDriver(afk) ?? room.agentIds[0]! : room.agentIds[0]!;
    const queue = hasMention ? targets : [first];
    this.enqueue(roomId, queue.map((agentId) => ({ agentId, triggerId: msg.id })));
    return msg;
  }

  /** The room an agent caller may use; other rooms give the same error as unknown ones. */
  agentRoom(caller: Caller, roomId: unknown): string {
    if (caller.kind !== 'agent') return String(roomId);
    // Agents may leave it out or give the room's name; either means their own room.
    const own = this.store.getRoom(caller.roomId);
    const byName = typeof roomId === 'string' && !!own && roomId.trim().toLowerCase() === own.name.trim().toLowerCase();
    // It may also use the teams its room started.
    if (typeof roomId === 'string' && this.store.getRoom(roomId)?.team?.parentRoomId === caller.roomId) return roomId;
    if (roomId !== undefined && roomId !== null && roomId !== '' && roomId !== caller.roomId && !byName) throw new HubError(404, 'unknown_room', 'You can use only the room of your current turn');
    return caller.roomId;
  }

  taskRoom(taskId: string): string | null {
    return this.store.getTask(taskId)?.roomId ?? null;
  }

  /**
   * A message an agent posts with its MCP tools during its turn: it carries the agent's id and
   * name, and its mentions hand off like mentions in a reply.
   */
  postAgentToolMessage(agentId: string, roomId: string, body: Record<string, unknown>): Message {
    const room = this.mustRoom(roomId);
    const agent = this.record(agentId);
    if (!agent || !room.agentIds.includes(agentId)) throw new HubError(400, 'invalid_agent', `${agentId} is not in this room`);
    const text = str(body.text, 'text');
    const replyTo = this.replyToField(roomId, body.replyTo);
    const msg = this.insert(roomId, { kind: 'agent', id: agent.id, name: agent.name }, text, replyTo);
    if (!room.paused) {
      const { targets, unknown } = resolveMentions(text, room.agentIds, agent.id);
      this.reportUnknown(roomId, unknown);
      this.enqueue(roomId, targets.map((id) => ({ agentId: id, triggerId: msg.id })));
    }
    return msg;
  }

  /** A message from an MCP client. It can mention agents but does not count as the owner. */
  postMcpMessage(roomId: string, body: Record<string, unknown>, clientName: string): Message {
    const room = this.mustRoom(roomId);
    const text = str(body.text, 'text');
    const replyTo = this.replyToField(roomId, body.replyTo);
    const msg = this.insert(roomId, this.mcpAuthor(clientName), text, replyTo);
    if (!room.paused) {
      const { targets, unknown } = resolveMentions(text, room.agentIds, null);
      this.reportUnknown(roomId, unknown);
      this.enqueue(roomId, targets.map((agentId) => ({ agentId, triggerId: msg.id })));
    }
    return msg;
  }

  mcpAuthor(clientName: string): Author {
    const name = cleanClientName(clientName) || 'MCP client';
    return { kind: 'agent', id: null, name: `${name} (MCP)` };
  }

  /** A client-chosen name for a system message: one line, at most 60 characters, in quotation marks. */
  private quoteClientName(clientName: string): string {
    return `“${cleanClientName(clientName).replace(/[“”"]/g, "'") || 'MCP client'}”`;
  }

  /**
   * Posts a message for one agent and waits for its reply, up to timeoutSeconds.
   * On timeout returns the reply as it stands; the turn continues.
   */
  async askAgent(roomId: string, agentId: string, text: string, timeoutSeconds: number, clientName: string): Promise<Message> {
    const room = this.mustRoom(roomId);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600)
      throw new HubError(400, 'invalid_request', 'timeoutSeconds must be 1 to 600');
    if (room.paused) throw new HubError(409, 'room_paused', 'The room is paused. The owner must post a message to continue');
    if (!room.agentIds.includes(agentId)) throw new HubError(400, 'invalid_agent', `${agentId} is not in this room`);
    str(text, 'text');
    const msg = this.insert(roomId, this.mcpAuthor(clientName), text, null);
    const { targets, unknown } = resolveMentions(text, room.agentIds, null);
    this.reportUnknown(roomId, unknown);
    return new Promise<Message>((resolve, reject) => {
      let current: Message | null = null;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (current) resolve(this.getMessage(current.id) ?? current);
        else reject(new HubError(504, 'timeout', 'The agent has not started its reply yet. Read replies later with read_messages'));
      }, timeoutSeconds * 1000);
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const waiter: Waiter = {
        onStart: (m) => {
          current = m;
        },
        onEnd: (m) => done(() => resolve(m)),
        onCancel: (reason) => done(() => reject(new HubError(409, 'turn_cancelled', reason))),
      };
      const turns: QueuedTurn[] = [{ agentId, triggerId: msg.id, waiter }];
      for (const t of targets) if (t !== agentId) turns.push({ agentId: t, triggerId: msg.id });
      this.enqueue(roomId, turns);
    });
  }

  private reportUnknown(roomId: string, unknown: string[], fromAgent = false): void {
    if (!unknown.length) return;
    // Mentions in an agent's reply are the agent's text, so they are counted, not repeated.
    if (fromAgent)
      this.postSystem(roomId, `The last reply mentioned ${unknown.length === 1 ? 'a name that is' : `${unknown.length} names that are`} not in this room. No reply was started for ${unknown.length > 1 ? 'them' : 'it'}.`);
    else
      this.postSystem(roomId, `Not in this room: ${unknown.map((u) => '@' + u).join(', ')}. No reply was started for ${unknown.length > 1 ? 'them' : 'it'}.`);
  }

  // Turn-taking --------------------------------------------------------------------------------

  private runtime(roomId: string): RoomRuntime {
    let rt = this.runtimes.get(roomId);
    if (!rt) {
      rt = { queue: [], running: null };
      this.runtimes.set(roomId, rt);
    }
    return rt;
  }

  private dropQueued(rt: RoomRuntime, pred: (q: QueuedTurn) => boolean, reason: string): void {
    const keep: QueuedTurn[] = [];
    for (const q of rt.queue) {
      if (pred(q)) q.waiter?.onCancel(reason);
      else keep.push(q);
    }
    rt.queue = keep;
  }

  private enqueue(roomId: string, turns: QueuedTurn[]): void {
    if (!turns.length) return;
    const rt = this.runtime(roomId);
    rt.queue.push(...turns);
    this.pump(roomId);
  }

  /** Whether a turn is running or queued in the room. */
  isActive(roomId: string): boolean {
    const rt = this.runtimes.get(roomId);
    return !!rt && (!!rt.running || rt.queue.length > 0);
  }

  /** Stops the running turn and drops the queue. Pending approvals in the room expire. */
  stopRoom(roomId: string, opts: { expireApprovals?: boolean } = {}): void {
    const room = this.mustRoom(roomId);
    const byOwner = opts.expireApprovals ?? true; // false only at shutdown
    if (byOwner) {
      const afk = this.afkRunning.get(roomId);
      if (afk) this.endAfk(afk, 'stopped', 'The owner stopped the room.', true).catch((e: Error) => console.error(`AFK: ${e.message}`));
      this.expireApprovals((a) => a.roomId === roomId, 'The room was stopped');
      // Stopping a room stops the teams it started, and a team that has not finished stops for good.
      for (const t of this.store.listRooms()) if (t.team?.parentRoomId === roomId && !teamEnded(t)) this.stopRoom(t.id);
      if (room.team && !teamEnded(room)) {
        this.setTeam(roomId, { status: 'stopped' });
        this.postSystem(room.team.parentRoomId, `Team ${roomId} was stopped before it finished.`);
        this.activateTeams();
      }
    }
    this.cancelTurns(roomId, 'The room was stopped');
  }

  /** Drops a room's queued turns and cancels its running one. Grok Bot tokens expire with the turn. */
  private cancelTurns(roomId: string, reason: string): void {
    const rt = this.runtimes.get(roomId);
    if (!rt) return;
    this.dropQueued(rt, () => true, reason);
    if (rt.running) rt.running.cancelled = true;
    rt.running?.abort.abort();
  }

  private pump(roomId: string): void {
    const rt = this.runtimes.get(roomId);
    if (!rt || rt.running || rt.queue.length === 0) return;
    const room = this.store.getRoom(roomId);
    if (!room) {
      this.dropQueued(rt, () => true, 'The room was deleted');
      return;
    }
    if (room.paused) {
      this.dropQueued(rt, () => true, 'The room is paused');
      return;
    }
    if (room.team && room.team.status !== 'working') {
      this.dropQueued(rt, () => true, `The team is ${room.team.status}`);
      return;
    }
    if (room.team && this.store.getStreak(roomId) >= room.team.turnLimit) {
      // A team's own turn limit replaces the 8-turn pause.
      this.dropQueued(rt, () => true, 'The team reached its turn limit');
      this.store.updateRoom(roomId, { paused: true });
      this.setTeam(roomId, { status: 'paused' });
      this.postSystem(roomId, `Paused after ${room.team.turnLimit} agent turns, the team's limit. Post a message here to continue.`);
      const note = this.postSystem(room.team.parentRoomId, `Team ${roomId} paused after its turn limit, without finishing. Open it and post a message there to continue.`);
      // A paused team no longer counts toward the running teams, so a waiting one may start.
      this.activateTeams();
      this.afkTeamPaused(room.team.parentRoomId, note.id);
      return;
    }
    // Turns of an agent resting at its usage limit are dropped.
    const resting = rt.queue.filter((q) => this.afkResting(roomId, q.agentId));
    if (resting.length) {
      this.dropQueued(rt, (q) => resting.includes(q), 'The agent is resting at its usage limit');
      for (const id of new Set(resting.map((q) => q.agentId))) this.postSystem(roomId, `${cap(this.sysName(id))} is resting at its usage limit, so its turn was dropped.`);
      if (!rt.queue.length) return;
    }
    // The 8-turn pause does not apply in an AFK session's room.
    if (!room.team && !this.afkRunning.has(roomId) && this.store.getStreak(roomId) >= this.turnLimit) {
      this.dropQueued(rt, () => true, 'The room paused after too many agent turns in a row');
      this.store.updateRoom(roomId, { paused: true });
      this.emitRoom(roomId);
      this.postSystem(
        roomId,
        `Paused after ${this.turnLimit} agent turns in a row, to protect your usage. Send a message to continue.`,
      );
      return;
    }
    const next = rt.queue.shift()!;
    const running: RunningTurn = { agentId: next.agentId, abort: new AbortController(), messageId: null };
    rt.running = running;
    running.over = this.runTurn(room, next, running).finally(() => {
      if (rt.running === running) rt.running = null;
      this.turnEnded(roomId, running, 'stopped'); // unless sent: cancelled before it had a message
      this.pump(roomId);
    });
  }

  /** Tells the room and the app that a turn is over, once per turn. */
  private turnEnded(roomId: string, running: RunningTurn, status: TurnEnded['status']): void {
    if (running.endSent || this.shutDown || !this.store.getRoom(roomId)) return;
    running.endSent = true;
    this.emit('event', { type: 'turn.ended', roomId, agentId: running.agentId, messageId: running.messageId, status } satisfies TurnEnded, { roomId, appWide: true } satisfies EventScope);
  }

  private setBusy(agentId: string, roomId: string, on: boolean): void {
    let set = this.busy.get(agentId);
    if (!set) this.busy.set(agentId, (set = new Set()));
    if (on) set.add(roomId);
    else set.delete(roomId);
    this.emitAgent(agentId);
  }

  private async runTurn(room: Room, turn: QueuedTurn, running: RunningTurn): Promise<void> {
    const agent = this.record(turn.agentId);
    const trigger = this.store.getMessage(turn.triggerId);
    if (!agent || !trigger || !room.agentIds.includes(agent.id)) {
      turn.waiter?.onCancel('The agent is no longer in the room');
      return;
    }
    const cwd = this.roomFolder(room);
    const canEdit = room.access === 'edit' || !room.projectPath;
    // Locks: edit turns in the same or nested folders, and one turn per Grok Bot.
    const folders = room.access === 'edit' && room.projectPath ? [folderKey(cwd)] : [];
    const names = agent.provider === 'grokbot' ? [`bot:${agent.id}`] : [];
    let release: () => void;
    try {
      release = await this.locks.acquire(folders, names, running.abort.signal);
    } catch {
      turn.waiter?.onCancel('The room was stopped');
      return;
    }
    try {
      // The room may have changed while waiting.
      const current = this.store.getRoom(room.id);
      if (!current || !current.agentIds.includes(agent.id) || running.abort.signal.aborted) {
        turn.waiter?.onCancel('The turn was cancelled');
        return;
      }
      this.store.setStreak(room.id, this.store.getStreak(room.id) + 1);
      this.afkCountTurn(room.id, agent.id);
      const author: Author = { kind: 'agent', id: agent.id, name: agent.name };
      const unavailable = this.unavailableReason(agent);
      const webProblem = unavailable ? null : this.webAccessProblem(current, agent);
      const reason = unavailable ?? webProblem;
      if (reason) {
        const failed = this.insert(room.id, author, '', trigger.id, 'failed', reason);
        turn.waiter?.onStart(failed);
        this.addUsage(room.id, agent.id, { inputTokens: null, outputTokens: null });
        running.messageId = failed.id;
        this.turnEnded(room.id, running, 'failed');
        turn.waiter?.onEnd(failed);
        await this.afkAfterTurn(room.id, agent.id, turn, failed).catch((e: Error) => console.error(`AFK: ${e.message}`));
        // A working team is never left idle: the lead hears why the member could not answer.
        if (!turn.waiter && current.team?.status === 'working' && !current.paused) {
          const why = webProblem ? 'web research is off in this room and the hub cannot turn off its own web search' : this.unavailableCategory(agent);
          const note = this.postSystem(room.id, `${cap(this.sysName(agent.id))} could not answer: ${why}. The full reason is on its failed message.`);
          this.teamIdleCheck(room.id, agent.id, note.id, `Paused: the lead, ${this.sysName(agent.id)}, could not answer (${why}). Post a message here to continue.`);
        }
        return;
      }
      // AFK mode: the session this turn belongs to, its allowed commands and lessons.
      let afk: AfkInternal | null;
      let reviewHold: boolean;
      const folder = folderKey(cwd);
      for (;;) {
        // No turn starts while Grok Bot code is merged into its folder.
        const merging = [...this.merges].filter((m) => overlaps(m.folder, folder));
        if (merging.length) await Promise.race([Promise.all(merging.map((m) => m.over)), aborted(running.abort.signal)]);
        const seen = this.mergeCount;
        afk = this.afkFor(room.id);
        // Held if its worktree contains an unreviewed Grok Bot commit, or if the hub cannot tell.
        // In every room, not only during a session: the hold lasts until a review is recorded.
        reviewHold = await this.reviewHoldFor(current);
        // The hub may have shut down during that check (its database is then closed): start nothing.
        if (this.shutDown) return;
        if (running.abort.signal.aborted) break; // the agent is not started
        // A merge that began during the check may have brought code the check did not see.
        if (seen === this.mergeCount && ![...this.merges].some((m) => overlaps(m.folder, folder))) break;
      }
      // Nothing waits between the check above and this, so a merge either sees this turn or was seen.
      running.startedIn = folder;
      const allNotes = this.store.listNotes(room.id);
      const msg = this.insert(room.id, author, '', trigger.id, 'streaming');
      running.messageId = msg.id;
      turn.waiter?.onStart(msg);
      this.liveText.set(msg.id, '');
      this.setBusy(agent.id, room.id, true);
      let final: Message;
      let result: TurnResult = { inputTokens: null, outputTokens: null };
      let turnToken: string | null = null;
      let ctx: TurnContext | null = null;
      try {
        const driver = this.drivers[agent.provider]!;
        let webhook: { url: string; key: string } | undefined;
        let teamGit: TeamGitDirs | undefined;
        if (agent.provider === 'grokbot') {
          const key = await this.secrets.get(agent.id).catch(() => null);
          if (!key || !agent.webhookUrl) throw new AdapterError('The webhook key or URL for this Grok Bot is missing');
          webhook = { url: agent.webhookUrl, key };
          const internal = current.team ? this.store.getTeamInternal(room.id) : null;
          // Null when the folders cannot be found: the driver then sends no repository details.
          if (internal?.worktreePath) teamGit = (await this.teamGit(current, internal).catch(() => null)) ?? { root: cwd, gitDir: '', commonDir: '' };
          else if (afk && afk.roomId === room.id) teamGit = afk.git;
        }
        // Mock agents get the tools only where [mock:ask] needs them.
        if (this.mcpUrl && (MCP_PROVIDERS.has(agent.provider) || (agent.provider === 'mock' && current.commands === 'ask'))) {
          turnToken = this.issueTurnToken(agent.id, room.id);
        }
        ctx = {
          roomId: room.id,
          messageId: msg.id,
          agentId: agent.id,
          provider: agent.provider,
          cwd,
          access: canEdit ? 'edit' : 'read',
          reviewHold,
          afk: !!afk,
          trigger,
          signal: running.abort.signal,
          secrets: [turnToken, webhook?.key, webhook?.url].filter((s): s is string => !!s),
        };
        const turnCtx = ctx;
        const extraPrompt: string[] = [];
        const extraInput: TurnAdditions['input'] = {};
        for (const f of this.features) {
          const more = await f.beforeTurn?.(turnCtx);
          if (more?.prompt) extraPrompt.push(...more.prompt);
          // Only these three, whatever a feature returns.
          if (more?.input?.askOwner) extraInput.askOwner = more.input.askOwner;
          if (more?.input?.readDirs) extraInput.readDirs = [...(extraInput.readDirs ?? []), ...more.input.readDirs];
          if (more?.input?.images) extraInput.images = [...(extraInput.images ?? []), ...more.input.images];
        }
        if (running.abort.signal.aborted) throw abortError();
        const history = this.store.listMessages(room.id, null, 40) ?? [];
        const roomAgents = current.agentIds
          .map((id) => this.record(id))
          .filter((a): a is AgentRecord => !!a)
          .map((a) => ({ id: a.id, name: a.name }));
        result = await driver.run({
          agentId: agent.id,
          agentName: agent.name,
          model: agent.model,
          instructions: agent.instructions,
          access: canEdit ? 'edit' : 'read',
          projectPath: (current.team || afk?.roomId === room.id) && current.projectPath ? cwd : current.projectPath,
          allowedCommands: afk && !reviewHold ? afk.allowedCommands : [],
          reviewHold,
          ...extraInput,
          teamGit,
          roomId: room.id,
          roomName: current.name,
          messageId: msg.id,
          prompt: buildPrompt({
            agent,
            roomName: current.name,
            others: roomAgents.filter((a) => a.id !== agent.id),
            cwd,
            canEdit,
            history: history.filter((m) => m.id !== msg.id),
            trigger,
            tools: !!turnToken,
            roomId: room.id,
            team: this.teamPromptInfo(current, agent.id),
            notes: allNotes.filter((n) => !n.lesson).slice(-PROMPT_NOTES),
            // Lessons are advice for local agents in this room; Grok Bots never receive them.
            lessons: agent.provider === 'grokbot' ? [] : allNotes.filter((n) => n.lesson),
            afk: afk
              ? {
                  goal: afk.goal,
                  isLead: afk.leadId === agent.id && afk.roomId === room.id,
                  leadId: afk.leadId,
                  leadName: this.record(afk.leadId)?.name ?? afk.leadId,
                  allowedCommands: afk.allowedCommands,
                  commandsWithheld: reviewHold,
                  publish: afk.publish,
                  inTeam: afk.roomId !== room.id,
                }
              : undefined,
            webAccess: current.webAccess,
            reviewHold,
            extra: extraPrompt,
          }),
          webAccess: current.webAccess,
          trigger: { id: trigger.id, authorName: trigger.author.name, authorKind: trigger.author.kind, text: trigger.text },
          roomAgents,
          cwd,
          hubFolder: !current.projectPath,
          signal: running.abort.signal,
          onDelta: (text) => {
            if (!text || running.abort.signal.aborted) return;
            const before = this.liveText.get(msg.id) ?? '';
            this.liveText.set(msg.id, before + text);
            this.store.setMessageText(msg.id, before + text);
            this.emitEvent({ type: 'message.delta', messageId: msg.id, offset: before.length, text }, room.id);
          },
          onActivity: (u) => {
            if (this.shutDown || !this.store.getRoom(room.id)) return;
            for (const f of this.features) {
              try {
                f.onActivity?.(turnCtx, u);
              } catch (err) {
                console.error(`Feature ${f.name}, onActivity: ${(err as Error).message}`);
              }
            }
          },
          postSystem: (text) => {
            this.postSystem(room.id, text);
          },
          webhook,
          mcp: turnToken && this.mcpUrl ? { url: this.mcpUrl, token: turnToken } : undefined,
        });
        final = { ...msg, text: this.liveText.get(msg.id) ?? '', status: running.abort.signal.aborted ? 'stopped' : 'complete' };
      } catch (err) {
        const text = this.liveText.get(msg.id) ?? '';
        if (running.abort.signal.aborted || isAbort(err)) {
          final = { ...msg, text, status: 'stopped' };
        } else {
          const message = err instanceof Error ? err.message : String(err);
          final = { ...msg, text, status: 'failed', error: message || 'The agent failed' };
          if (err instanceof AdapterError && err.authProblem && agent.provider !== 'grokbot') {
            this.authFailures.set(agent.provider, { reason: message, until: Date.now() + AUTH_FAILURE_MS });
          }
        }
      }
      if (turnToken) this.revokeTurnToken(turnToken);
      const turnOver = ctx;
      if (turnOver && !this.shutDown && this.store.getRoom(room.id)) await this.eachFeature('afterTurn', (f) => f.afterTurn?.(turnOver, final));
      this.liveText.delete(msg.id);
      if (this.store.getMessage(msg.id)) {
        this.store.updateMessage(final);
        final.files = this.store.filesOf(msg.id);
        this.emitEvent({ type: 'message.updated', message: final }, room.id);
        this.addUsage(room.id, agent.id, result);
      }
      this.setBusy(agent.id, room.id, false);
      this.turnEnded(room.id, running, final.status as TurnEnded['status']);
      turn.waiter?.onEnd(final);
      // Hand-off: mentions in a completed reply queue more turns.
      if (final.status === 'complete' && final.text) {
        const latest = this.store.getRoom(room.id);
        if (latest && !latest.paused) {
          const { targets, unknown } = resolveMentions(final.text, latest.agentIds, agent.id);
          this.reportUnknown(room.id, unknown, true);
          const rt = this.runtime(room.id);
          rt.queue.push(...targets.map((agentId) => ({ agentId, triggerId: final.id })));
        }
      }
      // A team never sits idle while "working": an unmentioned reply goes back to the lead, and a
      // lead that hands off to nobody pauses the team. Turns still count toward turnLimit.
      if (!turn.waiter && (final.status === 'complete' || final.status === 'failed')) this.teamIdleCheck(room.id, agent.id, final.id);
      // A turn ended by merge_bot_branch: the same agent continues, under the review hold.
      if (running.endedForReview && final.status === 'stopped') {
        const latest = this.store.getRoom(room.id);
        if (latest && !latest.paused && latest.agentIds.includes(agent.id) && !running.cancelled)
          this.runtime(room.id).queue.push({ agentId: agent.id, triggerId: running.endedForReview.noteId });
      }
      // AFK mode: usage limits, the stuck checks, and the lead's next turn.
      await this.afkAfterTurn(room.id, agent.id, turn, final).catch((e: Error) => console.error(`AFK: ${e.message}`));
    } finally {
      release();
    }
  }

  private addUsage(roomId: string, agentId: string, r: TurnResult): void {
    if (!this.store.getRoom(roomId)) return;
    const usage = this.store.addUsage(roomId, agentId, r.inputTokens, r.outputTokens);
    this.emitEvent({ type: 'usage.updated', usage }, roomId);
  }

  // Tasks and usage ----------------------------------------------------------------------------

  listTasks(roomId: string): Task[] {
    this.mustRoom(roomId);
    return this.store.listTasks(roomId);
  }

  private assigneeField(room: Room, v: unknown): string | null {
    if (v == null) return null;
    if (typeof v !== 'string' || !this.record(v)) throw new HubError(400, 'invalid_agent', `Unknown agent: ${String(v)}`);
    return v;
  }

  createTask(roomId: string, body: Record<string, unknown>): Task {
    const room = this.mustRoom(roomId);
    const task: Task = {
      id: newId('task'),
      roomId,
      title: str(body.title, 'title', { max: 500 }).trim(),
      assigneeId: this.assigneeField(room, body.assigneeId),
      status: 'todo',
      createdAt: nowIso(),
    };
    this.store.insertTask(task);
    this.emitEvent({ type: 'task.updated', task }, roomId);
    return task;
  }

  updateTask(id: string, body: Record<string, unknown>): Task {
    const t = this.store.getTask(id);
    if (!t) throw new HubError(404, 'not_found', 'No such task');
    const room = this.mustRoom(t.roomId);
    const next = { ...t };
    if (body.title !== undefined) next.title = str(body.title, 'title', { max: 500 }).trim();
    if (body.assigneeId !== undefined) next.assigneeId = this.assigneeField(room, body.assigneeId);
    if (body.status !== undefined) {
      if (!['todo', 'doing', 'done'].includes(body.status as string))
        throw new HubError(400, 'invalid_request', "status must be 'todo', 'doing' or 'done'");
      next.status = body.status as TaskStatus;
    }
    this.store.updateTask(next);
    this.emitEvent({ type: 'task.updated', task: next }, t.roomId);
    return next;
  }

  listUsage(roomId: string): Usage[] {
    const room = this.mustRoom(roomId);
    const rows = this.store.listUsage(roomId);
    const seen = new Set(rows.map((r) => r.agentId));
    for (const id of room.agentIds) if (!seen.has(id)) rows.push({ agentId: id, turns: 0, inputTokens: null, outputTokens: null });
    return rows;
  }

  /** Set by stopAll: the hub is shutting down, and no turn starts after it. */
  private shutDown = false;

  /** Stops every running turn, for shutdown. */
  stopAll(): void {
    this.shutDown = true;
    if (this.noticeTimer) clearInterval(this.noticeTimer);
    // Running sessions stay recorded as running; the next start ends them as stopped.
    for (const timers of this.afkTimers.values()) for (const t of timers.values()) clearTimeout(t);
    this.afkTimers.clear();
    for (const stop of this.afkAwake.values()) stop();
    this.afkAwake.clear();
    this.afkRunning.clear();
    for (const id of this.runtimes.keys()) {
      try {
        this.stopRoom(id, { expireApprovals: false });
      } catch {
        // room already gone
      }
    }
  }

  static isLocalProvider(p: Provider): boolean {
    return LOCAL_PROVIDERS.includes(p);
  }
}

/** Settles when the signal fires. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));
}

/** An MCP client's self-chosen name: invisible and direction characters removed, at most 60 characters. */
function cleanClientName(name: string): string {
  return cleanName(name, 60);
}
