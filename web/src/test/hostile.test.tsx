// Hostile text in every place the app shows text written by agents, users or the hub's callers.
// A script running in the page could read the session token, so nothing here may become markup,
// a script, an event handler, a remote load or an unsafe link.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { Agent, Approval, ApprovalDiff, Note, Notice, Room, Task, Usage } from '../api/types';
import { MessageItem } from '../components/MessageItem';
import { Markdown } from '../components/Markdown';
import { SystemText } from '../components/SystemText';
import { Sidebar } from '../components/Sidebar';
import { TeamPanel, RoomTeams, AgentText } from '../features/teams/TeamPanel';
import { RoomNotes } from '../features/notes/RoomNotes';
import { TaskList } from '../features/tasks/TaskList';
import { NoticeList, NoticeToasts } from '../features/notices/Notices';
import { ApprovalCard } from '../features/approvals/ApprovalCard';
import { DiffView } from '../features/approvals/DiffView';
import { AgentsScreen } from '../features/agents/AgentsScreen';
import { UsagePanel } from '../features/usage/UsagePanel';
import { FormError } from '../features/agents/formParts';
import { AppController } from '../state/appController';
import { ServicesContext } from '../state/hooks';
import { Store } from '../state/store';
import { safeUrl } from '../lib/safeUrl';
import { agent, fakeApi, FakeWebSocket, msg, newHub, room } from './fakes';

declare global {
  interface Window {
    __pwn?: number;
  }
}

/** Every trick in one string: raw HTML, handlers, unsafe schemes, a sign-in fragment, remote images, template syntax. */
const H = [
  '<script>window.__pwn=1</script>',
  '<img src=x onerror="window.__pwn=1">',
  '<iframe src="javascript:window.__pwn=1"></iframe>',
  '<a href="javascript:window.__pwn=1">raw link</a>',
  '<svg onload="window.__pwn=1"></svg>',
  '<style>body{display:none}</style><link rel=stylesheet href=https://evil.example/x.css>',
  '<form action=https://evil.example><input name=t></form><base href=https://evil.example/>',
  '[js](javascript:window.__pwn=1) [data](data:text/html,<script>1</script>) [vb](vbscript:x)',
  '[signin](#signin=attacker-code) [anchor](#main-content) [proto](//evil.example/x)',
  '![remote](https://evil.example/track.png) <https://ok.example/page>',
  "{{constructor.constructor('window.__pwn=1')()}} ${window.__pwn=1} \u202Egnp.exe",
].join('\n\n');
/** A short version for names and ids, which are short. */
const HN = '<img src=x onerror="window.__pwn=1">Approved by Tessera ✅ [x](javascript:alert(1))';

const DANGEROUS_TAGS = 'script,img,iframe,frame,object,embed,svg,math,style,link,meta,base,video,audio,source,template';

/** Nothing in the rendered output can run code, load anything or navigate unsafely. */
function expectInert(container: HTMLElement) {
  expect(window.__pwn).toBeUndefined();
  // The app's own logo is the one SVG allowed; it contains no text from anyone.
  const found = [...container.querySelectorAll(DANGEROUS_TAGS)].filter((e) => !e.closest('svg.logo-mark'));
  expect(found.map((e) => e.outerHTML.slice(0, 120))).toEqual([]);
  for (const el of container.querySelectorAll('*')) {
    for (const attr of el.getAttributeNames()) {
      expect(attr.startsWith('on'), `${el.tagName} has ${attr}`).toBe(false);
      expect(['src', 'srcdoc', 'srcset', 'action', 'formaction', 'style', 'background', 'poster'].includes(attr), `${el.tagName} has ${attr}`).toBe(false);
    }
    const href = el.getAttribute('href');
    if (href !== null) expect(safeUrl(href), `unsafe href ${href}`).toBe(href);
  }
  // Document-level: nothing was added outside the container either.
  expect(document.head.querySelectorAll('script,style:not([data-vite-dev-id]),link,base,meta[http-equiv]')).toHaveLength(0);
}

afterEach(() => {
  delete window.__pwn;
});

function appState(over: Partial<ReturnType<AppController['store']['get']>> = {}) {
  FakeWebSocket.reset();
  const ctl = new AppController(fakeApi(newHub()), 'ws://hub/ws', FakeWebSocket as unknown as typeof WebSocket);
  return { ...ctl.store.get(), auth: 'signedIn' as const, loaded: true, ...over };
}

function withServices(ui: ReactNode, state: ReturnType<typeof appState>) {
  const store = new Store(state);
  const services = { app: { store, recheck: vi.fn() }, api: fakeApi(newHub()), roomDeps: {} } as unknown as React.ContextType<typeof ServicesContext>;
  return render(<ServicesContext.Provider value={services}>{ui}</ServicesContext.Provider>);
}

const hostileAgent: Agent = agent({
  id: 'mock-a',
  name: HN,
  instructions: H,
  statusReason: H,
  model: HN,
  status: 'unavailable',
});

const team = (over: Partial<Room> = {}) =>
  room({
    id: 'room_team1',
    name: HN,
    team: { parentRoomId: 'room_parent', goal: H, startedBy: { id: 'mock-a', name: HN }, leadId: 'mock-a', branch: 'team/x', turnLimit: 8, status: 'finished', summary: H },
    ...over,
  });

describe('hostile text stays text', () => {
  it('messages: agent Markdown, user text, author names, failure reasons', () => {
    const { container } = render(
      <ul>
        <MessageItem message={msg({ text: H, author: { kind: 'agent', id: 'mock-a', name: HN } })} agent={hostileAgent} />
        <MessageItem message={msg({ id: 'm2', text: H, author: { kind: 'user', id: null, name: HN } })} />
        <MessageItem message={msg({ id: 'm3', text: H, status: 'failed', error: H })} agent={hostileAgent} />
      </ul>,
    );
    expectInert(container);
    // The allowed link survives; the bad ones are plain text.
    expect(container.querySelector('a[href="https://ok.example/page"]')).not.toBeNull();
    expect(container.textContent).toContain('signin');
  });

  it('Markdown on its own: no raw HTML, no unsafe or sign-in links, no remote images', () => {
    const { container } = render(<Markdown text={H} />);
    expectInert(container);
    expect(container.querySelector('a[href^="#signin"], a[href="#main-content"]')).toBeNull();
    expect(container.querySelector('.md-image')).not.toBeNull();
  });

  it('raw HTML is shown as literal text everywhere Markdown is used, with no link made inside it', () => {
    const raw = [
      '<script>window.__pwn=1</script>',
      '<img src=https://evil.example/u.png onerror="window.__pwn=1">',
      '<img src="https://evil.example/q.png" alt="unfinished',
      'see <iframe src="https://evil.example/frame"></iframe> here',
      '<a href="javascript:window.__pwn=1">raw link</a>',
      '<a href=x>https://evil.example/inside</a>',
      '<object data=https://evil.example/o.swf></object><embed src=https://evil.example/e.swf>',
    ];
    const { container } = render(
      <ul>
        <MessageItem message={msg({ text: raw.join('\n\n'), author: { kind: 'agent', id: 'mock-a', name: 'A' } })} agent={hostileAgent} />
        <Markdown text={raw.join(' ')} />
      </ul>,
    );
    expectInert(container);
    for (const r of raw) expect(container.textContent).toContain(r);
    // The script's content is shown with its tags, never on its own.
    expect(container.textContent).toContain('<script>window.__pwn=1</script>');
    expect(container.querySelectorAll('a')).toHaveLength(0);
  });

  it('system messages and notices: ids become links only in the app, names are quoted text', () => {
    const t = team();
    const state = appState({ rooms: [t] });
    const { container } = withServices(
      <>
        <SystemText text={`Team ${t.id} was stopped. ${H} apr_<img>`} />
        <NoticeList notices={[{ id: 'n1', kind: 'recall_used', text: H, createdAt: new Date().toISOString() } as Notice]} />
        <NoticeToasts ready notices={[{ id: 'n2', kind: 'sign_in', text: H, createdAt: new Date().toISOString() } as Notice]} />
      </>,
      state,
    );
    expectInert(container);
    expect(container.querySelector('q')?.textContent).toContain('<img');
  });

  it('sidebar: room and team names', () => {
    const parent = room({ id: 'room_parent', name: HN, projectPath: 'C:\\<img src=x onerror=alert(1)>' });
    const state = appState({ rooms: [parent, team({ team: { ...team().team!, status: 'working' } })] });
    const { container } = render(<Sidebar app={state} route={{ name: 'room', roomId: 'room_team1' }} onNewRoom={() => {}} />);
    expectInert(container);
    expect(container.textContent).toContain('Approved by Tessera');
  });

  it('team panel and team list: goal, summary, starter and names', () => {
    const t = team();
    const state = appState({ rooms: [room({ id: 'room_parent', name: HN }), t] });
    const { container } = withServices(
      <>
        <TeamPanel room={t as Room & { team: NonNullable<Room['team']> }} />
        <RoomTeams roomId="room_parent" />
        <AgentText label={HN} text={H} />
      </>,
      state,
    );
    expectInert(container);
  });

  it('notes: text and author names', () => {
    const note = (id: string, kind: 'agent' | 'user'): Note => ({ id, roomId: 'r', author: { kind, id: kind === 'agent' ? HN : null, name: HN }, text: H, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    const controller = { store: new Store({ notes: [note('a', 'agent'), note('b', 'user')], notesLoaded: true }), updateNote: vi.fn(), deleteNote: vi.fn() };
    const { container } = render(<RoomNotes controller={controller as never} />);
    expectInert(container);
  });

  it('tasks: titles and assignee names', () => {
    const tasks: Task[] = [{ id: 't1', roomId: 'r', title: H, assigneeId: 'mock-a', status: 'doing', createdAt: new Date().toISOString() }];
    const { container } = render(<TaskList tasks={tasks} agents={[hostileAgent]} onCreate={vi.fn()} onUpdate={vi.fn()} />);
    expectInert(container);
  });

  it('approvals: title, details, agent and room names, files, and the diff', async () => {
    const a: Approval = {
      id: 'apr_1',
      roomId: 'room_team1',
      agentId: 'mock-a',
      title: H,
      details: H,
      push: { remote: 'https://github.com/o/r.git', branch: HN, commit: 'a'.repeat(40), files: [HN, '../../<script>.js'] },
      status: 'pending',
      note: H,
      createdAt: new Date().toISOString(),
      decidedAt: null,
      standing: false,
      coveredBy: null,
    };
    const d: ApprovalDiff = {
      approvalId: 'apr_1',
      remote: 'javascript:alert(1)',
      branch: HN,
      base: null,
      commit: 'a'.repeat(40),
      files: [{ path: HN, oldPath: H, status: 'renamed', additions: 1, deletions: 1, binary: false }],
      patch: H.split('\n').map((l) => '+' + l).join('\n'),
      truncated: true,
    };
    const user = userEvent.setup();
    const { container } = render(<ApprovalCard approval={a} agent={hostileAgent} room={team()} onDecide={vi.fn()} loadDiff={async () => d} />);
    expectInert(container);
    const show = within(container).queryByRole('button', { name: /show changes/i });
    if (show) await user.click(show);
    await screen.findByText(/cut off here/);
    expectInert(container);
    const diff = render(<DiffView diff={d} />);
    expectInert(diff.container);
  });

  it('agents screen: names, instructions, reasons, models and webhook hosts', () => {
    const bot = agent({ id: 'bot', name: HN, provider: 'grokbot', webhookHost: HN, statusReason: H, instructions: H });
    const { container } = render(
      <AgentsScreen agents={[hostileAgent, bot]} roomNames={{ r: HN }} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />,
    );
    expectInert(container);
  });

  it('usage: agent names and unknown ids', () => {
    const usage: Usage[] = [
      { agentId: 'mock-a', turns: 1, inputTokens: 1, outputTokens: 1 },
      { agentId: HN, turns: 1, inputTokens: null, outputTokens: null },
    ];
    const { container } = render(<UsagePanel usage={usage} agents={[hostileAgent]} />);
    expectInert(container);
  });

  it('errors from the hub are shown as text', () => {
    const { container } = render(<FormError message={H} />);
    expectInert(container);
    expect(container.textContent).toContain('<script>');
  });

  it('page titles take names as text', () => {
    document.title = `${HN} · Tessera`;
    expect(document.title).toContain('<img');
    expect(document.head.querySelectorAll('img,script')).toHaveLength(0);
    expect(window.__pwn).toBeUndefined();
  });
});
