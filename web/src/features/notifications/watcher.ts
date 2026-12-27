// Watches the app-wide events and shows a desktop notice while the tab is hidden.
//
// Only live events raise notices: what the hub sends as lists (page load, reconnect) is noted as
// already known. An event raises a notice only if it changes something known: a new pending
// approval, a team or away session that was going and has ended, an agent that stopped being busy.

import type { Api } from '../../api/client';
import type { AfkStatus, HubEvent, TeamStatus } from '../../api/types';
import type { AppController, AppState } from '../../state/appController';
import { go } from '../../state/hooks';
import { isTeamActive, isTeamEnded } from '../../state/teams';
import { claim } from './claims';
import { compose, type Item } from './content';
import { notificationState, subscribeSetting } from './setting';

/** Things that happen within this long of each other share one notice. */
export const BURST_MS = 1500;

export class NotificationWatcher {
  private approvals = new Set<string>();
  private teams = new Map<string, TeamStatus>();
  private away = new Map<string, AfkStatus>();
  private busy = new Map<string, string[]>();
  private queue: Item[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private open = new Set<Notification>();
  private wasLive = false;
  /** Changes whenever what was known is thrown away, so late answers are ignored. */
  private generation = 0;
  private stops: (() => void)[] = [];

  constructor(
    private readonly app: AppController,
    private readonly api: Pick<Api, 'messages'>,
  ) {}

  start() {
    const onPageHide = () => this.closeAll();
    window.addEventListener('pagehide', onPageHide);
    this.stops = [
      this.app.subscribeEvents((e) => this.onEvent(e)),
      this.app.store.subscribe(() => this.onState(this.app.store.get())),
      subscribeSetting(() => {
        if (notificationState() !== 'on') this.closeAll();
      }),
      () => window.removeEventListener('pagehide', onPageHide),
    ];
    this.onState(this.app.store.get());
  }

  dispose() {
    for (const stop of this.stops) stop();
    this.stops = [];
    this.forget();
    this.closeAll();
  }

  private isLive(s: AppState) {
    return s.auth === 'signedIn' && s.conn === 'live' && s.loaded;
  }

  private forget() {
    this.generation++;
    this.approvals.clear();
    this.teams.clear();
    this.away.clear();
    this.busy.clear();
    this.wasLive = false;
  }

  private onState(s: AppState) {
    if (s.auth === 'signedOut') {
      this.forget();
      this.closeAll();
      return;
    }
    if (!this.isLive(s)) {
      if (this.wasLive) this.forget();
      return;
    }
    this.wasLive = true;
    // Note what the lists hold, without overriding anything an event has already said.
    for (const a of s.approvals) this.approvals.add(a.id);
    for (const r of s.rooms) if (r.team && !this.teams.has(r.id)) this.teams.set(r.id, r.team.status);
    for (const x of Object.values(s.afk)) if (!this.away.has(x.id)) this.away.set(x.id, x.status);
    for (const a of s.agents) if (!this.busy.has(a.id)) this.busy.set(a.id, a.busyRoomIds);
  }

  private onEvent(e: HubEvent) {
    const live = this.isLive(this.app.store.get());
    switch (e.type) {
      case 'approval.updated': {
        const a = e.approval;
        const isNew = !this.approvals.has(a.id);
        this.approvals.add(a.id);
        // Not waiting: a push being sent, anything settled, and what was approved in advance.
        if (live && isNew && a.status === 'pending' && !a.standing && !a.coveredBy)
          this.raise({ key: `approval:${a.id}`, kind: 'approval', roomId: a.roomId, agentId: a.agentId, approvalId: a.id });
        return;
      }
      // "a command waits" (a later slice) gets its own case here.
      case 'room.updated': {
        const status = e.room.team?.status;
        if (!status) return;
        const before = this.teams.get(e.room.id);
        this.teams.set(e.room.id, status);
        if (live && before && isTeamActive(before) && isTeamEnded(status))
          this.raise({ key: `team:${e.room.id}`, kind: 'team-ended', roomId: e.room.id, status: status as 'finished' | 'stopped' });
        return;
      }
      case 'afk.updated': {
        const x = e.session;
        const before = this.away.get(x.id);
        this.away.set(x.id, x.status);
        if (live && before === 'running' && x.status !== 'running') this.raise({ key: `away:${x.id}`, kind: 'away-ended', roomId: x.roomId, status: x.status });
        return;
      }
      case 'agent.updated': {
        const before = this.busy.get(e.agent.id) ?? [];
        this.busy.set(e.agent.id, e.agent.busyRoomIds);
        if (!live) return;
        for (const roomId of before) if (!e.agent.busyRoomIds.includes(roomId)) void this.checkTurn(roomId, e.agent.id);
        return;
      }
      case 'agent.deleted':
        this.busy.delete(e.agentId);
        return;
    }
  }

  /**
   * The app-wide socket does not say how a turn ended, so read the room. Only `failed` counts: a turn
   * the owner stopped, or one ended for a merge, is `stopped`.
   */
  private async checkTurn(roomId: string, agentId: string) {
    if (notificationState() !== 'on') return;
    const generation = this.generation;
    try {
      const messages = await this.api.messages(roomId, { limit: 50 });
      if (generation !== this.generation) return;
      const last = messages.filter((m) => m.author.kind === 'agent' && m.author.id === agentId && m.status !== 'streaming').pop();
      if (last?.status === 'failed') this.raise({ key: `turn:${last.id}`, kind: 'turn-failed', roomId, agentId });
    } catch {
      /* the room is gone or the hub cannot be reached: nothing to tell */
    }
  }

  private raise(item: Item) {
    if (notificationState() !== 'on') return;
    if (!document.hidden) {
      claim([item.key]);
      return;
    }
    this.queue.push(item);
    this.timer ??= setTimeout(() => this.flush(), BURST_MS);
  }

  private flush() {
    this.timer = null;
    const items = this.queue;
    this.queue = [];
    const generation = this.generation;
    claim(
      items.map((i) => i.key),
      (fresh) => {
        const s = this.app.store.get();
        if (generation !== this.generation || !document.hidden || s.auth !== 'signedIn' || notificationState() !== 'on') return;
        const show = items.filter(
          // An approval decided in the meantime no longer needs anyone.
          (i) => fresh.includes(i.key) && !(i.kind === 'approval' && s.approvals.some((a) => a.id === i.approvalId && a.status !== 'pending')),
        );
        if (show.length > 0) this.show(show);
      },
    );
  }

  private show(items: Item[]) {
    const { title, body, route } = compose(items, this.app.store.get());
    try {
      const notice = new window.Notification(title, { body, tag: items[0].key });
      this.open.add(notice);
      notice.onclick = () => {
        window.focus();
        go(route);
        notice.close();
      };
      notice.onclose = () => this.open.delete(notice);
    } catch {
      /* some browsers (on phones) refuse notices made this way */
    }
  }

  private closeAll() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    for (const n of this.open) n.close();
    this.open.clear();
  }
}
