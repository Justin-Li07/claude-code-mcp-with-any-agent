// @vitest-environment node
// Phase 3: AFK mode on the fake hub, through the app's own API client and controllers.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import type { AfkSession } from '../src/api/types';
import { AppController } from '../src/state/appController';
import { RoomController } from '../src/state/roomController';
import { WS, rawSocket, startHarness, waitFor, type Harness } from './helpers';

let h: Harness;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  h = await startHarness({ afkTurnGapMs: 5, afkFinishAfter: 5 });
});
afterEach(async () => {
  for (const d of disposers.splice(0)) d();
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

async function editRoom(name: string, extra: Record<string, unknown> = {}) {
  return h.api.createRoom({ name, projectPath: 'C:\\Users\\owner\\code\\afk-test', agentIds: ['mock-a', 'mock-b'], access: 'edit', ...extra });
}

describe('AFK sessions on the fake hub', () => {
  it('lists seeded sessions newest first, with the hub report split from the lead report', async () => {
    const list = await h.api.afkSessions('tessera-chat-ui');
    expect(list.map((s) => s.status)).toEqual(['finished', 'stopped']);
    const f = list[0];
    expect(f.leadReport).toContain('<script>');
    expect(f.hubReport!.sections.slice(0, 10).map((s) => s.kind)).toEqual(['ending', 'work', 'teams', 'approvals', 'questions', 'decisions', 'blocked', 'reviews', 'lessons', 'turns']);
    // Hub text never carries the agents' words: those are only in quotes.
    for (const sec of f.hubReport!.sections) for (const e of sec.entries) expect(e.text).not.toMatch(/<script>|onerror|javascript:/);
    const running = await h.api.afkSessions('afk-night-shift');
    expect(running[0]).toMatchObject({ status: 'running', publish: 'team-branches', hubReport: null });
  });

  it('refuses each documented case with its code', async () => {
    expect(await code(h.api.startAfk('tessera-release-notes', { goal: 'x' }))).toBe('409 needs_edit_access');
    expect(await code(h.api.startAfk('scratch-not-repo', { goal: 'x' }))).toBe('409 not_a_repository');
    expect(await code(h.api.startAfk('afk-night-shift', { goal: 'x' }))).toBe('409 afk_running');
    const team = (await h.api.rooms()).find((r) => r.team)!;
    expect(await code(h.api.startAfk(team.id, { goal: 'x' }))).toBe('409 team_room');
    const r = await editRoom('AFK refusals');
    expect(await code(h.api.startAfk(r.id, { goal: '' }))).toBe('400 invalid_request');
    expect(await code(h.api.startAfk(r.id, { goal: 'x'.repeat(5001) }))).toBe('400 invalid_request');
    expect(await code(h.api.startAfk(r.id, { goal: 'x', allowedCommands: ['rm -rf (x)'] }))).toBe('400 invalid_request');
    expect(await code(h.api.startAfk(r.id, { goal: 'x', allowedCommands: ['-x'] }))).toBe('400 invalid_request');
    for (const bad of ['npm\u00A0test', 'npm test\u200B'])
      expect(await code(h.api.startAfk(r.id, { goal: 'x', allowedCommands: [bad] }))).toBe('400 invalid_request');
    expect(await code(h.api.startAfk(r.id, { goal: 'x', leadId: 'grok' }))).toBe('400 invalid_lead');
    expect(await code(h.api.startAfk(r.id, { goal: 'x', publish: 'team-branches' }))).toBe('409 sharing_off');
    expect(await code(h.api.stopAfk('afk-2b9x1m'))).toBe('409 afk_ended');
    expect(await code(h.api.stopAfk('afk-nope'))).toBe('404 not_found');
    await h.api.sendMessage(r.id, { text: '@mock-a [mock:slow]' });
    expect(await code(h.api.startAfk(r.id, { goal: 'x' }))).toBe('409 room_busy');
  });

  it('runs a session to finished, with afk.updated on the room and app-wide sockets', async () => {
    const r = await editRoom('AFK run', { shareToGitHub: true });
    const roomWs = rawSocket(h.server.wsUrl(r.id));
    const appWs = rawSocket(h.server.wsUrl());
    await Promise.all([roomWs.opened, appWs.opened]);
    const s = await h.api.startAfk(r.id, { goal: 'Make it better', allowedCommands: ['npm test', 'npm test', '  npm   run lint '], publish: 'team-branches' });
    expect(s).toMatchObject({ status: 'running', leadId: 'mock-a', allowedCommands: ['npm test', 'npm run lint'], publish: 'team-branches' });
    expect(s.branch).toMatch(/^team\/afk-/);
    const ended = await waitFor(
      () => roomWs.events.find((e): e is { type: 'afk.updated'; session: AfkSession } => e.type === 'afk.updated' && e.session.status === 'finished'),
      5000,
      'finished',
    );
    expect(appWs.events.some((e) => e.type === 'afk.updated' && e.session.status === 'finished')).toBe(true);
    const fin = ended.session;
    expect(fin.turnsUsed).toBeGreaterThan(0);
    expect(fin.leadReport).toContain('Done');
    expect(fin.hubReport!.sections.map((x) => x.kind)).toHaveLength(10);
    // The standing approval and the push it covered.
    const all = await h.api.approvals();
    const standing = all.find((a) => a.roomId === r.id && a.push === null && a.title.startsWith('AFK session: push'))!;
    expect(standing.status).toBe('approved');
    const covered = all.filter((a) => a.roomId === r.id && a.push && a.coveredBy === standing.id);
    expect(covered).toHaveLength(1);
    // v1.21: created pushing, with the real hub's note, then approved once the push is confirmed.
    expect(covered[0].note).toBe(`Approved in advance by the AFK session's standing approval ${standing.id}`);
    await waitFor(async () => (await h.api.approvals()).find((a) => a.id === covered[0].id)?.status === 'approved', 4000, 'covered push confirmed');
    // A lesson was recorded, separate from the 100 notes.
    const notes = await h.api.notes(r.id);
    expect(notes.filter((n) => n.lesson)).toHaveLength(1);
    // The goal is posted as the owner's message.
    const msgs = await h.api.messages(r.id, { limit: 200 });
    expect(msgs.some((m) => m.author.kind === 'user' && m.text === 'AFK goal: Make it better')).toBe(true);
    roomWs.close();
    appWs.close();
  });

  it('stops, rests and ends as limit; lessons are edited and cleared', async () => {
    const r = await editRoom('AFK stop');
    const s = await h.api.startAfk(r.id, { goal: 'Wait [mock:idle]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const stopped = await h.api.stopAfk(s.id);
    expect(stopped).toMatchObject({ status: 'stopped', endReason: 'The owner stopped the session.' });
    expect(stopped.hubReport).not.toBeNull();

    const s2 = await h.api.startAfk(r.id, { goal: 'Again [mock:idle]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    h.server.hub.restAgent(r.id, 'mock-a', null);
    expect((await h.api.afkSessions(r.id))[0]).toMatchObject({ id: s2.id, status: 'running', restingAgents: [{ agentId: 'mock-a', until: null }] });
    h.server.hub.restAgent(r.id, 'mock-b', new Date(Date.now() + 60_000).toISOString());
    expect((await h.api.afkSessions(r.id))[0]).toMatchObject({ id: s2.id, status: 'limit' });

    await h.api.startAfk(r.id, { goal: 'Lessons [mock:idle]' });
    const lesson = h.server.hub.recordLesson(r.id, undefined, 'Keep commits small.');
    expect(await code(h.api.updateNote(lesson.id, 'x'.repeat(2000)))).toBe('ok');
    expect(await code(h.api.updateNote(lesson.id, 'x'.repeat(2001)))).toBe('400 invalid_text');
    await h.api.clearLessons(r.id);
    expect((await h.api.notes(r.id)).filter((n) => n.lesson)).toHaveLength(0);
  });

  it('the owner\'s stop cancels turns in the room and its teams, keeps approvals waiting and lists the turns', async () => {
    const r = await editRoom('AFK real stop');
    const s = await h.api.startAfk(r.id, { goal: 'Hold on [mock:idle]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const team = h.server.hub.startTeam(r.id, { name: 'Helpers', goal: '[mock:slow]', members: [{ agentId: 'mock-a' }, { agentId: 'mock-b' }] });
    await h.api.sendMessage(r.id, { text: '@all [mock:slow]' });
    const pending = h.server.hub.requestApproval(r.id, 'mock-b', { title: 'Publish it', details: '' });
    await waitFor(() => !h.server.hub.idle(), 2000, 'turns running');
    await new Promise((x) => setTimeout(x, 100));
    const stopped = await h.api.stopAfk(s.id);
    const ending = stopped.hubReport!.sections.find((x) => x.kind === 'ending')!.entries;
    const turns = ending.filter((e) => /cancelled|dropped/.test(e.text));
    expect(turns.length).toBeGreaterThanOrEqual(3);
    for (const e of turns) {
      expect(e.quote).toMatchObject({ text: '' });
      expect(['mock-a', 'mock-b']).toContain(e.quote!.agentId);
      expect(e.text).not.toMatch(/mock-|Mock/);
    }
    expect(turns.some((e) => e.text.includes('dropped'))).toBe(true);
    expect(turns.some((e) => e.text.includes(team.id))).toBe(true);
    await waitFor(() => h.server.hub.idle(), 3000, 'all turns ended');
    const rooms = await h.api.rooms();
    expect(rooms.find((x) => x.id === team.id)!.team!.status).toBe('stopped');
    expect((await h.api.approvals({ status: 'pending' })).some((a) => a.id === pending.id)).toBe(true);
    expect(stopped.hubReport!.sections.find((x) => x.kind === 'approvals')!.entries.some((e) => e.text.includes(pending.id))).toBe(true);
  });

  it('lists running sessions in every room with one call, and marks standing and covered approvals', async () => {
    const running = await h.api.allAfkSessions({ status: 'running' });
    expect(running.map((x) => x.roomId)).toEqual(['afk-night-shift']);
    expect((await h.api.allAfkSessions()).length).toBeGreaterThan(running.length);
    expect(await code(h.api.allAfkSessions({ status: 'nope' as never }))).toBe('400 invalid_request');
    const all = await h.api.approvals();
    const standing = all.filter((a) => a.standing);
    expect(standing.map((a) => a.id)).toEqual(['appr-afk-standing']);
    expect(all.filter((a) => a.coveredBy === 'appr-afk-standing').map((a) => a.status)).toEqual(['failed', 'approved', 'approved']);
    expect(all.filter((a) => !a.standing).every((a) => typeof a.standing === 'boolean')).toBe(true);
    // An agent's request with the same title is ordinary.
    const fake = h.server.hub.requestApproval('scratchpad', 'grok', { title: "AFK session: push this session's team/... branches", details: '' });
    expect(fake).toMatchObject({ standing: false, coveredBy: null, status: 'pending' });
  });

  it('controllers refetch sessions after a reconnect', async () => {
    const r = await editRoom('AFK reconnect');
    const ctl = new RoomController(r.id, { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [20] });
    const app = new AppController(h.api, h.server.wsUrl(), WS, [20], 0);
    disposers.push(() => ctl.dispose(), () => app.dispose());
    app.start();
    ctl.start();
    await waitFor(() => ctl.state.afkLoaded && app.store.get().afk['afk-night-shift'], 3000, 'loaded');
    expect(app.store.get().afk['afk-night-shift'].status).toBe('running');
    h.server.dropSockets();
    // Changed while both sockets are down: only the refetch can tell them.
    const s = h.server.hub.startAfk(r.id, { goal: 'While away [mock:idle]' });
    await waitFor(() => ctl.state.afk[0]?.id === s.id, 3000, 'room refetch');
    await waitFor(() => app.store.get().afk[r.id]?.id === s.id, 3000, 'app refetch');
    // One call for every room, not one per room.
    const perRoom = h.logs.filter((l) => /^GET \/api\/rooms\/[^/]+\/afk /.test(l) && !l.includes(r.id));
    expect(perRoom).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith('GET /api/afk ')).length).toBeGreaterThanOrEqual(2);
  });
});
