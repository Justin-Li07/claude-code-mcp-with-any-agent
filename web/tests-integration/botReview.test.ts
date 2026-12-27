// @vitest-environment node
// Contract v1.34: Grok Bot code before it is merged, on the fake hub, through the app's own client.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import { RoomController } from '../src/state/roomController';
import { ACCEPT_PHRASE } from '../src/features/botReview/types';
import { BLOCKED_ROOM, BLOCKED_TOO_ROOM, COMMITS, DIFF_PAGE_CHARS, HOSTILE_PATHS, REVIEW_ROOM } from '../fake-server/botReview';
import { WS, rawSocket, startHarness, waitFor, type Harness } from './helpers';

let h: Harness;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  h = await startHarness();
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

function openRoom(id: string) {
  const c = new RoomController(id, { api: h.api, wsUrl: (r) => h.server.wsUrl(r), WebSocketImpl: WS, delays: [20] });
  disposers.push(() => c.dispose());
  c.start();
  return c;
}

describe('waiting commits on the fake hub', () => {
  it('lists every state, and nothing for an ordinary room', async () => {
    const list = await h.api.botCommits(REVIEW_ROOM);
    expect(list.map((c) => c.state)).toEqual(['waiting', 'reviewed', 'reviewed', 'conflict']);
    expect(list[3]).toMatchObject({ totalFiles: 450 });
    expect(list[3].files).toHaveLength(200);
    expect(await h.api.botCommits('photo-sorter')).toEqual([]);
    expect(await code(h.api.botCommits('no-such-room'))).toBe('404 not_found');
  });

  it('takes every hostile path back unchanged', async () => {
    const [c] = await h.api.botCommits(REVIEW_ROOM);
    for (const path of Object.values(HOSTILE_PATHS)) {
      expect(c.files.map((f) => f.path)).toContain(path);
      const r = await h.api.botCommitPage(REVIEW_ROOM, c.commit, { file: path });
      expect(r).toMatchObject({ file: path, commit: c.commit, page: 1 });
      expect(r.diff).toContain('@@');
    }
  });

  it('pages files and diffs', async () => {
    const third = await h.api.botCommitPage(REVIEW_ROOM, COMMITS.conflict, { page: 3 });
    expect(third).toMatchObject({ pages: 3, totalFiles: 450 });
    expect(third.files).toHaveLength(50);
    const one = await h.api.botCommitPage(REVIEW_ROOM, COMMITS.waiting, { file: 'src/many-pages.ts' });
    expect(one.pages).toBeGreaterThan(1);
    expect(one.diff).toHaveLength(DIFF_PAGE_CHARS);
    expect(await code(h.api.botCommitPage(REVIEW_ROOM, COMMITS.waiting, { file: 'src/many-pages.ts', page: 99 }))).toBe('400 invalid_request');
  });

  it('refetches after a reconnect, and an older hub gives an empty list without an error', async () => {
    const c = openRoom(REVIEW_ROOM);
    await waitFor(() => c.state.loaded && c.state.botCommits.length === 4);
    h.server.failNext({ path: `/api/rooms/${REVIEW_ROOM}/bot-commits`, status: 404, code: 'not_found' });
    h.server.dropSockets(REVIEW_ROOM);
    await waitFor(() => c.state.botCommits.length === 0);
    expect(c.state.botCommitsFailed).toBe(false);
    h.server.dropSockets(REVIEW_ROOM);
    await waitFor(() => c.state.botCommits.length === 4);
  });

  it('a replaced commit arrives on the room’s and the app-wide socket; the old one is gone', async () => {
    const appWide = rawSocket(h.server.wsUrl());
    disposers.push(appWide.close);
    await appWide.opened;
    const c = openRoom(REVIEW_ROOM);
    await waitFor(() => c.state.conn === 'live');
    h.server.hub.botReview.control({ op: 'replace', commit: COMMITS.waiting, to: '99'.repeat(20) });
    await waitFor(() => c.state.botCommits.some((x) => x.commit === '99'.repeat(20)));
    expect(c.state.botCommits.some((x) => x.commit === COMMITS.waiting)).toBe(false);
    await waitFor(() => appWide.events.some((e) => e.type === 'bot-commits.updated' && e.roomId === REVIEW_ROOM));
    await expect(c.botCommitPage(COMMITS.waiting, { page: 1 })).rejects.toMatchObject({ status: 404 });
  });
});

describe('accept on the fake hub', () => {
  it('needs the full hash, the exact text and state in_folder', async () => {
    const bad = (commit: string, confirm: string) => code(h.api.acceptBotCommit(BLOCKED_ROOM, commit, confirm as typeof ACCEPT_PHRASE));
    expect(await bad(COMMITS.inFolder.slice(0, 12), ACCEPT_PHRASE)).toBe('400 confirmation_needed');
    expect(await bad(COMMITS.inFolder, 'yes')).toBe('400 confirmation_needed');
    for (const c of [COMMITS.waiting, COMMITS.reviewed, COMMITS.conflict]) expect(await code(h.api.acceptBotCommit(REVIEW_ROOM, c, ACCEPT_PHRASE))).toBe('409 not_in_folder');
    expect(await h.api.botCommits(BLOCKED_ROOM)).toHaveLength(2);
  });

  it('counts for that commit in every room', async () => {
    const other = openRoom(BLOCKED_TOO_ROOM);
    await waitFor(() => other.state.conn === 'live' && other.state.botCommits.length === 1);
    await h.api.acceptBotCommit(BLOCKED_ROOM, COMMITS.inFolder, ACCEPT_PHRASE);
    await waitFor(() => other.state.botCommits.length === 0);
    expect((await h.api.botCommits(BLOCKED_ROOM)).map((c) => c.commit)).toEqual([COMMITS.noFiles]);
    expect(await code(h.api.acceptBotCommit(BLOCKED_ROOM, COMMITS.inFolder, ACCEPT_PHRASE))).toBe('409 not_in_folder');
  });
});
