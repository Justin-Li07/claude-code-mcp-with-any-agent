// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import { AppController } from '../src/state/appController';
import { isTeamEnded, teamActions, teamHelpers, teamLeadId, teamsOf } from '../src/state/teams';
import { WS, rawSocket, startHarness, waitFor, type Harness } from './helpers';

let h: Harness;
let app: AppController | null = null;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  app?.dispose();
  app = null;
  await h.close();
});

async function code(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return 'ok';
}

describe('teams', () => {
  it('seeds a team in every status, each with its helper', async () => {
    const [rooms, agents] = await Promise.all([h.api.rooms(), h.api.agents()]);
    const teams = teamsOf(rooms, 'tessera-chat-ui');
    expect(new Set(teams.map((t) => t.team.status))).toEqual(new Set(['waiting', 'working', 'paused', 'finished', 'stopped']));
    for (const t of teams) {
      expect(teamHelpers(agents, t.id).length).toBe(1);
      expect(teamLeadId(t)).toBe('claude');
      expect(t.projectPath).toBeTruthy();
    }
    const finished = teams.find((t) => t.team.status === 'finished')!;
    expect(finished.team.summary).toBeTruthy();
    expect(teamActions('paused')).toEqual({ stop: true, continueByMessage: true, changeSettings: true });
    expect(isTeamEnded('stopped')).toBe(true);
    expect(rooms.filter((r) => r.team === null).every((r) => r.webAccess === true)).toBe(true);
  });

  it('a message from the owner continues a paused team', async () => {
    const ws = rawSocket(h.server.wsUrl());
    await ws.opened;
    await h.api.sendMessage('team-dark-theme', { text: '@theme-helper carry on please' });
    await waitFor(
      () => ws.events.some((e) => e.type === 'room.updated' && e.room.id === 'team-dark-theme' && e.room.team?.status === 'working'),
      2000,
      'team working',
    );
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const msgs = await h.api.messages('team-dark-theme');
    expect(msgs.at(-1)!.author.id).toBe('theme-helper');
    ws.close();
  });

  it("stopping the parent stops its running teams and expires their approvals; the parent says so", async () => {
    await h.api.stop('tessera-chat-ui');
    const rooms = await h.api.rooms();
    const st = Object.fromEntries(teamsOf(rooms, 'tessera-chat-ui').map((t) => [t.id, t.team.status]));
    expect(st).toMatchObject({
      'team-message-search': 'stopped',
      'team-dark-theme': 'stopped',
      'team-i18n': 'stopped',
      'team-docs': 'finished',
      'team-perf-audit': 'stopped',
    });
    const pending = await h.api.approvals({ status: 'pending' });
    expect(pending.some((a) => a.roomId.startsWith('team-'))).toBe(false);
    const texts = (await h.api.messages('tessera-chat-ui')).map((m) => m.text);
    expect(texts.some((t) => /^Team \S+ was stopped before it finished\.$/.test(t) && !t.includes('Message search'))).toBe(true);
  });

  it('starts a team with a helper, gives the lead the goal, and finishing posts the summary in the parent', async () => {
    const appWs = rawSocket(h.server.wsUrl());
    await appWs.opened;
    const team = h.server.hub.startTeam('scratchpad', {
      name: 'Naming',
      goal: 'Find three names',
      members: [{ agentId: 'mock-a' }, { name: 'Name helper', provider: 'mock', instructions: 'Suggest names.' }],
      turnLimit: 5,
      startedBy: 'grok',
    });
    expect(team.team).toMatchObject({ parentRoomId: 'scratchpad', status: 'working', turnLimit: 5, branch: null });
    await waitFor(() => appWs.events.some((e) => e.type === 'agent.updated' && e.agent.teamRoomId === team.id), 2000, 'helper');
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    expect((await h.api.messages(team.id)).some((m) => m.author.id === 'mock-a')).toBe(true);
    h.server.hub.finishTeam(team.id, { summary: 'Picked Tessera, Mosaic and Quilt. @gpt please check.' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const parent = await h.api.messages('scratchpad');
    const summary = parent.find((m) => m.text.includes('Team Naming finished'))!;
    expect(summary.author).toMatchObject({ kind: 'agent', id: 'mock-a' });
    // The starter (grok) gets a turn; the mention of gpt in the summary starts none.
    const after = parent.slice(parent.indexOf(summary) + 1);
    expect(after.map((m) => m.author.id)).toEqual(['grok']);
    appWs.close();
  });

  it("pauses a team at its turnLimit and tells the parent", async () => {
    const team = h.server.hub.startTeam('paused-room', {
      name: 'Loopers',
      goal: '@mock-b [mock:loop]',
      members: [{ agentId: 'mock-a' }, { agentId: 'mock-b' }],
      turnLimit: 3,
    });
    await waitFor(() => h.server.hub.idle(), 4000, 'idle');
    const room = (await h.api.rooms()).find((r) => r.id === team.id)!;
    expect(room.team!.status).toBe('paused');
    expect(room.paused).toBe(false);
    const parentTexts = (await h.api.messages('paused-room')).map((m) => m.text);
    expect(parentTexts.some((t) => /^Team \S+ paused after its turn limit/.test(t) && !t.includes('Loopers'))).toBe(true);
  });

  it('refuses to delete a team (or its parent) with uncommitted changes; otherwise deletes rooms and helpers', async () => {
    expect(await code(h.api.deleteRoom('team-message-search'))).toBe('409 uncommitted_changes');
    expect(await code(h.api.deleteRoom('tessera-chat-ui'))).toBe('409 uncommitted_changes');
    expect((await h.api.rooms()).some((r) => r.id === 'team-message-search')).toBe(true);
    const ws = rawSocket(h.server.wsUrl());
    await ws.opened;
    h.server.hub.setUncommitted('team-message-search', false);
    await h.api.deleteRoom('tessera-chat-ui');
    const rooms = await h.api.rooms();
    expect(rooms.some((r) => r.id === 'tessera-chat-ui' || r.team?.parentRoomId === 'tessera-chat-ui')).toBe(false);
    const agents = await h.api.agents();
    expect(agents.some((a) => a.id === 'search-helper' || a.id === 'theme-helper')).toBe(false);
    await waitFor(() => ws.events.filter((e) => e.type === 'room.deleted').length === 6, 2000, 'room.deleted x6');
    expect(ws.events.filter((e) => e.type === 'agent.deleted').length).toBe(5);
    ws.close();
  });

  it('lets the owner change a team room’s access, shareToGitHub and webAccess', async () => {
    const r = await h.api.updateRoom('team-i18n', { access: 'edit', shareToGitHub: true, webAccess: false });
    expect(r).toMatchObject({ access: 'edit', shareToGitHub: true, webAccess: false });
    expect(await code(h.api.updateRoom('team-i18n', { webAccess: 'no' as unknown as boolean }))).toBe('400 invalid_webAccess');
    const created = await h.api.createRoom({ name: 'Sensitive', agentIds: ['claude'], webAccess: false });
    expect(created).toMatchObject({ webAccess: false, shareToGitHub: false, team: null });
    expect((await h.api.createRoom({ name: 'Plain', agentIds: ['claude'] })).webAccess).toBe(true);
  });

  it('a waiting team starts when a working one ends (MAX_ACTIVE_TEAMS)', async () => {
    await h.close();
    h = await startHarness({ maxActiveTeams: 1 });
    expect((await h.api.rooms()).find((r) => r.id === 'team-i18n')!.team!.status).toBe('waiting');
    await h.api.stop('team-message-search');
    const rooms = await h.api.rooms();
    expect(rooms.find((r) => r.id === 'team-i18n')!.team!.status).toBe('working');
  });

  it('AppController keeps team rooms and helpers live', async () => {
    app = new AppController(h.api, h.server.wsUrl(), WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    const before = teamsOf(app.store.get().rooms, 'scratchpad').length;
    const t = h.server.hub.startTeam('scratchpad', { name: 'Live', goal: 'x', members: [{ agentId: 'mock-a' }, { name: 'Live helper', provider: 'claude', instructions: '' }] });
    await waitFor(() => teamsOf(app!.store.get().rooms, 'scratchpad').length === before + 1, 2000, 'team room');
    await waitFor(() => teamHelpers(app!.store.get().agents, t.id).length === 1, 2000, 'helper');
    await app.deleteRoom(t.id);
    await waitFor(() => teamHelpers(app!.store.get().agents, t.id).length === 0, 2000, 'helper deleted');
  });
});
