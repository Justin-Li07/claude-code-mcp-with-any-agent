import type { AfkSession, Agent, Approval, Room } from '../../api/types';
import { isolateName } from '../../lib/safeText';

export interface DeleteContext {
  rooms: Room[];
  /** Approvals the app holds (any status); only pending ones by this agent count. */
  approvals: Approval[];
  agents: Agent[];
  /** Names for room ids the rooms list may not hold. */
  roomNames?: Record<string, string>;
  /** Away mode sessions the app knows of; only running ones led by this agent count. */
  afk?: AfkSession[];
}

export interface DeleteText {
  /** What happens, only what applies as far as the app knows. */
  items: string[];
  /** Grok Bot only. */
  grokbot: null | { otherBots: boolean };
}

function list(names: string[]): string {
  const n = names.map((x) => `“${isolateName(x)}”`);
  if (n.length <= 1) return n.join('');
  return `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

const ACTIVE_TEAM = ['working', 'waiting', 'paused'];

/** Plain words for the delete confirmation, following contract v1.20 "One-button agents". */
export function deleteConsequences(a: Agent, ctx: DeleteContext): DeleteText {
  const items: string[] = [];
  const roomName = (id: string) => ctx.rooms.find((r) => r.id === id)?.name ?? ctx.roomNames?.[id] ?? id;
  if (a.status === 'busy' || a.busyRoomIds.length) {
    const where = a.busyRoomIds.length ? ` in ${list(a.busyRoomIds.map(roomName))}` : '';
    items.push(`Its turn that is running now${where} is cancelled. The reply so far stays, marked as stopped.`);
  }
  const rooms = ctx.rooms.filter((r) => r.team === null && r.agentIds.includes(a.id));
  if (rooms.length) items.push(`It leaves ${rooms.length === 1 ? 'the room' : `${rooms.length} rooms:`} ${list(rooms.map((r) => r.name))}.`);
  // Contract v1.27: leadId says who leads a team. It is not always startedBy.
  const led = ctx.rooms.filter((r) => r.team && r.team.leadId === a.id && ACTIVE_TEAM.includes(r.team.status));
  const teams = ctx.rooms.filter((r) => r.team && r.agentIds.includes(a.id) && !led.includes(r));
  if (teams.length) items.push(`It leaves ${teams.length === 1 ? 'the team' : `${teams.length} teams:`} ${list(teams.map((r) => r.name))}.`);
  for (const r of led)
    items.push(`It leads the team ${list([r.name])}, so that team stops, because no one else can finish it. The team’s work so far is kept.`);
  // leadId null: the hub has no record of the lead, so only a member of an unfinished team is told.
  for (const r of teams)
    if (r.team!.leadId === null && ACTIVE_TEAM.includes(r.team!.status))
      items.push(`Tessera does not know who leads the team ${list([r.name])}, so it cannot say whether deleting this agent stops that team.`);
  // Contract: deleting the lead of a running AFK session ends it as if the owner had stopped it.
  for (const s of (ctx.afk ?? []).filter((x) => x.status === 'running' && x.leadId === a.id))
    items.push(
      `It leads away mode in ${list([roomName(s.roomId)])}, so that session stops as if you had pressed Stop: its turns are cancelled and the teams it started stop. Files already changed stay in its worktree.`,
    );
  const waiting = ctx.approvals.filter((x) => x.status === 'pending' && x.agentId === a.id).length;
  if (waiting) items.push(`${waiting === 1 ? 'Its waiting approval request expires' : `Its ${waiting} waiting approval requests expire`}.`);
  if (a.provider === 'grokbot') items.push('Its stored webhook key is deleted here, and the app never calls its webhook again.');
  items.push('Its past messages stay, with its name, and any files it changed stay as they are.');
  const otherBots = ctx.agents.some((x) => x.provider === 'grokbot' && x.id !== a.id);
  return { items, grokbot: a.provider === 'grokbot' ? { otherBots } : null };
}
