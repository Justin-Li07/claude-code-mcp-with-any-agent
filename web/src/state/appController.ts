import type { AgentCreate, AgentPatch, Api } from '../api/client';
import type { Agent, HubEvent, Room } from '../api/types';
import { LiveSocket, type WebSocketCtor } from './liveSocket';
import { Store } from './store';

export interface AppState {
  agents: Agent[];
  rooms: Room[];
  loaded: boolean;
  conn: 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'gone';
  error: string | null;
}

export function applyAppEvent(s: AppState, e: HubEvent): AppState {
  switch (e.type) {
    case 'agent.updated':
      return { ...s, agents: upsertById(s.agents, e.agent) };
    case 'agent.deleted':
      return {
        ...s,
        agents: s.agents.filter((a) => a.id !== e.agentId),
        rooms: s.rooms.map((r) =>
          r.agentIds.includes(e.agentId) ? { ...r, agentIds: r.agentIds.filter((x) => x !== e.agentId) } : r,
        ),
      };
    case 'room.updated':
      return { ...s, rooms: upsertById(s.rooms, e.room) };
    case 'room.deleted':
      return { ...s, rooms: s.rooms.filter((r) => r.id !== e.roomId) };
    default:
      return s;
  }
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

/** App-wide state for the sidebar and agents screen, fed by `/ws` without a room id. */
export class AppController {
  readonly store = new Store<AppState>({ agents: [], rooms: [], loaded: false, conn: 'connecting', error: null });
  private socket: LiveSocket;

  constructor(
    private readonly api: Api,
    wsUrl: string,
    WebSocketImpl?: WebSocketCtor,
    delays?: number[],
  ) {
    this.socket = new LiveSocket({
      url: wsUrl,
      WebSocketImpl,
      delays,
      onOpen: async () => {
        const [agents, rooms] = await Promise.all([this.api.agents(), this.api.rooms()]);
        this.store.update((s) => ({ ...s, agents, rooms, loaded: true, error: null }));
      },
      onEvent: (e) => {
        this.store.update((s) => applyAppEvent(s, e));
        return false;
      },
      onStatus: (conn, detail) =>
        this.store.update((s) => ({ ...s, conn, error: detail ?? (conn === 'live' ? null : s.error) })),
    });
  }

  start() {
    this.socket.start();
  }
  dispose() {
    this.socket.dispose();
  }

  private apply(e: HubEvent) {
    this.store.update((s) => applyAppEvent(s, e));
  }

  async createRoom(body: Parameters<Api['createRoom']>[0]) {
    const room = await this.api.createRoom(body);
    this.apply({ type: 'room.updated', room });
    return room;
  }
  async updateRoom(id: string, body: Parameters<Api['updateRoom']>[1]) {
    const room = await this.api.updateRoom(id, body);
    this.apply({ type: 'room.updated', room });
    return room;
  }
  async deleteRoom(id: string) {
    await this.api.deleteRoom(id);
    this.apply({ type: 'room.deleted', roomId: id });
  }
  async createAgent(body: AgentCreate) {
    const agent = await this.api.createAgent(body);
    this.apply({ type: 'agent.updated', agent });
    return agent;
  }
  async updateAgent(id: string, body: AgentPatch) {
    const agent = await this.api.updateAgent(id, body);
    this.apply({ type: 'agent.updated', agent });
    return agent;
  }
  async deleteAgent(id: string) {
    await this.api.deleteAgent(id);
    this.apply({ type: 'agent.deleted', agentId: id });
  }
}
