import type { Agent, Approval, ApprovalDiff, Message, Note, Notice, Provider, Room, Task, Usage } from './types';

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
  /**
   * Phase 2: a free API key. Write-only: never shown, logged or stored by the browser.
   * Must be sent with `apiKeyIsFree: true`, or the hub returns 400 key_not_marked_free.
   */
  apiKey?: string;
  /** The owner's statement that the key has no billing attached. The hub cannot check it. */
  apiKeyIsFree?: true;
}
export type AgentPatch = Partial<Omit<AgentCreate, 'provider'>>;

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
  /**
   * Called when a request gets 401 not_signed_in (the session is missing or ended).
   * Not called for POST /api/session, whose failures are returned to the caller.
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

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(base + '/api' + path, {
        method,
        // The session is an HttpOnly cookie; same origin (or Vite's proxy) in every setup.
        credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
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
      if (isSignedOutError(e) && path !== '/session') opts.onSignedOut?.();
      throw e;
    }
    return data as T;
  }

  const enc = encodeURIComponent;
  return {
    health: () => request<{ ok: true; version: string }>('GET', '/health'),
    agents: () => request<Agent[]>('GET', '/agents'),
    createAgent: (body: AgentCreate) => request<Agent>('POST', '/agents', body),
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
     * Exchange the single-use code from the sign-in link for the session cookie. Returns nothing.
     * 401 invalid_code for an unknown, used or expired code. The code is never logged or stored.
     */
    signIn: (code: string) => request<void>('POST', '/session', { code }),
    /** Ends this browser's session and clears the cookie. 204 even without a session. */
    signOut: () => request<void>('DELETE', '/session'),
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
  };
}

export type Api = ReturnType<typeof createApi>;
