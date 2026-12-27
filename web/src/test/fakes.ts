import { memorySession, type SessionStore } from '../api/session';
import { ApiError, type Api } from '../api/client';
import type { AfkSession, Agent, HubEvent, Message, Room, Task, Usage } from '../api/types';

/** Minimal WebSocket stand-in that tests drive by hand. */
export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static reset() {
    FakeWebSocket.instances = [];
  }
  static last() {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  }
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closedWith: number | null = null;
  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  emit(e: HubEvent) {
    this.onmessage?.({ data: JSON.stringify(e) } as MessageEvent);
  }
  /** Server-side close. */
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
  close(code = 1000) {
    this.closedWith = code;
    this.readyState = 3;
  }
}

export function agent(p: Partial<Agent> & { id: string }): Agent {
  return {
    name: p.id,
    provider: 'mock',
    model: null,
    status: 'ready',
    busyRoomIds: [],
    statusReason: null,
    instructions: '',
    webhookHost: null,
    hasWebhookKey: false,
    teamRoomId: null,
    ...p,
  };
}

export function room(p: Partial<Room> & { id: string }): Room {
  return {
    name: p.id,
    projectPath: null,
    agentIds: ['mock-a'],
    paused: false,
    createdAt: '2026-12-24T10:00:00.000Z',
    access: 'read',
    recall: true,
    shareToGitHub: false,
    webAccess: true,
    team: null,
    ...p,
  };
}

let seq = 0;
export function msg(p: Partial<Message> & { id?: string }): Message {
  return {
    id: p.id ?? `m${++seq}`,
    roomId: 'r1',
    author: { kind: 'agent', id: 'mock-a', name: 'Mock A' },
    text: '',
    status: 'complete',
    error: null,
    replyTo: null,
    createdAt: '2026-12-24T10:00:00.000Z',
    ...p,
  };
}

export interface FakeHub {
  rooms: Room[];
  agents: Agent[];
  messages: Message[];
  tasks: Task[];
  usage: Usage[];
  calls: string[];
  fail: boolean;
  /** Phase 3: sessions returned for every room, newest first. */
  afk?: AfkSession[];
  /** Answers the routes that features call themselves. */
  request?: (method: string, path: string, body?: unknown) => Promise<unknown>;
}

/** An in-memory Api whose responses tests can change between calls. */
/** A token in the hub's format, for tests. */
export const TEST_TOKEN = 'test-session-token-0123456789abcdef';

/** An in-memory Api whose responses tests can change between calls. Signed in unless `session` says otherwise. */
export function fakeApi(hub: FakeHub, session: SessionStore = memorySession(TEST_TOKEN)): Api {
  const call = async <T,>(name: string, value: () => T): Promise<T> => {
    hub.calls.push(name);
    await Promise.resolve();
    if (hub.fail) throw new Error('hub down');
    return structuredClone(value());
  };
  const notImpl = () => Promise.reject(new Error('not used in this test'));
  return {
    session,
    // A hub without the features' routes, unless a test sets hub.request.
    request: (method: string, path: string, body?: unknown) =>
      hub.request ? hub.request(method, path, body) : Promise.reject(new ApiError(404, 'not_found', 'Not found')),
    health: () => call('health', () => ({ ok: true as const, version: 'test' })),
    agents: () => call('agents', () => hub.agents),
    createAgent: notImpl,
    updateAgent: notImpl,
    deleteAgent: notImpl,
    rooms: () => call('rooms', () => hub.rooms),
    createRoom: notImpl,
    updateRoom: notImpl,
    deleteRoom: notImpl,
    messages: (_id, q = {}) =>
      call(`messages${q.before ? ':before=' + q.before : ''}`, () => {
        const limit = q.limit ?? 50;
        let end = hub.messages.length;
        if (q.before) end = hub.messages.findIndex((m) => m.id === q.before);
        return hub.messages.slice(Math.max(0, end - limit), end);
      }),
    sendMessage: notImpl,
    stop: () => call('stop', () => undefined),
    tasks: () => call('tasks', () => hub.tasks),
    createTask: notImpl,
    updateTask: notImpl,
    usage: () => call('usage', () => hub.usage),
    signIn: notImpl,
    signOut: async () => undefined,
    approvals: () => Promise.resolve([]),
    decideApproval: notImpl,
    approvalDiff: notImpl,
    notes: () => Promise.resolve([]),
    updateNote: notImpl,
    deleteNote: notImpl,
    notices: () => Promise.resolve([]),
    afkSessions: (roomId) => Promise.resolve(structuredClone((hub.afk ?? []).filter((x) => x.roomId === roomId))),
    allAfkSessions: (q = {}) => Promise.resolve(structuredClone((hub.afk ?? []).filter((x) => !q.status || x.status === q.status))),
    startAfk: notImpl,
    stopAfk: notImpl,
    clearLessons: notImpl,
    agentOptions: notImpl,
    refreshAgentOptions: notImpl,
    grokbotSetNgrokToken: notImpl,
    grokbotDeleteNgrokToken: notImpl,
    grokbotInvite: notImpl,
    grokbotOpenInvite: notImpl,
    grokbotCloseInvite: notImpl,
    grokbotPending: notImpl,
    grokbotPaste: notImpl,
    grokbotAllow: notImpl,
    grokbotRefuse: notImpl,
    grokbotConnection: notImpl,
    grokbotConnectionOn: notImpl,
    grokbotConnectionOff: notImpl,
    grokbotNewPassword: notImpl,
    grokbotSetAutoStart: notImpl,
    grokbotAuthorization: notImpl,
  } as Api;
}

export function newHub(p: Partial<FakeHub> = {}): FakeHub {
  return {
    rooms: [room({ id: 'r1' })],
    agents: [agent({ id: 'mock-a', name: 'Mock A' })],
    messages: [],
    tasks: [],
    usage: [],
    calls: [],
    fail: false,
    ...p,
  };
}

/** Let queued promise callbacks run. */
export async function flush(times = 5) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

export function afkSession(p: Partial<AfkSession> & { id: string }): AfkSession {
  return {
    roomId: 'r1',
    goal: 'Make the tests pass',
    leadId: 'mock-a',
    branch: 'team/afk-' + p.id,
    turnsUsed: 0,
    turnsByAgent: [],
    allowedCommands: [],
    publish: 'hold',
    restingAgents: [],
    status: 'running',
    endReason: null,
    leadReport: null,
    hubReport: null,
    startedAt: '2026-12-24T10:00:00.000Z',
    endedAt: null,
    ...p,
  };
}

/** A name as the app puts it in attributes and plain strings: isolated (see src/lib/safeText.tsx). */
export function iso(text: string): string {
  return `\u2068${text}\u2069`;
}
