import { useContext, useSyncExternalStore, type ReactNode } from 'react';
import type { AppState } from '../state/appController';
import { routeHash, ServicesContext } from '../state/hooks';
import { Store } from '../state/store';
import { TEAM_STATUS_SHORT } from '../state/teams';

const NO_APP = new Store<AppState | null>(null);

/** App state when the app is around (it is not in some component tests). */
function useOptionalAppState(): AppState | null {
  const services = useContext(ServicesContext);
  const store: Store<AppState | null> = services?.app.store ?? NO_APP;
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** Ids the hub puts in system messages: approvals (apr_…, or appr-… on the fake hub) and rooms. */
const ID_RE = /\b(?:apr|appr)[_-][A-Za-z0-9_-]+|\b(?:room|team)[_-][A-Za-z0-9_-]+/g;
const NAME_MAX = 40;

function shortName(name: string) {
  return name.length > NAME_MAX ? name.slice(0, NAME_MAX - 1) + '…' : name;
}

/**
 * A system message: text written by the hub, which never contains agent text. It is shown as plain
 * text. Approval ids link to the Approvals list, and room ids to the room. A team's name is
 * agent-written, so it appears only inside a labelled, quoted chip, where it reads as a name.
 */
export function SystemText({ text }: { text: string }) {
  const app = useOptionalAppState();
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(ID_RE)) {
    const id = m[0];
    const at = m.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    last = at + id.length;
    if (/^(?:apr|appr)[_-]/.test(id)) {
      const a = app?.approvals.find((x) => x.id === id);
      parts.push(
        <a key={at} className="sys-ref" href={`#/approvals?id=${encodeURIComponent(id)}`} title="Open this request in Approvals">
          <span className="sys-ref-kind">Request</span>
          {a ? <span className="sys-ref-status">{a.status}</span> : <code>{id.slice(0, 12)}</code>}
        </a>,
      );
      continue;
    }
    const room = app?.rooms.find((r) => r.id === id);
    // "Team room_x was stopped", "the branch of team room_x": the chip already says Team, so drop the hub's word before it.
    if (room?.team && typeof parts[parts.length - 1] === 'string') {
      parts[parts.length - 1] = (parts[parts.length - 1] as string).replace(/\b[Tt]eam $/, '');
    }
    if (!room) {
      parts.push(
        <code key={at} className="sys-id" title={app ? 'This room no longer exists' : undefined}>
          {id}
        </code>,
      );
      continue;
    }
    parts.push(
      <a key={at} className="sys-ref" href={routeHash({ name: 'room', roomId: room.id })} title={`Open ${room.team ? 'the team' : 'the room'}. Its name is ${room.team ? 'written by an agent' : 'the room name'}.`}>
        <span className="sys-ref-kind">{room.team ? 'Team' : 'Room'}</span>
        <q className="sys-ref-name">{shortName(room.name)}</q>
        {room.team && <span className={`team-status team-status-${room.team.status}`}>{TEAM_STATUS_SHORT[room.team.status]}</span>}
      </a>,
    );
  }
  if (last < text.length) parts.push(text.slice(last));
  return <p className="sys-text">{parts}</p>;
}
