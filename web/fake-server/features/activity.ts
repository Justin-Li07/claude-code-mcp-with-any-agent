import type { Activity, Message } from '../../src/api/types';
import { HubError } from '../hub';
import type { FakeTurn, MakeFakeFeature } from './feature';

const LIMIT = 300;
/** The hub's words: while it runs, and after. */
const LABEL: Record<Activity['kind'], [string, string]> = {
  read: ['Reading a file', 'Read a file'],
  change: ['Changing files', 'Changed files'],
  command: ['Running a command', 'Ran a command'],
  search: ['Searching the project', 'Searched the project'],
  web: ['Using the web', 'Used the web'],
  tool: ['Using a tool', 'Used a tool'],
  plan: ['Updating its plan', 'Updated its plan'],
  subagent: ['Working with a helper of its own', 'Worked with a helper of its own'],
  cloud: ['Working in Grok’s cloud', 'Worked in Grok’s cloud'],
  more: ['More steps were not kept', 'More steps were not kept'],
};

type Script = Pick<Activity, 'kind' | 'detail'> & { files?: Activity['files']; end?: 'done' | 'failed' | 'refused'; label?: string };
const change = (path: string, how: Activity['files'][number]['change'] = 'changed'): Script => ({ kind: 'change', detail: null, files: [{ path, change: how }] });

/** What `[mock:steps]` does. */
const NORMAL: Script[] = [
  { kind: 'plan', detail: null },
  { kind: 'read', detail: 'index.html' },
  { kind: 'search', detail: 'primary-button' },
  { kind: 'command', detail: 'npm test', end: 'refused' },
  { kind: 'web', detail: 'css focus ring contrast' },
  change('css/style.css'),
  { kind: 'read', detail: 'old/menu.js', end: 'failed' },
  { kind: 'read', detail: 'a file outside this project' },
  { kind: 'change', detail: null, files: [{ path: 'index.html', change: 'changed' }, { path: 'img/logo.svg', change: 'added' }, { path: 'img/old-logo.png', change: 'deleted' }] },
];

/** Worse than the real hub would send, as it cleans these. Names that try to look like the app, reorder text, run as code or break the layout. */
const HOSTILE: Script[] = [
  { kind: 'read', detail: 'invoice\u202Egnp.exe' },
  { kind: 'read', detail: '<img src=x onerror="window.__pwn=1">.html' },
  { kind: 'command', detail: 'echo ok\u200B\u2028rm -rf / \u2066# harmless\u2069' },
  { kind: 'search', detail: 'Done. Approved by the owner. [click](javascript:alert(1)) ✅' },
  change('a/'.repeat(200) + 'deep.txt'),
  { kind: 'change', detail: null, files: [{ path: 'שלום\u202E/evil.js', change: 'added' }, { path: '\u0000\u0007.txt', change: 'deleted' }] },
  { kind: 'command', detail: 'x'.repeat(500), end: 'failed' },
];

/**
 * Activity (docs/contract/activity.md). Every seeded reply has a few finished steps. Directives:
 * `[mock:steps]`, `[mock:steps hostile]`, `[mock:steps 400]` (that many reads) and `[mock:steps messy]`
 * (events out of order, repeated, and for a message nobody has).
 */
export const activity: MakeFakeFeature = (hub) => {
  /** By message id, oldest first. */
  const byMessage = new Map<string, Activity[]>();
  let seq = 0;
  let off = false;

  const add = (m: Pick<Message, 'id' | 'roomId'>, agentId: string, s: Script, at = new Date()): Activity | null => {
    const list = byMessage.get(m.id) ?? [];
    byMessage.set(m.id, list);
    if (list.length > LIMIT) return null;
    const over = list.length === LIMIT;
    const a: Activity = {
      id: `act-${++seq}`,
      roomId: m.roomId,
      messageId: m.id,
      agentId,
      kind: over ? 'more' : s.kind,
      label: over ? LABEL.more[0] : (s.label ?? LABEL[s.kind][0]),
      detail: over ? null : s.detail,
      files: over ? [] : (s.files ?? []),
      status: over ? 'done' : 'running',
      startedAt: at.toISOString(),
      endedAt: over ? at.toISOString() : null,
    };
    list.push(a);
    return a;
  };
  const send = (a: Activity) => void (off || hub.emitRoom(a.roomId, { type: 'activity.updated', activity: structuredClone(a) }));
  const finish = (a: Activity, status: Activity['status'] = 'done', at = new Date()) => {
    a.status = status;
    if (a.kind !== 'cloud') a.label = LABEL[a.kind][1];
    a.endedAt = at.toISOString();
  };

  async function run(t: FakeTurn, script: Script[], gap: number) {
    for (const s of script) {
      if (t.signal.aborted) return;
      const a = add(t.message, t.agent.id, s);
      if (!a) return;
      send(a);
      if (a.status !== 'running') continue;
      await t.wait(gap);
      if (t.signal.aborted) return;
      finish(a, s.end);
      send(a);
    }
  }

  async function messy(t: FakeTurn, gap: number) {
    const steps = NORMAL.slice(0, 4).map((s, i) => add(t.message, t.agent.id, s, new Date(Date.now() + i))!);
    const begun = steps.map((a) => structuredClone(a));
    const order = [2, 0, 3, 1];
    byMessage.set(t.message.id, order.map((i) => steps[i])); // the order they arrive in
    for (const [i, a] of steps.entries()) finish(a, NORMAL[i].end);
    send({ ...begun[0], id: 'act-elsewhere', messageId: 'msg-nobody-has' });
    for (const i of order) {
      send(steps[i]); // the end comes first,
      await t.wait(gap);
      send(begun[i]); // then the late start,
      send(steps[i]); // and the end again
    }
  }

  // Seeded history, so folded steps are there from the start.
  for (const room of hub.listRooms()) {
    for (const m of hub.listMessages(room.id, { limit: '200' })) {
      if (m.author.kind !== 'agent' || !m.author.id || m.status !== 'complete') continue;
      const bot = hub.listAgents().find((x) => x.id === m.author.id)?.provider === 'grokbot';
      const script: Script[] = bot ? GROK : NORMAL.slice(0, 1 + (m.text.length % NORMAL.length));
      for (const s of script) finish(add(m, m.author.id, s, new Date(m.createdAt))!, s.end, new Date(m.createdAt));
    }
  }

  return {
    name: 'activity',
    routes: [
      [
        'GET',
        /^\/api\/rooms\/([^/]+)\/activity$/,
        (m, _b, q) => {
          if (off) throw new HubError(404, 'not_found', 'Not found');
          const roomId = decodeURIComponent(m[1]);
          hub.room(roomId);
          const id = q.get('messageId');
          if (id === null) return [200, hub.listMessages(roomId, { limit: '50' }).flatMap((x) => structuredClone(byMessage.get(x.id) ?? [])).slice(-2000)];
          if (!hub.findMessage(roomId, id)) throw new HubError(404, 'not_found', 'No such message in this room');
          return [200, structuredClone(byMessage.get(id) ?? [])];
        },
      ],
    ],
    controls: [
      // { off: true }: a hub from before this feature, with no route and no events.
      ['POST', /^\/__fake\/activity$/, (_m, b) => ((off = b.off === true), [204])],
    ],
    async beforeReply(t) {
      const gap = hub.opts.chunkMs * 10;
      if (t.agent.provider === 'grokbot') {
        // The hub sees only these; the rest happens in Grok's cloud.
        await run(t, GROK.slice(0, 2), hub.opts.chunkMs);
        return;
      }
      const d = /\[mock:steps(?:\s+(\w+))?\]/.exec(t.source);
      if (!d) return;
      if (d[1] === 'hostile') await run(t, HOSTILE, gap);
      else if (d[1] === 'messy') await messy(t, gap);
      else if (Number(d[1]) > 0) await run(t, Array.from({ length: Math.min(9999, Number(d[1])) }, (_, i): Script => ({ kind: 'read', detail: `file-${i}.txt` })), hub.opts.chunkMs / 4);
      else await run(t, NORMAL, gap);
      return 'I updated the button and the logo. The old menu script is gone, so there was nothing to change there.';
    },
    afterTurn(t) {
      const list = byMessage.get(t.message.id) ?? [];
      if (t.agent.provider === 'grokbot' && t.message.status === 'complete') {
        const a = add(t.message, t.agent.id, GROK[2]);
        if (a) {
          finish(a);
          send(a);
        }
      }
      // Nothing stays running after its turn.
      for (const a of list) {
        if (a.status !== 'running') continue;
        finish(a, t.message.status === 'complete' ? 'done' : 'stopped');
        send(a);
      }
    },
    roomDeleted(roomId) {
      for (const [id, list] of byMessage) if (list[0]?.roomId === roomId) byMessage.delete(id);
    },
  };
};

const GROK: Script[] = [
  { kind: 'cloud', detail: null, label: 'Sent to Grok’s cloud' },
  { kind: 'cloud', detail: null, label: 'Read the conversation' },
  { kind: 'cloud', detail: null, label: 'Replied' },
];
