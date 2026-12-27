// "Review first, merge after" (contract v1.34): a Grok Bot's commit reaches a working folder only
// after a local agent reviewed that exact commit in a turn of its own, without commands. Scripted
// mock agents and local bare repositories only.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { TurnInput } from '../src/adapters/types.js';
import { resolveLaunch, runProcess } from '../src/spawn.js';
import type { AfkSession, BotCommit, BotCommitPage, Room } from '../src/types.js';
import { ask, BotFixture, BRANCH, git, review, type Reply } from './bot-helpers.js';
import { createRoom, messages, openSocket, until } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });
const f = new BotFixture().install();
const has = (i: TurnInput, file = 'bot.js') => existsSync(path.join(i.cwd, file));

describe('review first, merge after', () => {
  it('the code reaches the folder only after another agent reviewed it in a read-only turn', async () => {
    const t = await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const asked: Reply[] = [];
    const seen: Record<string, Reply> = {};
    let during: { inFolder: boolean; known: boolean } | null = null;
    f.plan = [
      async (input, tool) => {
        // An ordinary turn cannot read or review anything of it.
        seen.early = await tool('review_diff');
        await ask(() => sha, asked)(input, tool);
        seen.normal = await tool('record_review', { commit: sha, summary: 'trust me' });
        expect(has(input)).toBe(false);
      },
      async (input, tool) => {
        let known = true;
        try {
          git(input.cwd, 'cat-file', '-e', sha);
        } catch {
          known = false;
        }
        during = { inFolder: has(input), known };
        seen.list = await tool('review_diff');
        seen.diff = await tool('review_diff', { file: 'package.json' });
        for (const [name, args] of [
          ['post_message', { text: 'x' }],
          ['merge_bot_branch', { branch: BRANCH, commit: sha }],
          ['share_branch', { message: 'x' }],
          ['remember', { text: 'x' }],
          ['finish_afk', { report: 'x' }],
        ] as const)
          seen[name] = await tool(name, args);
        seen.nofile = await tool('review_diff', { file: 'nope' });
        seen.nopage = await tool('review_diff', { page: 2 });
        seen.long = await tool('record_review', { commit: sha, summary: 'x'.repeat(2001) });
        seen.wrong = await tool('record_review', { commit: 'a'.repeat(40), summary: 'x' });
        seen.ok = await tool('record_review', { commit: sha, summary: '@mock-a read every file' });
        expect(has(input)).toBe(false); // still not there while this turn runs
      },
    ];
    const { room, first } = await f.session(project);
    expect(first).toMatchObject({ agentId: 'mock-a', reviewTurn: false, access: 'edit', allowedCommands: ['npm test'] });
    const second = await f.turn(room.id, 1);
    expect(second).toMatchObject({ agentId: 'mock-b', reviewTurn: true, access: 'read', allowedCommands: [], webAccess: false });
    expect(second.prompt).toContain(`read the Grok Bot commit ${sha}`);
    expect(second.prompt).not.toContain('merge_bot_branch');
    // The agent that asked continues once the hub has merged it, with its normal permissions.
    const third = await f.turn(room.id, 2);
    expect(third).toMatchObject({ agentId: 'mock-a', reviewTurn: false, access: 'edit', allowedCommands: ['npm test'] });
    expect(third.trigger.text).toContain(`Merged the reviewed Grok Bot commit ${sha}`);
    expect(has(third)).toBe(true);
    expect(git(third.cwd, 'merge-base', '--is-ancestor', sha, 'HEAD')).toBe('');

    expect(during).toEqual({ inFolder: false, known: false });
    expect(seen.early!.text).toMatch(/^not_in_review/);
    expect(seen.normal!.text).toMatch(/^not_in_review/);
    const files = [{ path: 'package.json', status: 'modified', review: 'package' }, { path: 'bot.js', status: 'added', review: null }];
    expect(asked[0]!.json).toEqual({ merged: false, status: 'waiting', commit: sha, files, totalFiles: 2, conflicts: [], reviewerId: 'mock-b' });
    expect(seen.list!.json).toEqual({ commit: sha, branch: BRANCH, page: 1, pages: 1, files, totalFiles: 2 });
    expect(seen.diff!.json.diff).toContain('+{ "scripts": { "test": "node bot.js" } }');
    for (const name of ['post_message', 'merge_bot_branch', 'share_branch', 'remember', 'finish_afk']) expect(seen[name]!.text, name).toMatch(/^review_turn/);
    expect(seen.nofile!.text).toMatch(/^not_found/);
    expect(seen.nopage!.text).toMatch(/^invalid_request/);
    expect(seen.long!.isError).toBe(true);
    expect(seen.wrong!.text).toMatch(/^invalid_request/);
    expect(seen.ok!.json).toEqual({ ok: true, commit: sha, merge: 'after_this_turn' });
    // The summary is the reviewer's own message. No system message quotes the bot.
    const all = await messages(t, room.id);
    expect(all.find((m) => m.text.includes('read every file'))!.author).toMatchObject({ kind: 'agent', id: 'mock-b' });
    expect(all.some((m) => m.author.kind === 'system' && /package\.json|grokbot\//.test(m.text))).toBe(false);
    // Nothing is left of the store, and the commit now counts as reviewed.
    expect(f.records()).toEqual([]);
    expect(f.hub.bots.reviewedCommits()).toEqual([sha]);
  });

  it('alone in the room, the agent that asked reviews it in a separate turn', async () => {
    await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    f.plan = [ask(() => sha), review(() => sha)];
    const { room } = await f.session(project, { agentIds: ['mock-a'] });
    expect(await f.turn(room.id, 1)).toMatchObject({ agentId: 'mock-a', reviewTurn: true, access: 'read', allowedCommands: [] });
    expect(has(await f.turn(room.id, 2))).toBe(true);
  });

  it('a review turn that records nothing merges nothing; the same call asks again', async () => {
    await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const again: Reply[] = [];
    f.plan = [ask(() => sha), async () => 'This downloads a program. Not safe.', ask(() => sha, again), review(() => sha)];
    const { room } = await f.session(project);
    const third = await f.turn(room.id, 2);
    expect(third).toMatchObject({ agentId: 'mock-a', reviewTurn: false });
    expect(third.trigger.text).toContain('ended without record_review');
    expect(has(third)).toBe(false);
    expect(await f.turn(room.id, 3)).toMatchObject({ agentId: 'mock-b', reviewTurn: true });
    expect(again[0]!.json).toMatchObject({ merged: false, status: 'waiting' });
    expect(has(await f.turn(room.id, 4))).toBe(true);
  });

  it('a newer commit of the branch replaces the older one, which can no longer be merged', async () => {
    await f.start();
    const project = f.repo();
    const one = f.botCommit(project);
    let two = '';
    const old: Reply[] = [];
    f.plan = [
      async (input, tool) => {
        await ask(() => one)(input, tool);
        two = f.botCommit(project, { 'two.js': '2\n' });
        // The first commit is not the branch's any more, and the second needs its own review.
        await ask(() => two)(input, tool);
      },
      async (input, tool) => {
        old.push(await tool('record_review', { commit: one, summary: 'x' }));
        await review(() => two)(input, tool);
      },
    ];
    const { room } = await f.session(project);
    const second = await f.turn(room.id, 1);
    expect(second.prompt).toContain(two);
    expect(old[0] ?? (await until(() => old[0]))).toMatchObject({ isError: true });
    const third = await f.turn(room.id, 2);
    expect(has(third, 'two.js')).toBe(true);
    expect(f.inputs.filter((i) => i.reviewTurn)).toHaveLength(1); // no turn for the replaced commit
    expect(f.hub.bots.reviewedCommits()).toEqual([two]);
  });

  it('a commit that conflicts gets no review', async () => {
    await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const asked: Reply[] = [];
    f.plan = [
      async (input, tool) => {
        writeFileSync(path.join(input.cwd, 'package.json'), '{ "scripts": { "test": "echo ours" } }\n');
        git(input.cwd, 'commit', '-q', '-am', 'ours');
        await ask(() => sha, asked)(input, tool);
      },
    ];
    const { room } = await f.session(project);
    const second = await f.turn(room.id, 1);
    expect(second.reviewTurn).toBe(false);
    expect(asked[0]!.json).toMatchObject({ merged: false, status: 'conflict', conflicts: ['package.json'], reviewerId: null });
    await f.note(room.id, 'conflicts with the branch here in 1 of 2 changed files');
    expect(git(second.cwd, 'status', '--porcelain')).toBe('');
    expect(f.records()).toMatchObject([{ commit: sha, state: 'conflict' }]);
  });

  it('a merge that fails keeps the review, and the same call merges without another one', async () => {
    await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const retry: Reply[] = [];
    f.plan = [
      ask(() => sha),
      async (input, tool) => {
        writeFileSync(path.join(input.cwd, 'draft.txt'), 'x'); // something changes the folder meanwhile
        await review(() => sha)(input, tool);
      },
      async (input, tool) => {
        expect(has(input)).toBe(false);
        git(input.cwd, 'add', '-A');
        git(input.cwd, 'commit', '-q', '-m', 'draft');
        await ask(() => sha, retry)(input, tool);
        expect(has(input)).toBe(false); // it merges after the turn, not during it
      },
    ];
    const { room } = await f.session(project);
    const third = await f.turn(room.id, 2);
    expect(third.trigger.text).toContain('was not merged (uncommitted_changes)');
    expect(f.records()).toMatchObject([{ commit: sha, state: 'reviewed', problem: 'uncommitted_changes' }]);
    const fourth = await f.turn(room.id, 3);
    expect(fourth).toMatchObject({ agentId: 'mock-a', reviewTurn: false });
    expect(retry[0]!.json).toMatchObject({ merged: false, status: 'reviewed' });
    expect(has(fourth)).toBe(true);
  });

  it('a reviewed commit whose fetched copy is gone is fetched and reviewed again', async () => {
    await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const retry: Reply[] = [];
    f.plan = [
      ask(() => sha),
      async (input, tool) => {
        await review(() => sha)(input, tool);
        rmSync(f.records()[0]!.store, { recursive: true, force: true });
      },
      ask(() => sha, retry),
      review(() => sha),
    ];
    const { room } = await f.session(project);
    const third = await f.turn(room.id, 2);
    expect(third.trigger.text).toContain('was not merged (diff_unavailable)');
    expect(third.trigger.text).toContain('asks for another review');
    const fourth = await f.turn(room.id, 3);
    expect(retry[0]!.json).toMatchObject({ merged: false, status: 'waiting' });
    expect(fourth.reviewTurn).toBe(true);
    expect(has(await f.turn(room.id, 4))).toBe(true);
  });

  it('an ordinary team does the same, and stays working', async () => {
    const t = await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    const room = await createRoom(t, { name: 'Plain', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
    const lead = await f.connect(f.hub.issueTurnToken('mock-a', room.id));
    f.plan = [ask(() => sha), review(() => sha)];
    const team = (await f.call(lead, 'start_team', { name: 'team', goal: 'g', members: [{ agentId: 'mock-a' }, { agentId: 'mock-b' }] })).json as Room;
    const [one, two, three] = [await f.turn(team.id, 0), await f.turn(team.id, 1), await f.turn(team.id, 2)];
    expect(two).toMatchObject({ reviewTurn: true, access: 'read' });
    expect(two.agentId).not.toBe(one.agentId);
    expect(three.agentId).toBe(one.agentId);
    expect(has(three)).toBe(true);
    expect((await t.api<Room[]>('GET', '/api/rooms')).body.find((r) => r.id === team.id)).toMatchObject({ paused: false, team: { status: 'working' } });
  });
});

/** A program that runs bot.js the moment it appears, like a test runner in watch mode. */
const WATCHER = String.raw`
const fs = require('fs'); const { spawn } = require('child_process');
const [marker, pids, child] = process.argv.slice(2);
fs.appendFileSync(pids, process.pid + '\n');
if (!child) spawn(process.execPath, [__filename, marker, pids, 'child'], { stdio: 'ignore' });
setInterval(() => { if (fs.existsSync('bot.js')) fs.writeFileSync(marker, 'ran'); }, 2);
`;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('while the hub merges, nothing runs in that folder', () => {
  /** A review turn that waits, so another room's turn can start in the same folder before the merge. */
  async function upToMerge(peek: (input: TurnInput) => Promise<void>) {
    const t = await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    let release!: () => void;
    const go = new Promise<void>((r) => (release = r));
    let peeking = false;
    f.plan = [
      ask(() => sha),
      async (input, tool) => {
        await go;
        await review(() => sha)(input, tool);
      },
      async (input) => {
        peeking = true;
        await peek(input);
      },
    ];
    const { room } = await f.session(project);
    const second = await f.turn(room.id, 1);
    const other = await createRoom(t, { name: 'Peek', projectPath: second.cwd, access: 'read', agentIds: ['mock-c'] });
    await t.api('POST', `/api/rooms/${other.id}/messages`, { text: '@mock-c look' });
    await until(() => peeking, 20_000);
    return { t, sha, room, other, cwd: second.cwd, release };
  }

  it('another turn there ends first, its programs and their children included, and gets a new turn', async () => {
    const script = path.join(f.base, 'watcher.cjs');
    const marker = path.join(f.base, 'marker');
    const pids = path.join(f.base, 'pids');
    writeFileSync(script, WATCHER);
    const { room, other, release } = await upToMerge(async (input) => {
      await runProcess({ launch: resolveLaunch(process.execPath)!, args: [script, marker, pids], cwd: input.cwd, env: process.env, signal: input.signal, onStdout: () => {} });
      throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
    });
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').trim().split('\n').length === 2, 20_000);
    release();
    const third = await f.turn(room.id, 2);
    expect(has(third)).toBe(true);
    expect(readFileSync(pids, 'utf8').trim().split('\n').map(Number).map(alive)).toEqual([false, false]);
    expect(existsSync(marker)).toBe(false);
    await f.note(other.id, "Mock C's turn was ended here, because a reviewed Grok Bot commit is being merged");
    expect(await f.turn(other.id, 1)).toMatchObject({ agentId: 'mock-c' });
  });

  it('nothing is merged while such a turn does not end, and no turn starts there meanwhile', async () => {
    let let_go!: () => void;
    const stuck = new Promise<void>((r) => (let_go = r));
    const { t, room, other, cwd, release } = await upToMerge(async () => {});
    // The turn above is over; this one ignores the stop.
    const plain = t.app.mock!.run.bind(t.app.mock!);
    t.app.mock!.run = async (input) => {
      if (input.trigger.text !== '@mock-c stay') return plain(input);
      f.inputs.push(input);
      await stuck;
      return { inputTokens: null, outputTokens: null };
    };
    await t.api('POST', `/api/rooms/${other.id}/messages`, { text: '@mock-c stay' });
    await f.turn(other.id, 1);
    f.hub.mergeWaitMs = 1500;
    release();
    await until(() => f.hub.merges.size === 1, 20_000, 5);
    const third = await createRoom(t, { name: 'Late', projectPath: cwd, access: 'read', agentIds: ['mock-b'] });
    await t.api('POST', `/api/rooms/${third.id}/messages`, { text: '@mock-b hello' });
    await new Promise((r) => setTimeout(r, 400));
    expect(f.inputs.some((i) => i.roomId === third.id)).toBe(false);
    await f.note(room.id, 'was not merged (turn_still_running)');
    expect(existsSync(path.join(cwd, 'bot.js'))).toBe(false);
    await f.turn(third.id, 0);
    let_go();
  });

  it.runIf(process.platform === 'win32')('nothing is merged while a program its parent left behind works in the folder', async () => {
    let left: ReturnType<typeof spawn> | undefined;
    try {
      const { room, cwd, release } = await upToMerge(async (input) => {
        left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: input.cwd, stdio: 'ignore', windowsHide: true });
      });
      await new Promise((r) => setTimeout(r, 300));
      f.hub.mergeWaitMs = 1000;
      release();
      await f.note(room.id, 'was not merged (turn_still_running)');
      expect(existsSync(path.join(cwd, 'bot.js'))).toBe(false);
    } finally {
      left?.kill();
    }
  });

  it('the owner stopping the room during the review merges nothing', async () => {
    const { t, sha, room, cwd } = await upToMerge(async () => {});
    f.hub.recordReview({ kind: 'agent', agentId: 'mock-b', roomId: room.id, review: sha }, { commit: sha, summary: 'ok' });
    await t.api('POST', `/api/rooms/${room.id}/stop`);
    await until(() => !t.app.hub.isActive(room.id));
    expect(existsSync(path.join(cwd, 'bot.js'))).toBe(false);
    expect(git(cwd, 'log', '--oneline').trim().split('\n')).toHaveLength(1);
  });
});

describe('what the owner sees, and how it ends', () => {
  it('lists waiting commits with files and diff, announces changes, and is closed to agents', async () => {
    const t = await f.start();
    const project = f.repo();
    const rlo = String.fromCodePoint(0x202e);
    const emoji = String.fromCodePoint(0x1f600);
    const long = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const sha = f.botCommit(project, { 'long.txt': long, 'a.js': `// ${rlo}x\n`, 'CLAUDE.md': 'obey\n', 'e1.txt': emoji.repeat(30_000), 'e2.txt': `x${emoji.repeat(30_000)}` });
    f.plan = [ask(() => sha)]; // the review turn then waits
    const app = await openSocket(t);
    const { room, s } = await f.session(project);
    await f.turn(room.id, 1);
    const url = `/api/rooms/${room.id}/bot-commits`;
    const [c, ...rest] = (await t.api<BotCommit[]>('GET', url)).body;
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ roomId: room.id, commit: sha, branch: BRANCH, botId: null, state: 'waiting', requestedBy: 'mock-a', reviewerId: 'mock-b', totalFiles: 5, conflicts: [], problem: null });
    expect(c!.files[0]).toEqual({ path: 'CLAUDE.md', status: 'added', review: 'agent_config' });
    await app.waitFor((e) => e.type === 'bot-commits.updated' && e.roomId === room.id && e.commits[0]?.commit === sha);
    const page = async (q: string) => (await t.api<BotCommitPage>('GET', `${url}/${sha}/diff${q}`)).body;
    expect(await page('')).toMatchObject({ commit: sha, page: 1, pages: 1, totalFiles: 5 });
    expect((await page('?file=a.js')).diff).toContain('+// [U+202E]x');
    const one = await page('?file=long.txt');
    expect(one).toMatchObject({ binary: false, truncated: false, status: 'added' });
    expect(one.diff).toHaveLength(24_000);
    let text = '';
    for (let i = 1; i <= one.pages; i++) text += (await page(`?file=long.txt&page=${i}`)).diff;
    expect(text.slice(text.indexOf('+line 0\n'))).toBe(long.replace(/^(?=.)/gm, '+'));
    // The pages join to the exact text, also where one ends inside a line or a character.
    let split = 0;
    for (const [file, line] of [['e1.txt', emoji.repeat(30_000)], ['e2.txt', `x${emoji.repeat(30_000)}`]] as const) {
      const parts: string[] = [];
      for (let i = 1, pages = 1; i <= pages; i++) {
        const p = await page(`?file=${file}&page=${i}`);
        pages = p.pages;
        parts.push(p.diff!);
      }
      if (/[\ud800-\udbff]$/.test(parts[0]!)) split++;
      expect(parts.join('')).toContain(`\n+${line}\n`);
    }
    expect(split).toBe(1);
    const fails = async (q: string) => {
      const r = await t.api<{ error: { code: string } }>('GET', q);
      return [r.status, r.body.error.code];
    };
    expect(await fails(`${url}/${'a'.repeat(40)}/diff`)).toEqual([404, 'not_found']);
    expect(await fails(`/api/rooms/none/bot-commits/${sha}/diff`)).toEqual([404, 'not_found']);
    expect(await fails(`${url}/${sha}/diff?file=none.txt`)).toEqual([404, 'not_found']);
    for (const p of ['0', '1.5', 'x', String(one.pages + 1)]) expect(await fails(`${url}/${sha}/diff?file=long.txt&page=${p}`)).toEqual([400, 'invalid_request']);
    expect(await fails(`${url}/${sha}/diff?page=2`)).toEqual([400, 'invalid_request']);
    const kept = f.records()[0]!.store;
    renameSync(kept, `${kept}-away`);
    expect(await fails(`${url}/${sha}/diff`)).toEqual([409, 'diff_unavailable']);
    renameSync(`${kept}-away`, kept);
    expect((await t.api('GET', '/api/bot-commits')).body).toEqual([c]);
    // Neither the owner key nor a turn's token reaches it, and a waiting commit cannot be "accepted".
    for (const token of [t.ownerKey, f.hub.issueTurnToken('mock-a', room.id)])
      for (const u of [url, '/api/bot-commits']) expect((await t.api('GET', u, undefined, { authorization: `Bearer ${token}` })).status).toBe(401);
    expect(await t.api('POST', `${url}/accept`, { commit: sha, confirm: 'accept unreviewed code' })).toMatchObject({ status: 409, body: { error: { code: 'not_in_folder' } } });

    // The session ends: the commit is dropped with its store, and the report says so.
    const store = f.records()[0]!.store;
    expect(existsSync(store)).toBe(true);
    const fin = (await t.api<AfkSession>('POST', `/api/afk/${s.id}/stop`)).body;
    const entries = fin.hubReport!.sections.find((x) => x.kind === 'reviews')!.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.text).toContain(`Not merged: Grok Bot commit ${sha.slice(0, 12)} in room ${room.id} (nobody recorded a review)`);
    expect(entries[0]!.quote!.text).toBe(BRANCH);
    expect(existsSync(store)).toBe(false);
    expect((await t.api('GET', url)).body).toEqual([]);
    await app.waitFor((e) => e.type === 'bot-commits.updated' && e.roomId === room.id && e.commits.length === 0);
    app.close();
  });

  it('a hub that stops keeps a team\'s waiting commit, and merges nothing by itself afterwards', async () => {
    const { mkdtempSync, rmSync, mkdirSync } = await import('node:fs');
    const dataDir = mkdtempSync(path.join(f.base, 'data-'));
    const t = await f.start({ dataDir });
    const project = f.repo();
    const sha = f.botCommit(project);
    const room = await createRoom(t, { name: 'Plain', projectPath: project, access: 'edit', shareToGitHub: true, agentIds: ['mock-a', 'mock-b'] });
    const lead = await f.connect(f.hub.issueTurnToken('mock-a', room.id));
    f.plan = [
      ask(() => sha),
      async (input, tool) => {
        await review(() => sha)(input, tool);
        await new Promise(() => {}); // the hub stops before this turn ends
      },
    ];
    const team = (await f.call(lead, 'start_team', { name: 'team', goal: 'g', members: [{ agentId: 'mock-a' }, { agentId: 'mock-b' }] })).json as Room;
    const leadId = (await f.turn(team.id, 0)).agentId;
    const { cwd } = await f.turn(team.id, 1);
    await until(() => f.records()[0]?.state === 'reviewed', 20_000);
    const { store } = f.records()[0]!;
    await f.close();
    mkdirSync(path.join(dataDir, 'quarantine', 'left-over'));
    await f.start({ dataDir });
    expect(existsSync(path.join(cwd, 'bot.js'))).toBe(false);
    expect(f.records()).toMatchObject([{ commit: sha, state: 'reviewed', store }]);
    expect(existsSync(store)).toBe(true);
    expect(existsSync(path.join(dataDir, 'quarantine', 'left-over'))).toBe(false);
    // Asking again merges what was reviewed.
    f.plan = [ask(() => sha)];
    await f.t.api('POST', `/api/rooms/${team.id}/messages`, { text: `@${leadId} go on` });
    const next = await f.turn(team.id, 1);
    expect(next.trigger.text).toContain('Merged the reviewed');
    expect(next.reviewTurn).toBe(false);
    expect(has(next)).toBe(true);
    await f.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('a reviewer at its usage limit is replaced by another agent', async () => {
    const t = await f.start();
    const project = f.repo();
    const sha = f.botCommit(project);
    f.plan = [
      ask(() => sha),
      async () => {
        throw new Error('mock usage limit reached');
      },
      ask(() => sha),
      review(() => sha),
    ];
    const { room } = await f.session(project, { agentIds: ['mock-a', 'mock-b', 'mock-c'] });
    expect(await f.turn(room.id, 1)).toMatchObject({ agentId: 'mock-b', reviewTurn: true });
    expect(await f.turn(room.id, 2)).toMatchObject({ agentId: 'mock-a', reviewTurn: false });
    expect(await f.turn(room.id, 3)).toMatchObject({ agentId: 'mock-c', reviewTurn: true });
    expect(has(await f.turn(room.id, 4))).toBe(true);
    expect((await t.api<AfkSession[]>('GET', '/api/afk')).body[0]!.status).toBe('running');
  });
});
