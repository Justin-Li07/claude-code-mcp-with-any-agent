import type { Agent, Message, Provider, Room, Task, Usage } from './types';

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
}

export function createApi(opts: ApiOptions = {}) {
  const base = opts.baseUrl ?? '';
  const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(base + '/api' + path, {
        method,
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
      throw new ApiError(res.status, err?.code ?? 'http_' + res.status, err?.message ?? `Request failed (${res.status})`);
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
    createRoom: (body: { name: string; projectPath?: string; agentIds: string[]; access?: Room['access']; recall?: boolean }) =>
      request<Room>('POST', '/rooms', body),
    updateRoom: (id: string, body: { name?: string; agentIds?: string[]; access?: Room['access']; recall?: boolean }) =>
      request<Room>('PATCH', `/rooms/${enc(id)}`, body),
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
  };
}

export type Api = ReturnType<typeof createApi>;
