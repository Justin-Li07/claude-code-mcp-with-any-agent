// What a notice says and where it leads. Notices can show on a locked screen, so they hold only the
// app's own words and agent and room names: never message text, commands, request titles, branch
// names, commit messages or file paths.

import type { AfkStatus, Agent, Room } from '../../api/types';
import { isolateName } from '../../lib/safeText';
import type { Route } from '../../state/hooks';

export const NAME_MAX = 40;

/** One thing to tell the owner. Ids only; names are looked up when the notice is shown. */
export type Item =
  | { key: string; kind: 'approval'; roomId: string; agentId: string; approvalId: string }
  | { key: string; kind: 'turn-failed'; roomId: string; agentId: string }
  | { key: string; kind: 'team-ended'; roomId: string; status: 'finished' | 'stopped' }
  | { key: string; kind: 'away-ended'; roomId: string; status: AfkStatus };
// Commands that wait for the owner (a later slice) belong here as their own kind: add it to this
// union, give it words in `sentence` and `counted`, and raise it in watcher.ts (see "a command waits").

export interface Names {
  rooms: Room[];
  agents: Agent[];
}

export function shortName(name: string): string {
  const chars = Array.from(name);
  // Cut first, then reveal, so half of a joined emoji or flag cannot leave anything invisible.
  return isolateName(chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX).join('')}…` : name);
}

const AWAY: Record<AfkStatus, string> = {
  running: 'ended',
  finished: 'finished',
  stopped: 'stopped',
  limit: 'ended because the agents ran out of usage',
  stuck: 'ended because it got stuck',
};

function sentence(item: Item, names: Names): string {
  const room = names.rooms.find((r) => r.id === item.roomId);
  // A team room's name is written by an agent, and notices can show on a locked screen: name the
  // room the team works for instead.
  const parent = room?.team && names.rooms.find((r) => r.id === room.team!.parentRoomId);
  const where = !room ? 'a room' : !room.team ? shortName(room.name) : parent ? `a team in ${shortName(parent.name)}` : 'a team';
  const who = (id: string) => {
    const agent = names.agents.find((a) => a.id === id);
    return agent ? shortName(agent.name) : 'An agent';
  };
  switch (item.kind) {
    case 'approval':
      return `${who(item.agentId)} is waiting for your approval in ${where}.`;
    case 'turn-failed':
      return `${who(item.agentId)} could not finish a turn in ${where}.`;
    case 'team-ended':
      return `A team has ${item.status === 'finished' ? 'finished' : 'stopped'}${parent ? ` in ${shortName(parent.name)}` : ''}.`;
    case 'away-ended':
      return `Away mode ${AWAY[item.status] ?? 'ended'} in ${where}.`;
  }
}

function counted(items: Item[]): string {
  const part = (kind: Item['kind'], one: string, many: string) => {
    const n = items.filter((i) => i.kind === kind).length;
    return n === 0 ? '' : n === 1 ? one : `${n} ${many}`;
  };
  return [
    part('approval', '1 approval is waiting', 'approvals are waiting'),
    part('turn-failed', '1 turn failed', 'turns failed'),
    part('team-ended', '1 team ended', 'teams ended'),
    part('away-ended', '1 away session ended', 'away sessions ended'),
  ]
    .filter(Boolean)
    .join('. ')
    .concat('.');
}

export interface Content {
  title: string;
  body: string;
  route: Route;
}

/** One notice for one or several things. An approval outranks the rest, since it waits for the owner. */
export function compose(items: Item[], names: Names): Content {
  const approvals = items.filter((i) => i.kind === 'approval');
  const title = approvals.length > 0 ? 'Tessera needs you' : 'Tessera';
  const route: Route =
    approvals.length === 1
      ? { name: 'approvals', focus: approvals[0].approvalId }
      : approvals.length > 1
        ? { name: 'approvals' }
        : { name: 'room', roomId: items[0].roomId };
  return { title, body: items.length === 1 ? sentence(items[0], names) : counted(items), route };
}
