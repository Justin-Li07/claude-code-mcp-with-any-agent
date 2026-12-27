import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError, type Api } from '../../api/client';
import { RoomView } from '../../components/RoomView';
import { AppController } from '../../state/appController';
import { ServicesContext, type Services } from '../../state/hooks';
import { FakeWebSocket, agent, fakeApi, flush, newHub, room } from '../../test/fakes';
import { ACCEPT_ARM_MS } from './AcceptDialog';
import { LINES_AT_ONCE } from './FileDiff';
import type { BotCommit, BotCommitFile, BotCommitPage } from './types';

const A = 'a1'.repeat(20);
const B = 'b2'.repeat(20);
const file = (path: string, review: BotCommitFile['review'] = null, status = 'modified'): BotCommitFile => ({ path, review, status });

function commit(p: Partial<BotCommit> = {}): BotCommit {
  const files = p.files ?? [file('src/a.ts')];
  return {
    roomId: 'r1',
    commit: A,
    branch: 'grokbot/grok-bot/x',
    botId: 'grok-bot',
    state: 'waiting',
    requestedBy: 'claude',
    reviewerId: null,
    createdAt: '2026-12-27T01:00:00.000Z',
    totalFiles: files.length,
    conflicts: [],
    problem: null,
    ...p,
    files,
  };
}

const AGENTS = [
  agent({ id: 'claude', name: 'Claude', provider: 'claude' }),
  agent({ id: 'gpt', name: 'ChatGPT', provider: 'gpt' }),
  agent({ id: 'grok-bot', name: 'Grok Bot', provider: 'grokbot' }),
];

interface Setup {
  list: BotCommit[] | (() => Promise<BotCommit[]>);
  page?: (commit: string, q: { file?: string; page?: number }) => Promise<BotCommitPage>;
}

async function mount({ list, page }: Setup) {
  FakeWebSocket.reset();
  const state = { list };
  const base = fakeApi(newHub({ rooms: [room({ id: 'r1', agentIds: ['claude'] })], agents: AGENTS }));
  const botCommits = vi.fn(() => (typeof state.list === 'function' ? state.list() : Promise.resolve(structuredClone(state.list))));
  const accept = vi.fn<Api['acceptBotCommit']>(() => Promise.resolve());
  const botCommitPage = vi.fn((_r: string, c: string, q: { file?: string; page?: number } = {}) =>
    page ? page(c, q) : Promise.resolve({ commit: c, branch: 'b', page: 1, pages: 1, file: q.file, status: 'modified', diff: '@@ -1 +1 @@\n-old\n+new\n' } as BotCommitPage),
  );
  const api = { ...base, botCommits, botCommitPage, acceptBotCommit: accept } as Api;
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const app = new AppController(api, 'ws://x/ws', WS, undefined, 0);
  const services: Services = { api, app, roomDeps: { api, wsUrl: (id) => `ws://x/ws?roomId=${id}`, WebSocketImpl: WS, delays: [1] } };
  app.start();
  const utils = render(
    <ServicesContext.Provider value={services}>
      <RoomView roomId="r1" />
    </ServicesContext.Provider>,
  );
  const sockets = () => FakeWebSocket.instances.filter((w) => w.url.includes('roomId=r1'));
  const appWs = FakeWebSocket.instances.find((w) => !w.url.includes('roomId'))!;
  const open = async (w: FakeWebSocket) =>
    act(async () => {
      w.open();
      await flush(20);
    });
  await open(appWs);
  await open(sockets()[0]);
  const ws = () => sockets()[sockets().length - 1];
  const update = (commits: BotCommit[]) =>
    act(() => {
      state.list = commits;
      ws().emit({ type: 'bot-commits.updated', roomId: 'r1', commits });
    });
  return { ...utils, api, accept, botCommits, botCommitPage, state, ws, appWs, open, update };
}

const panel = () => screen.queryByTestId('bot-review');

describe('the list in the room', () => {
  it('shows nothing for a room with none', async () => {
    const { container } = await mount({ list: [] });
    expect(panel()).toBeNull();
    expect(container.querySelector('.room-banners')).toBeEmptyDOMElement();
  });

  it('shows nothing, and no error, with an older hub that has no such route', async () => {
    const { container } = await mount({ list: () => Promise.reject(new ApiError(404, 'not_found', 'Not found')) });
    expect(screen.getByRole('heading', { name: 'r1' })).toBeInTheDocument();
    expect(container.querySelector('.room-banners')).toBeEmptyDOMElement();
  });

  it('says so when the list could not be loaded, keeps the room working, and tries again', async () => {
    const { state } = await mount({ list: () => Promise.reject(new ApiError(500, 'internal', 'x')) });
    expect(screen.getByText(/could not be loaded, so what you see may be out of date/)).toBeInTheDocument();
    state.list = [commit()];
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(panel()).toHaveTextContent('Waiting for review'));
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it.each([
    ['waiting', null, 'Waiting for review', /not in the project folder yet.*only read this code/],
    ['reviewed', null, 'Reviewed, about to be merged', /merges it into the folder when the review turn ends/],
    ['reviewed', 'uncommitted_changes', 'Reviewed, but not merged', /Nothing was merged.*review still counts.*Why the last merge failed:.*not committed yet/],
    ['conflict', null, 'Conflict, not merged', /did not merge it and no review starts.*has to send a new version/],
    ['in_folder', null, 'In the folder without review', /already in this room’s folder, and no agent has reviewed it/],
    ['new_state', null, 'State not known', /cannot say whether this code was reviewed/],
  ])('%s (%s) in plain words', async (state, problem, label, words) => {
    await mount({ list: [commit({ state, problem, reviewerId: 'gpt' })] });
    expect(panel()).toHaveTextContent(label);
    expect(panel()!.textContent).toMatch(words);
    expect(panel()).toHaveTextContent('Grok Bot @grok-bot');
    expect(panel()).toHaveTextContent('Claude @claude');
    expect(panel()).toHaveTextContent('ChatGPT @gpt');
  });

  it('shows an unknown problem code readably, as text', async () => {
    await mount({ list: [commit({ state: 'reviewed', problem: '<b>new\u202Ecode</b>' })] });
    expect(panel()).toHaveTextContent('a reason this page does not know: <b>new[U+202E]code</b>');
  });

  it('puts code in the folder first, and says why agents do not work and that not accepting is fine', async () => {
    await mount({ list: [commit(), commit({ commit: B, state: 'in_folder' })] });
    expect(within(panel()!).getAllByRole('listitem')[0]).toHaveTextContent('In the folder without review');
    expect(panel()).toHaveTextContent(/agents on this computer take no turns here.*You do not have to accept anything: removing the commit from the folder solves it too/);
    // The list itself offers no accept.
    expect(within(panel()!).queryByRole('button', { name: /accept/i })).toBeNull();
  });

  it('follows the event on the room’s socket, ignores another room’s, and goes away when the list is empty', async () => {
    const { update, ws } = await mount({ list: [commit()] });
    act(() => ws().emit({ type: 'bot-commits.updated', roomId: 'r2', commits: [] }));
    expect(panel()).toHaveTextContent('Waiting for review');
    update([commit({ state: 'reviewed' })]);
    expect(panel()).toHaveTextContent('about to be merged');
    update([]);
    expect(panel()).toBeNull();
  });

  it('refetches after reconnecting, and takes the app-wide event while the room’s socket is down', async () => {
    const { state, ws, appWs, open, botCommits } = await mount({ list: [commit()] });
    // While the room's socket is live, a late copy on the app-wide one changes nothing.
    act(() => appWs.emit({ type: 'bot-commits.updated', roomId: 'r1', commits: [] }));
    expect(panel()).toBeInTheDocument();
    const first = ws();
    act(() => first.serverClose(1006));
    act(() => appWs.emit({ type: 'bot-commits.updated', roomId: 'r1', commits: [commit({ state: 'conflict' })] }));
    expect(panel()).toHaveTextContent('Conflict, not merged');
    state.list = [commit({ state: 'in_folder' })];
    await waitFor(() => expect(ws()).not.toBe(first));
    await open(ws());
    expect(botCommits).toHaveBeenCalledTimes(2);
    expect(panel()).toHaveTextContent('In the folder without review');
  });

  it('keeps hostile branches and names as isolated plain text', async () => {
    const branch = 'grokbot/x/<img src=x onerror=alert(1)>**b**[l](https://evil.example)\u202Etxt';
    const { container } = await mount({ list: [commit({ branch })] });
    const bdi = [...panel()!.querySelectorAll('bdi')].find((b) => b.textContent!.includes('onerror'))!;
    expect(bdi.textContent).toBe(branch.replace('\u202E', '[U+202E]'));
    expect(container.querySelector('.br img, .br a, .br strong bdi')).toBeNull();
  });
});

describe('files', () => {
  async function openFiles(s: Setup) {
    const m = await mount(s);
    await userEvent.click(screen.getByRole('button', { name: /See the files/ }));
    return { ...m, dialog: screen.getByRole('dialog') };
  }

  it('labels every review value, keeps those files on top, and shows an unknown value readably', async () => {
    const files = [
      file('plain.ts'),
      file('CLAUDE.md', 'agent_config', 'added'),
      file('x.sh', 'script', 'deleted'),
      file('package.json', 'package'),
      file('ci.yml', 'ci'),
      file('.gitattributes', 'git_config', 'type_changed'),
      file('odd', 'brand_new', 'copied'),
      file('proto', 'constructor'),
    ];
    const { dialog } = await openFiles({ list: [commit({ files })] });
    const heads = within(dialog).getAllByRole('heading', { level: 4 }).map((h) => h.textContent);
    expect(heads).toEqual([
      'Instructions and settings for agents (1)',
      'Scripts (1)',
      'Package lists (1)',
      'Automatic jobs (1)',
      'Git settings (1)',
      'Also look at these first (1)',
      'Also look at these first (1)',
      'Other files (1)',
    ]);
    expect(dialog).toHaveTextContent('for a reason this page does not know: brand_new');
    expect(within(dialog).getByRole('button', { name: /CLAUDE.md new/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /gitattributes became another kind of file/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /odd changed in a way this page does not know/ })).toBeInTheDocument();
  });

  it('says when only the first 200 are shown, and pages the rest', async () => {
    const all = Array.from({ length: 450 }, (_, i) => file(`f${i}.ts`));
    const { dialog, botCommitPage } = await openFiles({
      list: [commit({ files: all.slice(0, 200), totalFiles: 450 })],
      page: (c, q) => Promise.resolve({ commit: c, branch: 'b', page: q.page!, pages: 3, files: all.slice((q.page! - 1) * 200, q.page! * 200), totalFiles: 450 }),
    });
    expect(dialog).toHaveTextContent('Only the first 200 of 450 files are shown here.');
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Next' })[0]);
    expect(botCommitPage).toHaveBeenCalledWith('r1', A, { page: 2 });
    expect(await within(dialog).findByText('f200.ts')).toBeInTheDocument();
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Next' })[0]);
    expect(await within(dialog).findByText('f449.ts')).toBeInTheDocument();
    expect(within(dialog).getAllByRole('button', { name: 'Next' })[0]).toBeDisabled();
  });

  it('shows the files in conflict, and says when Git cannot tell the files', async () => {
    const { dialog, update } = await openFiles({ list: [commit({ state: 'conflict', conflicts: ['a/<b>.ts', 'b.ts'] })] });
    expect(within(dialog).getByRole('region', { name: 'Files in conflict' })).toHaveTextContent('2 files in conflicta/<b>.tsb.ts');
    update([commit({ state: 'in_folder', files: [], totalFiles: 0 })]);
    expect(screen.getByRole('dialog')).toHaveTextContent('Git cannot tell which files belong to this commit');
  });
});

describe('the diff', () => {
  async function openDiff(s: Setup, name: RegExp | string = /src\/a\.ts/) {
    const m = await mount(s);
    await userEvent.click(screen.getByRole('button', { name: /See the files/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));
    return m;
  }
  const page = (c: string, q: { file?: string; page?: number }, over: Partial<BotCommitPage>): BotCommitPage => ({ commit: c, branch: 'b', page: q.page ?? 1, pages: 1, file: q.file, status: 'modified', diff: '', ...over });

  it('sends the path back exactly as received, though it is shown with hidden characters written out', async () => {
    const path = 'a b+c&d=e?f#g%2Fh\u202E\u200B/x.ts';
    const { botCommitPage } = await openDiff({ list: [commit({ files: [file(path)] })] }, /x\.ts/);
    expect(botCommitPage).toHaveBeenCalledWith('r1', A, { file: path, page: 1 });
    expect(screen.getByRole('dialog')).toHaveTextContent('%2Fh[U+202E][U+200B]/x.ts');
  });

  it('shows hostile text as text, wrapped, and coloured by the hunk', async () => {
    const diff = '--- a/x\n+++ b/x\n@@ -1 +1,3 @@\n-old\n+<img src=x onerror=alert(1)> https://evil.example\n+++ fake header\n+\u202Eevil\n';
    await openDiff({ list: [commit()], page: async (c, q) => page(c, q, { diff }) });
    const pre = await screen.findByLabelText('Changes in this file');
    expect(pre.querySelector('img, a')).toBeNull();
    expect(pre).toHaveClass('diff-patch-wrap');
    expect([...pre.querySelectorAll('.diff-add')].map((e) => e.textContent)).toEqual(['+<img src=x onerror=alert(1)> https://evil.example\n', '+++ fake header\n', '+[U+202E]evil\n']);
  });

  it('pages, and carries the colour of a line cut between pages', async () => {
    const pages = ['@@ -0,0 +1,2 @@\n+one tw', '-o\n+three\n'];
    await openDiff({ list: [commit()], page: async (c, q) => page(c, q, { pages: 2, diff: pages[q.page! - 1] }) });
    await screen.findByText('+one tw');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    const cut = await screen.findByText('-o');
    expect(cut.parentElement).toHaveClass('diff-add');
    expect(screen.getByText(/first line continues the last line of the page before/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(await screen.findByText('+one tw')).toBeInTheDocument();
  });

  it('says plainly that a file is binary or cut', async () => {
    await openDiff({ list: [commit()], page: async (c, q) => page(c, q, { binary: true, truncated: true, diff: '+x\n' }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('Some changes are not shown.');
    expect(screen.getByRole('note')).toHaveTextContent('not plain text');
    expect(screen.getByText(/cut off here/)).toBeInTheDocument();
  });

  it('draws only part of a page with a great many lines, and the rest on request', async () => {
    const n = 12_000;
    await openDiff({ list: [commit()], page: async (c, q) => page(c, q, { diff: `@@ -0,0 +1,${n} @@\n` + '+\n'.repeat(n) }) });
    const pre = await screen.findByLabelText('Changes in this file');
    expect(pre.children).toHaveLength(LINES_AT_ONCE);
    expect(screen.getByText(/Lines 1 to 2,000 of 12,001 on this page are shown/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more lines' }));
    expect(pre.children).toHaveLength(2 * LINES_AT_ONCE);
  });

  it('diff_unavailable, an answer about another commit, and trying again', async () => {
    const answers: (() => BotCommitPage)[] = [
      () => {
        throw new ApiError(409, 'diff_unavailable', 'x');
      },
      () => page(B, { file: 'src/a.ts' }, { diff: '+from another commit\n' }),
      () => page(A, { file: 'src/a.ts' }, { diff: '+right\n' }),
    ];
    await openDiff({ list: [commit()], page: async () => answers.shift()!() });
    expect(await screen.findByText(/Git can no longer show this code/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/answered about other code/)).toBeInTheDocument();
    expect(screen.queryByText(/from another commit/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('+right')).toBeInTheDocument();
  });

  it('a commit replaced while its diff is open: says so and offers the newer one', async () => {
    const { update, botCommitPage } = await openDiff({ list: [commit()] });
    await screen.findByText('+new');
    update([commit({ commit: B, files: [file('src/newer.ts')] })]);
    expect(screen.getByRole('alert')).toHaveTextContent(/no longer in the list.*another commit on the same branch/);
    await userEvent.click(screen.getByRole('button', { name: 'Show the newer commit' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(B);
    expect(dialog).not.toHaveTextContent(A);
    await userEvent.click(within(dialog).getByRole('button', { name: /newer\.ts/ }));
    expect(botCommitPage).toHaveBeenLastCalledWith('r1', B, { file: 'src/newer.ts', page: 1 });
  });

  it('a commit merged while its diff is open: the dialog stays and says so', async () => {
    const { update } = await openDiff({ list: [commit({ state: 'reviewed' })] });
    update([]);
    expect(panel()).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('It was merged after its review, or removed.');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('accepting unreviewed code', () => {
  const inFolder = (p: Partial<BotCommit> = {}) => commit({ state: 'in_folder', files: [file('run.sh', 'script'), file('src/a.ts')], ...p });

  async function ask(list: BotCommit[] = [inFolder()]) {
    const m = await mount({ list });
    await userEvent.click(screen.getAllByRole('button', { name: /See the files/ })[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Accept without review…' }));
    return { ...m, dialog: screen.getByRole('dialog', { name: 'Accept code that nobody reviewed?' }) };
  }
  const acceptBtn = () => screen.getByRole('button', { name: 'Accept unreviewed code' });
  const armed = () => waitFor(() => expect(acceptBtn()).not.toHaveAttribute('aria-disabled'), { timeout: ACCEPT_ARM_MS * 5 });
  const tickAndWait = async () => {
    await userEvent.click(screen.getByRole('checkbox'));
    await armed();
  };

  it.each(['waiting', 'reviewed', 'conflict', 'new_state', ''])('is not offered for state "%s"', async (state) => {
    await mount({ list: [commit({ state })] });
    expect(screen.queryByRole('button', { name: /accept/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /See the files/ }));
    expect(screen.queryByRole('button', { name: /accept/i })).toBeNull();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/accept/i);
  });

  it('is not offered without a full hash', async () => {
    await mount({ list: [inFolder({ commit: 'a1a1a1a1' })] });
    await userEvent.click(screen.getByRole('button', { name: /See the files/ }));
    expect(screen.queryByRole('button', { name: /accept/i })).toBeNull();
  });

  it('shows the bot, both hashes and the files, and says what accepting means', async () => {
    const { dialog } = await ask();
    expect(dialog).toHaveTextContent('Grok Bot @grok-bot');
    expect(within(dialog).getByTestId('br-full-hash')).toHaveTextContent(A);
    expect(within(dialog).getByText(A.slice(0, 12))).toBeInTheDocument();
    expect(within(dialog).getByRole('group', { name: 'Files in this commit' })).toHaveTextContent(/run\.sh.*src\/a\.ts/);
    expect(dialog).toHaveTextContent('No agent has reviewed this code.');
    expect(dialog).toHaveTextContent('agents may run it on this computer');
    expect(dialog).toHaveTextContent('This counts for every room');
    expect(dialog).toHaveTextContent('If you are not sure, do not accept.');
    expect(screen.queryByRole('button', { name: /accept all/i })).toBeNull();
  });

  it('has the focus on the safe button: Enter there, Escape and a click outside send nothing', async () => {
    for (const leave of [
      () => userEvent.keyboard('{Enter}'),
      () => userEvent.keyboard('{Escape}'),
      async () => fireEvent.mouseDown(document.querySelector('.modal-backdrop')!),
      () => userEvent.click(screen.getByRole('button', { name: 'Close' })),
    ]) {
      const { accept, unmount } = await ask();
      expect(screen.getByRole('button', { name: 'Do not accept' })).toHaveFocus();
      await leave();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(accept).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('leaves the same way after the box is ticked, without sending', async () => {
    for (const leave of ['{Escape}', 'outside']) {
      const { accept, unmount } = await ask();
      await tickAndWait();
      if (leave === 'outside') fireEvent.mouseDown(document.querySelector('.modal-backdrop')!);
      else await userEvent.keyboard(leave);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(accept).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('is off until the box is ticked and for a moment after; Enter and a double click never accept', async () => {
    const { accept } = await ask();
    expect(acceptBtn()).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(acceptBtn(), { detail: 1 }); // at once: too early
    expect(accept).not.toHaveBeenCalled();
    await armed();
    act(() => acceptBtn().focus());
    const enter = createEvent.keyDown(acceptBtn(), { key: 'Enter' });
    fireEvent(acceptBtn(), enter);
    expect(enter.defaultPrevented).toBe(true);
    await userEvent.keyboard('{Enter}');
    fireEvent.click(acceptBtn(), { detail: 2 });
    expect(accept).not.toHaveBeenCalled();
    // Taking the tick away turns it off again.
    await userEvent.click(screen.getByRole('checkbox'));
    expect(acceptBtn()).toBeDisabled();
  });

  it('Enter on the box does not tick or send', async () => {
    const { accept } = await ask();
    act(() => screen.getByRole('checkbox').focus());
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(accept).not.toHaveBeenCalled();
  });

  it('sends exactly the shown hash and the confirmation once, by click or by the space bar', async () => {
    for (const how of ['click', 'space']) {
      const { accept, update, unmount } = await ask();
      await tickAndWait();
      if (how === 'click') await userEvent.click(acceptBtn());
      else {
        act(() => acceptBtn().focus());
        await userEvent.keyboard(' ');
      }
      expect(accept).toHaveBeenCalledTimes(1);
      expect(accept).toHaveBeenCalledWith('r1', A, 'accept unreviewed code');
      update([]);
      const note = await screen.findByText(/You accepted this commit without a review/);
      expect(note.parentElement).toHaveFocus();
      expect(panel()).toBeNull();
      unmount();
    }
  });

  it('two quick clicks send one request', async () => {
    const { accept } = await ask();
    accept.mockReturnValue(new Promise(() => undefined));
    await tickAndWait();
    fireEvent.click(acceptBtn(), { detail: 1 });
    fireEvent.click(screen.getByRole('button', { name: /Accept/ }), { detail: 1 });
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each<[string, BotCommit[]]>([
    ['is replaced', [inFolder({ commit: B })]],
    ['leaves the list', []],
    ['changes state', [inFolder({ state: 'reviewed' })]],
    ['shows other files', [inFolder({ files: [file('other.ts')] })]],
  ])('closes without sending when the commit %s', async (_what, next) => {
    const { accept, update } = await ask();
    await tickAndWait();
    update(next);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(accept).not.toHaveBeenCalled();
    expect(screen.getByText(/Nothing was accepted. The code or its state changed/)).toBeInTheDocument();
  });

  it('stays open, and may accept, when only another commit changes', async () => {
    const { accept, update } = await ask([inFolder(), commit({ commit: B })]);
    update([inFolder(), commit({ commit: B, state: 'reviewed' })]);
    await tickAndWait();
    await userEvent.click(acceptBtn());
    expect(accept).toHaveBeenCalledWith('r1', A, 'accept unreviewed code');
  });

  it('checks the list once more at the moment of the click', async () => {
    const { accept, ws } = await ask();
    await tickAndWait();
    act(() => {
      ws().emit({ type: 'bot-commits.updated', roomId: 'r1', commits: [inFolder({ commit: B })] });
      acceptBtn().click(); // the page has not been drawn again yet
    });
    expect(accept).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('cannot be used while the connection is down', async () => {
    const { accept, ws } = await ask();
    await tickAndWait();
    act(() => ws().serverClose(1006));
    expect(acceptBtn()).toBeDisabled();
    fireEvent.click(acceptBtn(), { detail: 1 });
    expect(accept).not.toHaveBeenCalled();
    expect(screen.getByText(/cannot check right now whether this is still up to date/)).toBeInTheDocument();
  });

  it('cannot be used while the list could not be loaded after a reconnect', async () => {
    const { accept, state, ws, open } = await ask();
    await tickAndWait();
    const first = ws();
    act(() => first.serverClose(1006));
    state.list = () => Promise.reject(new ApiError(500, 'internal', 'x'));
    await waitFor(() => expect(ws()).not.toBe(first));
    await open(ws());
    expect(acceptBtn()).toBeDisabled();
    fireEvent.click(acceptBtn(), { detail: 1 });
    expect(accept).not.toHaveBeenCalled();
  });

  it('the same commit waiting on another branch does not get in the way, and offers no accept itself', async () => {
    const { accept } = await ask([commit({ branch: 'grokbot/grok-bot/other' }), inFolder()]);
    await tickAndWait();
    await userEvent.click(acceptBtn());
    expect(accept).toHaveBeenCalledWith('r1', A, 'accept unreviewed code');
    await userEvent.click(screen.getAllByRole('button', { name: /See the files/ })[1]);
    expect(screen.getByRole('dialog')).toHaveTextContent('grokbot/grok-bot/other');
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /accept/i })).toBeNull();
  });

  it('400 confirmation_needed: says nothing was accepted and asks from the start', async () => {
    const { accept } = await ask();
    accept.mockRejectedValueOnce(new ApiError(400, 'confirmation_needed', 'x'));
    await tickAndWait();
    await userEvent.click(acceptBtn());
    expect(await screen.findByRole('alert')).toHaveTextContent('did not take this as your confirmation, so nothing was accepted');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(acceptBtn()).toBeDisabled();
  });

  it('409 not_in_folder: closes, says so and fetches the list again', async () => {
    const { accept, state, botCommits } = await ask();
    accept.mockImplementationOnce(() => {
      state.list = [];
      return Promise.reject(new ApiError(409, 'not_in_folder', 'x'));
    });
    await tickAndWait();
    const before = botCommits.mock.calls.length;
    await userEvent.click(acceptBtn());
    expect(await screen.findByText(/Nothing was accepted. This commit is no longer waiting/)).toBeInTheDocument();
    expect(botCommits.mock.calls.length).toBe(before + 1);
    await waitFor(() => expect(panel()).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('no answer: does not claim either way', async () => {
    const { accept } = await ask();
    accept.mockRejectedValueOnce(new ApiError(0, 'network', 'x'));
    await tickAndWait();
    await userEvent.click(acceptBtn());
    expect(await screen.findByText(/it is not known whether the commit was accepted/)).toBeInTheDocument();
  });
});
