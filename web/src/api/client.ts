import { authHeader, isValidToken, memorySession, type SessionStore } from './session';
import type { AfkPublish, AfkSession, Agent, AgentOption, Approval, ApprovalDiff, GrokBotConnection, GrokBotInvite, Message, Note, Notice, PendingGrokBot, Provider, Room, Task, Usage } from './types';

import type { ACCEPT_PHRASE, BotCommit, BotCommitPage } from '../features/botReview/types';

export interface AgentCreate {
  name: string;
  provider: Provider;
  /** null means the provider's default. */
  model?: string | null;
  instructions?: string;
  /** grokbot only. Write-only. */
  webhookUrl?: string;
  /** grokbot only. Write-only: never shown, logged or stored by the browser. */
  webhookKey?: string;
}
export type AgentPatch = Partial<Omit<AgentCreate, 'provider'>>;
/** Contract v1.20: one button. The hub fills in its defaults; without `another` an existing agent is returned. */
export interface AgentQuickCreate {
  provider: 'claude' | 'gpt' | 'gemini';
  another?: true;
}

export interface RoomCreate {
  name: string;
  projectPath?: string;
  agentIds: string[];
  access?: Room['access'];
  recall?: boolean;
  /** Phase 2. Default false. */
  shareToGitHub?: boolean;
  /** Phase 2. Default true. */
  webAccess?: boolean;
}
/** Also used for a team's room: only the owner can change its access and shareToGitHub. */
export interface RoomPatch {
  name?: string;
  agentIds?: string[];
  access?: Room['access'];
  recall?: boolean;
  shareToGitHub?: boolean;
  webAccess?: boolean;
}

/** Phase 3: POST /api/rooms/:id/afk. Settings cannot change after the start. */
export interface AfkStart {
  goal: string;
  allowedCommands?: string[];
  publish?: AfkPublish;
  leadId?: string;
}

export interface ApprovalDecision {
  decision: 'approve' | 'reject';
  note?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiOptions {
  /** Base URL of the hub, e.g. "http://127.0.0.1:4317". Empty for same origin. */
  baseUrl?: string;
  fetch?: FetchLike;
  /** Where the session token lives. The default keeps it in memory only. */
  session?: SessionStore;
  /**
   * Called when a request gets 401 not_signed_in with the current token (the session is missing
   * or ended); the token has been removed by then. Not called for a 401 from an older token that
   * has since been replaced, nor for POST /api/session, whose failures go to the caller.
   */
  onSignedOut?: () => void;
}

/** Thrown for any 401 not_signed_in. */
export function isSignedOutError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401 && e.code === 'not_signed_in';
}

export function createApi(opts: ApiOptions = {}) {
  const base = opts.baseUrl ?? '';
  const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
  const session = opts.session ?? memorySession();

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    // Read once, so a 401 is matched against the token this request actually sent.
    const token = path === '/health' || (path === '/session' && method === 'POST') ? null : session.get();
    let res: Response;
    try {
      res = await doFetch(base + '/api' + path, {
        method,
        // No cookies: the session travels only in the Authorization header.
        credentials: 'omit',
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...authHeader(token) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, 'network', 'Cannot reach the hub. Is the server running?');
    }
    if (res.status === 204) return undefined as T;
    let data: unknown = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
      const e = new ApiError(res.status, err?.code ?? 'http_' + res.status, err?.message ?? `Request failed (${res.status})`);
      if (isSignedOutError(e) && path !== '/session') {
        // A late 401 from a token that another sign-in has since replaced changes nothing.
        if (session.get() === token) {
          session.clear(token);
          opts.onSignedOut?.();
        }
      }
      throw e;
    }
    return data as T;
  }

  const enc = encodeURIComponent;
  return {
    /** The one place the session token is kept. */
    session,
    health: () => request<{ ok: true; version: string }>('GET', '/health'),
    agents: () => request<Agent[]>('GET', '/agents'),
    createAgent: (body: AgentCreate | AgentQuickCreate) => request<Agent>('POST', '/agents', body),
    updateAgent: (id: string, body: AgentPatch) => request<Agent>('PATCH', `/agents/${enc(id)}`, body),
    deleteAgent: (id: string) => request<void>('DELETE', `/agents/${enc(id)}`),
    rooms: () => request<Room[]>('GET', '/rooms'),
    createRoom: (body: RoomCreate) => request<Room>('POST', '/rooms', body),
    updateRoom: (id: string, body: RoomPatch) => request<Room>('PATCH', `/rooms/${enc(id)}`, body),
    deleteRoom: (id: string) => request<void>('DELETE', `/rooms/${enc(id)}`),
    messages: (roomId: string, q: { before?: string; limit?: number } = {}) => {
      const p = new URLSearchParams();
      if (q.before) p.set('before', q.before);
      p.set('limit', String(q.limit ?? 50));
      return request<Message[]>('GET', `/rooms/${enc(roomId)}/messages?${p}`);
    },
    sendMessage: (roomId: string, body: { text: string; replyTo?: string }) =>
      request<Message>('POST', `/rooms/${enc(roomId)}/messages`, body),
    stop: (roomId: string) => request<void>('POST', `/rooms/${enc(roomId)}/stop`),
    tasks: (roomId: string) => request<Task[]>('GET', `/rooms/${enc(roomId)}/tasks`),
    createTask: (roomId: string, body: { title: string; assigneeId?: string }) =>
      request<Task>('POST', `/rooms/${enc(roomId)}/tasks`, body),
    updateTask: (id: string, body: { title?: string; assigneeId?: string | null; status?: Task['status'] }) =>
      request<Task>('PATCH', `/tasks/${enc(id)}`, body),
    usage: (roomId: string) => request<Usage[]>('GET', `/rooms/${enc(roomId)}/usage`),

    // Phase 2
    /**
     * Exchange the single-use code from the sign-in link for a session token, and keep the token.
     * Returns nothing. 401 invalid_code for an unknown, used or expired code. Neither the code nor
     * the token is ever logged, shown or put in an error.
     */
    signIn: async (code: string) => {
      const res = await request<{ sessionToken?: unknown } | null>('POST', '/session', { code });
      const token = res?.sessionToken;
      if (!isValidToken(token) || !session.set(token)) throw new ApiError(500, 'bad_session', 'The hub sent no usable session');
    },
    /** Ends this browser's session. The token is removed even if the hub cannot be reached. */
    signOut: async () => {
      const token = session.get();
      try {
        if (token) await request<void>('DELETE', '/session');
      } finally {
        session.clear(token);
      }
    },
    /** Without `status`: all approvals, newest first. */
    approvals: (q: { status?: Approval['status'] } = {}) =>
      request<Approval[]>('GET', '/approvals' + (q.status ? `?status=${enc(q.status)}` : '')),
    decideApproval: (id: string, body: ApprovalDecision) => request<Approval>('POST', `/approvals/${enc(id)}`, body),
    /** 404 no_diff for an approval without a push. */
    approvalDiff: (id: string) => request<ApprovalDiff>('GET', `/approvals/${enc(id)}/diff`),
    /** Oldest first. */
    notes: (roomId: string) => request<Note[]>('GET', `/rooms/${enc(roomId)}/notes`),
    updateNote: (id: string, text: string) => request<Note>('PATCH', `/notes/${enc(id)}`, { text }),
    deleteNote: (id: string) => request<void>('DELETE', `/notes/${enc(id)}`),
    /** The last 50, newest first. */
    notices: () => request<Notice[]>('GET', '/notices'),

    // Phase 3: AFK mode. Only the browser session can use these.
    /** Newest first. */
    afkSessions: (roomId: string) => request<AfkSession[]>('GET', `/rooms/${enc(roomId)}/afk`),
    /** Sessions in every room, newest first; the sidebar asks for status 'running' after each (re)connect. */
    allAfkSessions: (q: { status?: AfkSession['status'] } = {}) =>
      request<AfkSession[]>('GET', '/afk' + (q.status ? `?status=${enc(q.status)}` : '')),
    startAfk: (roomId: string, body: AfkStart) => request<AfkSession>('POST', `/rooms/${enc(roomId)}/afk`, body),
    /** 409 afk_ended if it is not running. */
    stopAfk: (id: string) => request<AfkSession>('POST', `/afk/${enc(id)}/stop`),
    /** Deletes every lesson in the room. */
    clearLessons: (roomId: string) => request<void>('DELETE', `/rooms/${enc(roomId)}/lessons`),

    // Contract v1.34: Grok Bot code, reviewed before it is merged
    /** Oldest first; merged ones are gone from it. 404 from a hub older than v1.34. */
    botCommits: (roomId: string) => request<BotCommit[]>('GET', `/rooms/${enc(roomId)}/bot-commits`),
    /** One page of a file's diff, or without `file` of the file list. `file` is the hub's `path`, unchanged. 409 or 404 diff_unavailable. */
    botCommitPage: (roomId: string, commit: string, q: { file?: string; page?: number } = {}) => {
      const p = new URLSearchParams();
      if (q.file !== undefined) p.set('file', q.file);
      p.set('page', String(q.page ?? 1));
      return request<BotCommitPage>('GET', `/rooms/${enc(roomId)}/bot-commits/${enc(commit)}/diff?${p}`);
    },
    /** Lets agents run code nobody reviewed, in every room. Call only from the owner's confirmation of this exact commit. */
    acceptBotCommit: (roomId: string, commit: string, confirm: typeof ACCEPT_PHRASE) =>
      request<void>('POST', `/rooms/${enc(roomId)}/bot-commits/accept`, { commit, confirm }),

    // Contract v1.20: one-button agents
    agentOptions: () => request<AgentOption[]>('GET', '/agent-options'),
    /** Checks every CLI again; resolves when done. */
    refreshAgentOptions: () => request<AgentOption[]>('POST', '/agent-options/refresh', {}),

    // Contract v1.19: Grok Bot connection
    grokbotConnection: () => request<GrokBotConnection>('GET', '/grokbot/connection'),
    /** Resolves once `waiting` or `failed`, which can take about a minute. There is no client timeout. */
    grokbotConnectionOn: (body: { autoStart?: boolean } = {}) => request<GrokBotConnection>('POST', '/grokbot/connection/on', body),
    grokbotConnectionOff: () => request<GrokBotConnection>('POST', '/grokbot/connection/off', {}),
    grokbotNewPassword: () => request<GrokBotConnection>('POST', '/grokbot/connection/new-password', {}),
    grokbotSetAutoStart: (autoStart: boolean) => request<GrokBotConnection>('PATCH', '/grokbot/connection', { autoStart }),
    /**
     * The Authorization value for Grok's custom connector. Call only to put it straight on the
     * clipboard; never keep, show, log or store it. 404 no_password if there is none.
     */
    grokbotAuthorization: () => request<{ headerName: 'Authorization'; value: string }>('GET', '/grokbot/connection/authorization'),

    // Contract v1.21: ngrok sign-in in the app
    /**
     * Stores the owner's ngrok authtoken (the token alone, or the dashboard's whole command).
     * Write-only: pass it straight through; never keep, show, log or store it. 400 invalid_ngrok_token.
     */
    grokbotSetNgrokToken: (text: string) => request<GrokBotConnection>('PUT', '/grokbot/connection/ngrok-token', { text }),
    grokbotDeleteNgrokToken: () => request<GrokBotConnection>('DELETE', '/grokbot/connection/ngrok-token'),

    // Contract v1.22: adding a Grok Bot by one message
    grokbotInvite: () => request<GrokBotInvite>('GET', '/grokbot/invite'),
    /** Opens a 10-minute join window and returns the message. 409 connection_off. */
    grokbotOpenInvite: () => request<GrokBotInvite>('POST', '/grokbot/invite', {}),
    grokbotCloseInvite: () => request<void>('DELETE', '/grokbot/invite'),
    grokbotPending: () => request<PendingGrokBot[]>('GET', '/grokbot/pending'),
    /** The one box. Write-only text (it may hold the webhook key): never keep, show, log or store it. */
    grokbotPaste: (id: string, text: string) => request<PendingGrokBot>('POST', `/grokbot/pending/${enc(id)}/paste`, { text }),
    grokbotAllow: (id: string, name?: string) => request<Agent>('POST', `/grokbot/pending/${enc(id)}/allow`, name ? { name } : {}),
    grokbotRefuse: (id: string) => request<void>('DELETE', `/grokbot/pending/${enc(id)}`),
  };
}

export type Api = ReturnType<typeof createApi>;
