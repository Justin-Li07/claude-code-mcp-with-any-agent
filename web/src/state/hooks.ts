import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { Api } from '../api/client';
import type { AppController } from './appController';
import { RoomController, type RoomControllerDeps } from './roomController';
import type { Store } from './store';

export interface Services {
  api: Api;
  app: AppController;
  roomDeps: RoomControllerDeps;
}

export const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error('ServicesContext missing');
  return s;
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

export function useAppState() {
  return useStore(useServices().app.store);
}

/** One controller per open room; replaced when the room changes. */
export function useRoomController(roomId: string): RoomController {
  const { roomDeps } = useServices();
  const [ctl, setCtl] = useState(() => new RoomController(roomId, roomDeps));
  const current = ctl.roomId === roomId ? ctl : null;
  useEffect(() => {
    const c = current ?? new RoomController(roomId, roomDeps);
    if (c !== ctl) setCtl(c);
    c.start();
    return () => c.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, roomDeps]);
  return current ?? ctl;
}

/** Hash routes: #/room/<id>, #/agents, #/approvals, or home. */
export type Route = { name: 'home' } | { name: 'agents' } | { name: 'approvals'; focus?: string } | { name: 'room'; roomId: string };

export function parseHash(hash: string): Route {
  const h = hash.replace(/^#/, '');
  const room = /^\/room\/(.+)$/.exec(h);
  if (room) return { name: 'room', roomId: decodeURIComponent(room[1]) };
  if (h === '/agents') return { name: 'agents' };
  const ap = /^\/approvals(?:\?id=([^&]+))?$/.exec(h);
  if (ap) return ap[1] ? { name: 'approvals', focus: decodeURIComponent(ap[1]) } : { name: 'approvals' };
  return { name: 'home' };
}

export function useRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parseHash(hash);
}

export function go(route: Route) {
  window.location.hash = routeHash(route).slice(1);
}

export function routeHash(route: Route): string {
  if (route.name === 'room') return `#/room/${encodeURIComponent(route.roomId)}`;
  if (route.name === 'approvals' && route.focus) return `#/approvals?id=${encodeURIComponent(route.focus)}`;
  return route.name === 'home' ? '#/' : `#/${route.name}`;
}
