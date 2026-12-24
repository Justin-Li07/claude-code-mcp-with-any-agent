// Teams (phase 2) are rooms whose `team` is set. These selectors work on the app-wide room and
// agent lists, so the sidebar, the parent room and the team room all read one source of truth.

import type { Agent, Room, Team, TeamStatus } from '../api/types';

export type TeamRoom = Room & { team: Team };

export function isTeam(r: Room): r is TeamRoom {
  return r.team !== null;
}

/** Teams started from `parentRoomId`, oldest first. */
export function teamsOf(rooms: Room[], parentRoomId: string): TeamRoom[] {
  return rooms
    .filter(isTeam)
    .filter((r) => r.team.parentRoomId === parentRoomId)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

/** The parent of a team room, if it is still in the list. */
export function parentOf(rooms: Room[], team: Room): Room | null {
  if (!team.team) return null;
  return rooms.find((r) => r.id === team.team!.parentRoomId) ?? null;
}

/** Helpers that belong to this team room (Agent.teamRoomId). */
export function teamHelpers(agents: Agent[], teamRoomId: string): Agent[] {
  return agents.filter((a) => a.teamRoomId === teamRoomId);
}

/** The lead is the first member, which is the first agent in the team room's agentIds. */
export function teamLeadId(team: Room): string | null {
  return team.team ? team.agentIds[0] ?? null : null;
}

/** Teams still able to run turns. */
export function isTeamActive(status: TeamStatus): boolean {
  return status === 'waiting' || status === 'working' || status === 'paused';
}

/** Stopped and finished teams cannot be restarted; the owner can still read them. */
export function isTeamEnded(status: TeamStatus): boolean {
  return status === 'finished' || status === 'stopped';
}

/** Plain words for each status, for badges and screen readers. */
export const TEAM_STATUS_LABEL: Record<TeamStatus, string> = {
  waiting: 'Waiting to start',
  working: 'Working',
  paused: 'Paused: send a message in the team to continue',
  finished: 'Finished',
  stopped: 'Stopped',
};

/** What the owner can do with a team in each status. Calls: api.stop(roomId), sendMessage, updateRoom. */
export function teamActions(status: TeamStatus): { stop: boolean; continueByMessage: boolean; changeSettings: boolean } {
  return {
    stop: isTeamActive(status),
    continueByMessage: status === 'paused',
    changeSettings: isTeamActive(status),
  };
}

/** One or two words for the sidebar. */
export const TEAM_STATUS_SHORT: Record<TeamStatus, string> = {
  waiting: 'waiting',
  working: 'working',
  paused: 'paused',
  finished: 'done',
  stopped: 'stopped',
};
