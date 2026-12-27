// Grok Bot code that is already in a room's folder although nobody reviewed it (contract v1.34,
// "Code already in the folder"): merged by an earlier version of the hub, or brought in some other
// way. No local agent takes a turn there until it is gone or the owner accepts it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AfkSession, BotCommit, Message, Room } from '../src/types.js';
import { ask, BotFixture, BRANCH, git, type Reply } from './bot-helpers.js';
import { createRoom, messages, until } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });
const f = new BotFixture().install();
const KEY = 'unreviewed_grokbot_commits';

/** A record as hub versions 1.31 to 1.33 wrote it. */
const old = (project: string, commit: string, more: Record<string, unknown> = {}) => ({ commit, commonDir: path.join(project, '.git'), branch: BRANCH, mergedBy: 'mock-a', roomId: 'gone', at: '2026-12-26T00:00:00.000Z', merged: true, merging: [], ...more });
const setOld = (list: unknown[]) => f.t.app.store.setMeta(KEY, JSON.stringify(list));

/** Asks an agent for a turn: whether it got one, or the reason it did not. */
async function tries(roomId: string, agentId = 'mock-a'): Promise<string> {
  f.plan = [async () => 'hi'];
  const m = (await f.t.api<Message>('POST', `/api/rooms/${roomId}/messages`, { text: `@${agentId} hello` })).body;
  const reply = await until(async () => (await messages(f.t, roomId)).find((x) => x.replyTo === m.id && x.status !== 'streaming'), 30_000);
  const ran = f.inputs.some((i) => i.trigger.id === m.id);
  expect(ran).toBe(reply.status === 'complete');
  return ran ? 'ran' : reply.error!;
}
const accept = (roomId: string, body: unknown) => f.t.api<{ error?: { code: string } } | null>('POST', `/api/rooms/${roomId}/bot-commits/accept`, body);

describe('unreviewed Grok Bot code already in a folder', () => {
  it('stops local agents in every room and clone that has it, until the owner accepts that commit', async () => {
    const t = await f.start();
    const project = f.repo();
    const before = git(project, 'rev-parse', 'HEAD').trim();
    const sha = f.botCommit(project);
    const remote = git(project, 'remote', 'get-url', 'origin').trim();
    const clone = path.join(path.dirname(project), 'clone');
    git(path.dirname(project), 'clone', '-q', '-b', BRANCH, remote, clone);
    const room = await createRoom(t, { name: 'Main', projectPath: project, access: 'edit' });
    const cloned = await createRoom(t, { name: 'Clone', projectPath: clone, access: 'read' });
    const other = await createRoom(t, { name: 'Other', projectPath: f.repo(), access: 'edit' });
    const none = await createRoom(t, { name: 'None' });
    setOld([old(project, sha, { before, after: sha })]);
    // The main checkout does not have the commit yet, the clone has.
    expect(await tries(room.id)).toBe('ran');
    const why = await tries(cloned.id);
    expect(why).toContain(`This room's folder contains Grok Bot code that nobody reviewed (commit ${sha.slice(0, 12)})`);
    git(project, 'pull', '-q', '--no-rebase', 'origin', BRANCH);
    expect(await tries(room.id)).toContain('nobody reviewed');
    expect(await tries(other.id)).toBe('ran');
    expect(await tries(none.id)).toBe('ran');

    // The owner sees it, with its files and their text.
    const url = `/api/rooms/${room.id}/bot-commits`;
    const list = (await t.api<BotCommit[]>('GET', url)).body;
    expect(list).toMatchObject([{ roomId: room.id, commit: sha, branch: BRANCH, state: 'in_folder', reviewerId: null, totalFiles: 2 }]);
    // All rooms together: the clone has it too, the other rooms do not.
    const all = (await t.api<BotCommit[]>('GET', '/api/bot-commits')).body;
    expect(all.map((c) => [c.roomId, c.commit, c.state]).sort()).toEqual([room.id, cloned.id].sort().map((id) => [id, sha, 'in_folder']));
    expect(all).toContainEqual(list[0]);
    expect(list[0]!.files[0]).toEqual({ path: 'package.json', status: 'modified', review: 'package' });
    expect((await t.api<{ diff: string }>('GET', `${url}/${sha}/diff?file=bot.js`)).body.diff).toContain('+console.log("bot")');
    // Accepting takes the full hash and the exact words, and only the owner's browser can do it.
    for (const body of [{}, { commit: sha }, { commit: sha, confirm: true }, { commit: sha.slice(0, 12), confirm: 'accept unreviewed code' }, { confirm: 'accept unreviewed code' }])
      expect(await accept(room.id, body)).toMatchObject({ status: 400, body: { error: { code: 'confirmation_needed' } } });
    expect(await accept(room.id, { commit: 'a'.repeat(40), confirm: 'accept unreviewed code' })).toMatchObject({ status: 409, body: { error: { code: 'not_in_folder' } } });
    const token = f.hub.issueTurnToken('mock-a', room.id);
    expect((await t.api('POST', `${url}/accept`, { commit: sha, confirm: 'accept unreviewed code' }, { authorization: `Bearer ${token}` })).status).toBe(401);
    expect(await tries(room.id)).toContain('nobody reviewed');
    expect((await accept(room.id, { commit: sha, confirm: 'accept unreviewed code' })).status).toBe(204);
    expect(await tries(room.id)).toBe('ran');
    expect(await tries(cloned.id)).toBe('ran');
    expect((await t.api('GET', url)).body).toEqual([]);
  });

  it('counts a merge that is not finished, ends when the code is gone, and refuses when Git cannot tell', async () => {
    const t = await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const room = await createRoom(t, { name: 'Main', projectPath: project, access: 'edit' });
    const { room: afkRoom, first } = await f.session(project);
    const git1 = f.hub.afkRunning.get(afkRoom.id).git;
    const problem = (id: string) => f.hub.unreviewedProblem(t.app.store.getRoom(id)) as Promise<string | null>;
    setOld([old(project, sha)]);
    expect([await problem(room.id), await problem(afkRoom.id)]).toEqual([null, null]);
    for (const [cwd, id] of [[project, room.id], [first.cwd, afkRoom.id]] as const) {
      git(cwd, 'fetch', '-q', 'origin', BRANCH);
      git(cwd, 'merge', '-q', '--no-ff', '--no-commit', sha);
      expect(await problem(id)).toContain('nobody reviewed (commit');
      git(cwd, 'merge', '--abort');
      expect(await problem(id)).toBe(null);
    }
    // An older hub that was stopped inside a merge recorded the folder; files of it may be left.
    setOld([old(project, sha, { merged: false, merging: [git1.root] })]);
    expect(await problem(afkRoom.id)).toBe(null);
    writeFileSync(path.join(first.cwd, 'bot.js'), 'half');
    expect(await problem(afkRoom.id)).toContain('nobody reviewed (commit');
    rmSync(path.join(first.cwd, 'bot.js'));
    // A commit Git cannot read: refused, not taken as "not there".
    const object = path.join(project, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
    if (!existsSync(object)) mkdirSync(path.dirname(object), { recursive: true });
    else chmodSync(object, 0o644);
    writeFileSync(object, 'junk');
    for (const id of [room.id, afkRoom.id]) expect(await problem(id)).toContain('The hub could not tell whether');
    expect(await tries(room.id)).toContain('The hub could not tell whether');
  });

  it('merge_bot_branch that names such a commit records it and ends the turn; code of the owner or the hub is fine', async () => {
    const t = await f.start();
    const project = f.repo();
    const base = git(project, 'rev-parse', 'HEAD').trim();
    const sha = f.botCommit(project);
    const seen: Reply[] = [];
    f.plan = [
      async (input, tool) => {
        const at = async (commit: string, branch: string) => {
          git(input.cwd, 'push', '-q', '-f', 'origin', `${commit}:refs/heads/${branch}`);
          return tool('merge_bot_branch', { branch, commit });
        };
        // A bot that changed nothing names the owner's commit, or one the hub made.
        seen.push(await at(base, 'grokbot/bot/none'));
        writeFileSync(path.join(input.cwd, 'work.txt'), 'x');
        const shared = await tool('share_branch', { message: 'work' });
        seen.push(await at(shared.json.push.commit, 'grokbot/bot/same'));
        // The agent's own permissions let it fetch and merge the bot's branch by itself.
        git(input.cwd, 'fetch', '-q', 'origin', BRANCH);
        git(input.cwd, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
        await ask(() => sha, seen)(input, tool);
        await new Promise(() => {}); // the turn would go on
      },
    ];
    const { room, first } = await f.session(project);
    await until(() => seen.length === 3, 60_000);
    expect(seen[0]!.json).toEqual({ merged: true, status: 'merged', commit: base, files: [], totalFiles: 0, conflicts: [], reviewerId: null });
    expect(seen[1]!.json).toMatchObject({ merged: true, status: 'merged' });
    expect(seen[2]!.text).toMatch(/^unreviewed_in_folder/);
    await until(async () => (await messages(t, room.id)).find((m) => m.id === first.messageId)?.status === 'stopped', 20_000);
    await f.note(room.id, 'is already in this room\'s folder, and nobody reviewed it');
    const reason = await tries(room.id, 'mock-b');
    expect(reason).toContain('nobody reviewed');
    expect(f.inputs.filter((i) => i.roomId === room.id)).toHaveLength(1);
    expect((await t.api<BotCommit[]>('GET', `/api/rooms/${room.id}/bot-commits`)).body).toMatchObject([{ commit: sha, state: 'in_folder', requestedBy: 'mock-a', totalFiles: 2 }]);
  });

  it('survives a restart: a later session whose worktree has the commit starts no agent', async () => {
    const dataDir = mkdtempSync(path.join(f.base, 'data-'));
    await f.start({ dataDir });
    const project = f.repo();
    const sha = f.botCommit(project);
    setOld([old(project, sha)]);
    const room: Room = await createRoom(f.t, { name: 'Main', projectPath: project, access: 'edit' });
    await f.close();
    git(project, 'pull', '-q', '--no-rebase', 'origin', BRANCH);
    const t = await f.start({ dataDir });
    const s = (await t.api<AfkSession>('POST', `/api/rooms/${room.id}/afk`, { goal: 'g', allowedCommands: ['npm test'] })).body;
    // Three failed turns in a row end the session; no agent was started in it.
    await until(async () => (await t.api<AfkSession[]>('GET', `/api/rooms/${room.id}/afk`)).body.find((x) => x.id === s.id)?.status === 'stuck', 60_000);
    expect(f.inputs).toEqual([]);
    await f.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
});
