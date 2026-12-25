// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import { isEnforced } from '../src/api/types';
import { AppController, approvalsForRoom, pendingApprovals } from '../src/state/appController';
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

describe('approvals (REST)', () => {
  it('seeds pending approvals of both kinds and a history in every status, newest first', async () => {
    const pending = await h.api.approvals({ status: 'pending' });
    expect(pending.some((a) => isEnforced(a))).toBe(true);
    expect(pending.some((a) => !isEnforced(a))).toBe(true);
    expect(pending.every((a) => a.status === 'pending' && a.decidedAt === null)).toBe(true);
    const all = await h.api.approvals();
    expect(new Set(all.map((a) => a.status))).toEqual(new Set(['pending', 'approved', 'rejected', 'expired', 'failed']));
    const times = all.map((a) => a.createdAt);
    expect(times).toEqual(times.slice().sort().reverse());
    expect(await code(h.api.approvals({ status: 'bogus' as 'pending' }))).toBe('400 invalid_status');
  });

  it("returns the hub's diff for a push, complete file list, possibly cut patch; 404 no_diff otherwise", async () => {
    const d = await h.api.approvalDiff('appr-search-push');
    expect(d.approvalId).toBe('appr-search-push');
    expect(d.files.map((f) => f.path)).toContain('package.json');
    expect(d.truncated).toBe(false);
    expect(d.patch).toMatch(/^diff --git/);
    const cut = await h.api.approvalDiff('appr-theme-push');
    const appr = (await h.api.approvals()).find((a) => a.id === 'appr-theme-push')!;
    expect(cut.truncated).toBe(true);
    expect(cut.files.map((f) => f.path)).toEqual(appr.push!.files);
    expect(cut.files.some((f) => f.binary)).toBe(true);
    expect(cut.files.some((f) => f.status === 'renamed' && f.oldPath)).toBe(true);
    expect(cut.base).not.toBeNull();
    expect(await code(h.api.approvalDiff('appr-release-post'))).toBe('404 no_diff');
    expect(await code(h.api.approvalDiff('nope'))).toBe('404 not_found');
  });

  it('approving a push reports it in the room, gives the agent a turn, and can be decided once', async () => {
    const roomWs = rawSocket(h.server.wsUrl('team-message-search'));
    const appWs = rawSocket(h.server.wsUrl());
    const otherWs = rawSocket(h.server.wsUrl('scratchpad'));
    await Promise.all([roomWs.opened, appWs.opened, otherWs.opened]);
    const a = await h.api.decideApproval('appr-search-push', { decision: 'approve', note: 'Go ahead.' });
    expect(a).toMatchObject({ status: 'approved', note: 'Go ahead.' });
    // v1.21: pushing arrives as an event before the answer, which comes only after the push.
    const statuses = appWs.events.filter((e) => e.type === 'approval.updated' && e.approval.id === 'appr-search-push').map((e) => (e as { approval: { status: string } }).approval.status);
    expect(statuses).toEqual(['pushing', 'approved']);
    expect(a.decidedAt).toBeTruthy();
    await waitFor(() => roomWs.events.some((e) => e.type === 'approval.updated'), 2000, 'room event');
    await waitFor(() => appWs.events.some((e) => e.type === 'approval.updated'), 2000, 'app event');
    expect(otherWs.events.some((e) => e.type === 'approval.updated')).toBe(false);
    await waitFor(
      () => roomWs.events.some((e) => e.type === 'message.updated' && e.message.author.id === 'claude' && e.message.status === 'complete'),
      3000,
      'agent turn after the decision',
    );
    const texts = (await h.api.messages('team-message-search')).map((m) => m.text);
    expect(texts.some((t) => /^The owner approved request \S+ from [^\n]+\. The hub pushed commit [0-9a-f]{40} to the branch of team \S+\. The owner's note: Go ahead\.$/.test(t))).toBe(true);
    expect(await code(h.api.decideApproval('appr-search-push', { decision: 'reject' }))).toBe('409 already_decided');
    expect(await code(h.api.decideApproval('appr-release-post', { decision: 'maybe' as 'approve' }))).toBe('400 invalid_decision');
    roomWs.close();
    appWs.close();
    otherWs.close();
  });

  it('rejects with a note, and a push that would need a force-push fails', async () => {
    const r = await h.api.decideApproval('appr-release-post', { decision: 'reject', note: 'Not yet.' });
    expect(r).toMatchObject({ status: 'rejected', note: 'Not yet.' });
    const f = await h.api.decideApproval('appr-theme-push', { decision: 'approve' });
    expect(f.status).toBe('failed');
    expect(f.note).toMatch(/^Push failed: /);
    const texts = (await h.api.messages('team-dark-theme')).map((m) => m.text);
    expect(texts.some((t) => /^The owner approved request \S+ from .+, but the push failed\. Reason: /.test(t))).toBe(true);
  });

  it('a push the hub could not confirm keeps the owner note, then the hub reason', async () => {
    await fetch(`${h.server.url}/__fake/fail-push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvalId: 'appr-search-push', how: 'unconfirmed' }) });
    const a = await h.api.decideApproval('appr-search-push', { decision: 'approve', note: 'ok' });
    expect(a.status).toBe('failed');
    expect(a.note).toMatch(/^ok\n\nPush not confirmed: .*could not confirm whether commit [0-9a-f]{40} reached the remote/);
    const texts = (await h.api.messages('team-message-search')).map((m) => m.text);
    expect(texts.some((t) => t.includes('but the hub could not confirm whether the push reached the remote. Reason: '))).toBe(true);
  });

  it('stopping a room expires its pending approvals', async () => {
    await h.api.stop('grok-bot-research');
    const a = (await h.api.approvals()).find((x) => x.id === 'appr-grokbot-branch')!;
    expect(a.status).toBe('expired');
    expect(await code(h.api.decideApproval(a.id, { decision: 'approve' }))).toBe('409 already_decided');
  });

  it('agents ask with request_approval ([mock:approval]); one pending per agent per room', async () => {
    await h.api.sendMessage('mock-playground', { text: '@mock-a [mock:approval Publish the npm package]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const mine = (await h.api.approvals({ status: 'pending' })).filter((a) => a.roomId === 'mock-playground');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ agentId: 'mock-a', push: null, title: 'Publish the npm package' });
    await h.api.sendMessage('mock-playground', { text: '@mock-a [mock:approval Again]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const last = (await h.api.messages('mock-playground')).at(-1)!;
    expect(last.text).toMatch(/could not ask for approval/);
  });

  it('share_branch ([mock:share]) commits and asks to push the team branch, with a diff', async () => {
    // Only the owner turns sharing on; a team starts with its parent's setting.
    await h.api.updateRoom('tessera-chat-ui', { shareToGitHub: true });
    const team = h.server.hub.startTeam('tessera-chat-ui', {
      name: 'Share test',
      goal: 'Try sharing',
      members: [{ agentId: 'mock-a' }],
    });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    await h.api.sendMessage(team.id, { text: '@mock-a [mock:share Add the feature]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const a = (await h.api.approvals({ status: 'pending' })).find((x) => x.roomId === team.id)!;
    expect(a.push?.branch).toBe(team.team!.branch);
    expect(a.push?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect((await h.api.approvalDiff(a.id)).files.length).toBe(a.push!.files.length);
  });
});

describe('approvals (AppController)', () => {
  it('loads pending on sync, follows events, decides, and loads history', async () => {
    app = new AppController(h.api, h.server.wsUrl(), WS, [20]);
    app.start();
    await waitFor(() => app!.store.get().conn === 'live', 3000, 'live');
    let s = app.store.get();
    expect(pendingApprovals(s).length).toBe(4);
    expect(pendingApprovals(s, 'team-message-search').map((a) => a.id)).toEqual(['appr-search-push']);
    // A new request from an agent arrives as an event.
    h.server.hub.requestApproval('scratchpad', 'grok', { title: 'Post on the forum', details: 'A short post.' });
    await waitFor(() => pendingApprovals(app!.store.get(), 'scratchpad').length === 1, 2000, 'event');
    // Deciding updates the store at once.
    await app.decideApproval('appr-release-post', { decision: 'approve' });
    s = app.store.get();
    expect(approvalsForRoom(s, 'tessera-release-notes')[0].status).toBe('approved');
    expect(pendingApprovals(s).some((a) => a.id === 'appr-release-post')).toBe(false);
    const diff = await app.approvalDiff('appr-search-push');
    expect(diff.files.length).toBeGreaterThan(0);
    await app.loadApprovalHistory();
    s = app.store.get();
    expect(s.approvalHistoryLoaded).toBe(true);
    expect(s.approvals.some((a) => a.status === 'expired')).toBe(true);
  });
});
