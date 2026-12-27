import type { Agent, Message, Provider, Room, Task, Usage } from '../src/api/types';
import { buildPhase2Seed, type Phase2Seed } from './seed2';
import { buildPhase3Seed, type Phase3Seed } from './seed3';

/** Everything the fake hub starts with. Webhook keys are kept apart from agents. */
export interface SeedData {
  agents: Agent[];
  /** agent id -> webhook URL and key, for seeded grokbot agents. Never returned by the API. */
  webhooks: Record<string, { url: string; key: string }>;
  rooms: Room[];
  messages: Message[];
  tasks: Task[];
  /** room id -> usage per agent. */
  usage: Record<string, Usage[]>;
  /** Turn counts per room, for the 8-turn pause. */
  turnCounts: Record<string, number>;
  /** Teams, approvals, notes, notices and the rest of phase 2. */
  phase2: Phase2Seed;
  /** AFK sessions, lessons and the standing approval (phase 3). */
  phase3: Phase3Seed;
}

export interface SeedOptions {
  /** Include mock-a and mock-b (the real hub needs MOCK_AGENTS=1). Default true. */
  mockAgents?: boolean;
  /** Fixed "now" so seeded times are stable in tests. */
  now?: Date;
}

function agent(id: string, name: string, provider: Provider, model: string | null, extra: Partial<Agent> = {}): Agent {
  return {
    id,
    name,
    provider,
    model,
    status: 'ready',
    busyRoomIds: [],
    statusReason: null,
    instructions: '',
    webhookHost: null,
    hasWebhookKey: false,
    teamRoomId: null,
    ...extra,
  };
}

export function buildSeed(opts: SeedOptions = {}): SeedData {
  const now = opts.now ?? new Date();
  let clock = now.getTime() - 9 * 24 * 3600_000;
  const tick = (minutes = 3) => {
    clock += minutes * 60_000;
    return new Date(clock).toISOString();
  };

  const agents: Agent[] = [
    agent('claude', 'Claude', 'claude', 'claude-opus-5-5', {
      instructions: 'You are the lead engineer. Keep changes small and explain trade-offs.',
    }),
    agent('gemini', 'Gemini', 'gemini', 'gemini-2.5-pro', {
      status: 'unavailable',
      statusReason: 'Gemini CLI is not installed',
    }),
    agent('grok', 'Grok', 'grok', 'grok-4'),
    agent('gpt', 'GPT', 'gpt', 'gpt-5'),
    agent('claude-reviewer', 'Claude (reviewer)', 'claude', 'claude-sonnet-5-6', {
      instructions: 'Review every change for correctness and security. Be direct.',
    }),
    agent('grok-bot', 'Grok Bot', 'grokbot', null, {
      instructions: 'Research assistant. Work on your own grokbot/ branch and name it in your reply.',
      webhookHost: 'hooks.grok.example',
      hasWebhookKey: true,
    }),
  ];
  if (opts.mockAgents !== false) {
    agents.push(agent('mock-a', 'Mock A', 'mock', null), agent('mock-b', 'Mock B', 'mock', null));
  }
  const webhooks: SeedData['webhooks'] = {
    // Not a real key. The fake accepts it and never returns or logs it.
    'grok-bot': { url: 'https://hooks.grok.example/routines/seed-research', key: 'seed-webhook-key-not-a-secret' },
  };

  const rooms: Room[] = [];
  const messages: Message[] = [];
  const tasks: Task[] = [];
  const usage: Record<string, Usage[]> = {};
  const turnCounts: Record<string, number> = {};
  let msgSeq = 0;
  let taskSeq = 0;
  const names = Object.fromEntries(agents.map((a) => [a.id, a.name]));

  function room(id: string, name: string, projectPath: string | null, agentIds: string[], extra: Partial<Room> = {}) {
    const r: Room = {
      id,
      name,
      projectPath,
      agentIds: agentIds.filter((a) => names[a]),
      paused: false,
      createdAt: tick(30),
      access: 'read',
      recall: true,
      shareToGitHub: false,
      webAccess: true,
      team: null,
      ...extra,
    };
    rooms.push(r);
    usage[id] = [];
    turnCounts[id] = 0;
    return r;
  }
  function msg(roomId: string, who: string | null, text: string, extra: Partial<Message> = {}) {
    const kind: Message['author']['kind'] = who === null ? 'user' : who === 'system' ? 'system' : 'agent';
    const m: Message = {
      id: `seed-${String(++msgSeq).padStart(4, '0')}`,
      roomId,
      author: {
        kind,
        id: kind === 'agent' ? who : null,
        name: kind === 'user' ? 'You' : kind === 'system' ? 'Hub' : names[who!] ?? who!,
      },
      text,
      status: 'complete',
      error: null,
      replyTo: null,
      createdAt: tick(),
      ...extra,
    };
    messages.push(m);
    return m;
  }
  function task(roomId: string, title: string, assigneeId: string | null, status: Task['status']) {
    tasks.push({ id: `task-${++taskSeq}`, roomId, title, assigneeId, status, createdAt: tick(1) });
  }
  function use(roomId: string, agentId: string, turns: number, tokens: [number, number] | null) {
    usage[roomId].push({
      agentId,
      turns,
      inputTokens: tokens ? tokens[0] : null,
      outputTokens: tokens ? tokens[1] : null,
    });
  }

  // --- Project: Tessera web app
  const r1 = room('tessera-chat-ui', 'Tessera: chat UI', 'C:\\Users\\owner\\code\\tessera', ['claude', 'gpt', 'claude-reviewer', 'gemini'], {
    access: 'edit',
  });
  const q1 = msg(r1.id, null, '@claude can you sketch the message list? It needs to page older messages when scrolling up.');
  msg(
    r1.id,
    'claude',
    'Sure. The plan:\n\n1. Keep messages **oldest first**, unique by `id`.\n2. Load the latest page on open, then `?before=<oldest id>` when the user scrolls to the top.\n3. Keep the scroll position when older messages arrive.\n\n```ts\nconst older = await api.messages(roomId, { before: messages[0].id, limit: 50 });\n```\n\n@claude-reviewer anything I missed?',
    { replyTo: q1.id },
  );
  msg(r1.id, 'claude-reviewer', 'Looks right. Treat message text as untrusted Markdown: no raw HTML, and check link URLs.');
  msg(r1.id, null, '@gemini can you check the colours for contrast?');
  msg(r1.id, 'gemini', '', { status: 'failed', error: 'Gemini CLI is not installed' });
  msg(r1.id, null, '@gpt then you take it, please.');
  msg(r1.id, 'gpt', 'Body text on the panel colour is 12.6:1, muted text is 5.1:1. Both pass WCAG AA.');
  task(r1.id, 'Message list with paging', 'claude', 'doing');
  task(r1.id, 'Contrast check for the dark theme', 'gpt', 'done');
  task(r1.id, 'Keyboard shortcuts for the composer', null, 'todo');
  use(r1.id, 'claude', 14, [182_340, 23_118]);
  use(r1.id, 'gpt', 5, [40_210, 6_032]);
  use(r1.id, 'claude-reviewer', 7, [91_004, 4_880]);
  use(r1.id, 'gemini', 1, null);

  const r2 = room('tessera-release-notes', 'Tessera: release notes', 'C:\\Users\\owner\\code\\tessera', ['gpt', 'claude']);
  msg(r2.id, null, 'Draft release notes for 0.1, please. Keep it short.');
  msg(r2.id, 'gpt', '## Tessera 0.1\n\n- Shared rooms for Claude, Gemini, Grok and GPT\n- Live streaming replies\n- Tasks and usage per room');
  task(r2.id, 'Publish release notes', 'gpt', 'todo');
  use(r2.id, 'gpt', 1, [3_100, 410]);

  // --- Project: the hub backend
  const r3 = room('hub-turn-taking', 'Hub: turn-taking', 'C:\\Users\\owner\\code\\agent-hub', ['claude', 'grok', 'gpt']);
  msg(r3.id, null, '@all how should we queue several mentions in one message?');
  msg(r3.id, 'claude', 'In the order written, once each. `@all` follows `agentIds` order.');
  msg(r3.id, 'grok', 'Agreed. And a mention of yourself should do nothing, or a loop is one typo away.');
  msg(r3.id, 'gpt', 'One more: stop should drop the queue, not only the running turn.');
  msg(r3.id, null, '[mock:slow] long answer please');
  msg(r3.id, 'claude', 'Starting with the queue structure. Each room holds a FIFO of', { status: 'stopped' });
  msg(r3.id, 'system', 'Stopped by the owner.');
  task(r3.id, 'FIFO queue per room', 'claude', 'done');
  task(r3.id, '8-turn pause', 'grok', 'doing');
  use(r3.id, 'claude', 9, [120_000, 18_000]);
  use(r3.id, 'grok', 4, [22_000, 3_100]);
  use(r3.id, 'gpt', 3, [18_500, 2_200]);

  const r4 = room('hub-sqlite', 'Hub: SQLite migration', 'C:\\Users\\owner\\code\\agent-hub', ['claude-reviewer']);
  msg(r4.id, null, 'Review the migration in `db/002_tasks.sql`.');
  msg(r4.id, 'claude-reviewer', 'The index on `(room_id, created_at)` is right for paging. Add `NOT NULL` to `status`.');
  use(r4.id, 'claude-reviewer', 1, [8_200, 640]);

  // --- Other projects
  const r5 = room('weather-firmware', 'Weather station firmware', '/home/owner/src/weather-station', ['grok', 'claude']);
  msg(r5.id, null, '@grok why does the humidity reading drift after an hour?');
  msg(r5.id, 'grok', 'The sensor self-heats. Read it every 60 s instead of every 2 s, and power it down between reads.');
  task(r5.id, 'Lower the sensor poll rate', 'grok', 'todo');
  use(r5.id, 'grok', 1, [2_900, 380]);

  const r6 = room('recipe-search', 'Recipe box: search', 'C:\\Users\\owner\\code\\recipe-box', ['gpt']);
  msg(r6.id, null, 'Add fuzzy search on ingredient names.');
  msg(r6.id, 'gpt', 'Use a trigram index. Here is the query:\n\n```sql\nSELECT * FROM recipes WHERE ingredients % $1 ORDER BY similarity(ingredients, $1) DESC LIMIT 20;\n```');
  use(r6.id, 'gpt', 1, [1_800, 220]);

  room('invoice-parser', 'Invoice parser', 'D:\\work\\invoice-parser', ['claude', 'gpt']);

  const r8 = room('photo-sorter', 'Photo sorter', 'C:\\Users\\owner\\code\\photo-sorter', ['claude'], { access: 'edit', shareToGitHub: true });
  msg(r8.id, null, 'Rename the photos by date taken.');
  msg(r8.id, 'claude', 'Done. I renamed 412 files in `photos/2024` to `YYYY-MM-DD_HHMMSS.jpg`.');
  use(r8.id, 'claude', 1, [5_400, 700]);

  // --- Grok Bot research room
  const r9 = room('grok-bot-research', 'Grok Bot research', 'C:\\Users\\owner\\code\\agent-hub', ['grok-bot', 'claude']);
  msg(r9.id, null, '@grok-bot compare three WebSocket libraries for Node.');
  msg(
    r9.id,
    'grok-bot',
    '| Library | Notes |\n| --- | --- |\n| `ws` | Small, fast, the usual choice |\n| `uWebSockets.js` | Fastest, native build |\n| `socket.io` | Rooms and fallbacks, own protocol |\n\nBranch: `grokbot/grok-bot/ws-survey`',
  );
  use(r9.id, 'grok-bot', 1, null);

  // --- Rooms without a project
  const r10 = room('scratchpad', 'Scratchpad', null, ['claude', 'grok', 'gpt', 'gemini']);
  msg(r10.id, null, 'What is a good name for a chat app where AI agents work together?');
  msg(r10.id, 'grok', '**Tessera**: many small pieces making one picture.');

  const r11 = room('long-history', 'Long history', null, ['gpt', 'claude']);
  for (let i = 1; i <= 75; i++) {
    msg(r11.id, null, `Question ${i}: what is ${i} squared?`);
    msg(r11.id, i % 2 ? 'gpt' : 'claude', `${i} squared is **${i * i}**.`);
  }
  use(r11.id, 'gpt', 38, [76_000, 9_500]);
  use(r11.id, 'claude', 37, [74_000, 9_100]);

  const r12 = room('empty-room', 'Room with no agents', null, []);
  msg(r12.id, null, 'Hello?');
  msg(r12.id, 'system', 'This room has no agents. Add one to get a reply.');

  const r13 = room('paused-room', 'Paused debate', null, ['mock-a', 'mock-b'], { paused: true });
  if (names['mock-a']) {
    msg(r13.id, null, '@mock-a [mock:loop]');
    for (let i = 0; i < 8; i++) msg(r13.id, i % 2 ? 'mock-b' : 'mock-a', `@${i % 2 ? 'mock-a' : 'mock-b'} [mock:loop]`);
    msg(r13.id, 'system', 'Paused after 8 agent turns in a row. Send a message to continue.');
    turnCounts[r13.id] = 8;
    use(r13.id, 'mock-a', 4, [400, 400]);
    use(r13.id, 'mock-b', 4, [400, 400]);
  }

  if (names['mock-a']) {
    const r14 = room('mock-playground', 'Mock playground', null, ['mock-a', 'mock-b']);
    msg(
      r14.id,
      'system',
      'Try `[mock:say TEXT]`, `[mock:loop]`, `[mock:slow]` or `[mock:fail]`. Without a directive, mocks echo your message.',
    );
  }

  const phase2 = buildPhase2Seed({
    now,
    tick,
    room,
    msg,
    makeAgent: agent,
    addAgent: (a) => {
      agents.push(a);
      names[a.id] = a.name;
    },
    hasMocks: opts.mockAgents !== false,
  });

  const phase3 = buildPhase3Seed({ now, room, msg, hasMocks: opts.mockAgents !== false });

  return { agents, webhooks, rooms, messages, tasks, usage, turnCounts, phase2, phase3 };
}
