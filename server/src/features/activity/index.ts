import { randomUUID } from 'node:crypto';
import type { ActivityUpdate } from '../../adapters/types.js';
import { HubError } from '../../types.js';
import type { FeatureFactory, TurnContext } from '../feature.js';
import { cleanDetail, cleanUrl, OUTSIDE, relativePath, secretEnvValues } from './clean.js';
import type { Activity, ActivityFile, ActivityKind, ActivityStatus } from './types.js';

export const MAX_STEPS = 300;
export const MAX_FILES = 50;
const ROOM_MESSAGES = 50;
const ROOM_STEPS = 2_000;

/** The hub's own words: while it runs, and after. */
const LABELS: Record<ActivityKind, [string, string]> = {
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
const CLOUD: Record<NonNullable<ActivityUpdate['cloud']>, string> = {
  sent: 'Sent to Grok’s cloud',
  read: 'Read the conversation',
  replied: 'Replied',
};

interface Row {
  id: string;
  room_id: string;
  message_id: string;
  agent_id: string;
  kind: ActivityKind;
  label: string;
  detail: string | null;
  files: string;
  status: ActivityStatus;
  started_at: string;
  ended_at: string | null;
}

function toActivity(r: Row): Activity {
  return {
    id: r.id,
    roomId: r.room_id,
    messageId: r.message_id,
    agentId: r.agent_id,
    kind: r.kind,
    label: r.label,
    detail: r.detail,
    files: JSON.parse(r.files) as ActivityFile[],
    status: r.status,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

/** What each agent is doing, step by step. See docs/contract/activity.md. */
export const activity: FeatureFactory = (host) => {
  host.db.exec(`
    CREATE TABLE IF NOT EXISTS activity (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      detail TEXT,
      files TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );
    CREATE INDEX IF NOT EXISTS activity_message ON activity(message_id, seq);
    CREATE INDEX IF NOT EXISTS activity_room ON activity(room_id, seq);
  `);
  const now = () => new Date().toISOString();
  // Steps a previous run left open.
  host.db.prepare("UPDATE activity SET status = 'stopped', ended_at = ? WHERE status = 'running'").run(now());
  const insert = host.db.prepare(
    'INSERT INTO activity (id, room_id, message_id, agent_id, kind, label, detail, files, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const update = host.db.prepare('UPDATE activity SET label = ?, detail = ?, files = ?, status = ?, ended_at = ? WHERE id = ?');
  const envSecrets = secretEnvValues(process.env);

  /** Steps of the turns running now, by message id and then by the CLI's own key. */
  const live = new Map<string, { steps: Map<string, Activity>; full: boolean }>();

  const save = (a: Activity, isNew: boolean) => {
    const files = JSON.stringify(a.files);
    if (isNew) insert.run(a.id, a.roomId, a.messageId, a.agentId, a.kind, a.label, a.detail, files, a.status, a.startedAt, a.endedAt);
    else update.run(a.label, a.detail, files, a.status, a.endedAt, a.id);
    host.emit({ type: 'activity.updated', activity: { ...a } }, a.roomId);
  };

  const setStatus = (a: Activity, status: ActivityStatus) => {
    a.status = status;
    if (status === 'running') a.endedAt = null;
    else a.endedAt ??= now();
    if (a.kind !== 'cloud') a.label = LABELS[a.kind][status === 'running' ? 0 : 1];
  };

  /** Fills in what the update says, cleaned. */
  const describe = (a: Activity, u: ActivityUpdate, turn: TurnContext) => {
    const known = [...turn.secrets, ...envSecrets];
    if (u.files) {
      let outside = false;
      const files: ActivityFile[] = [];
      for (const f of u.files) {
        const p = relativePath(f.path, turn.cwd, known);
        if (p === null) outside = true;
        else if (files.length < MAX_FILES) files.push({ path: p, change: f.change });
      }
      a.files = files;
      a.detail = outside ? OUTSIDE : null;
    }
    if (u.path !== undefined) a.detail = u.path === null ? null : (relativePath(u.path, turn.cwd, known) ?? OUTSIDE);
    if (u.url !== undefined) a.detail = cleanUrl(u.url, known);
    if (u.detail !== undefined) a.detail = cleanDetail(u.detail, known);
    if (u.created) a.files = a.files.map((f) => ({ ...f, change: 'added' }));
    if (u.cloud) a.label = CLOUD[u.cloud];
  };

  return {
    name: 'activity',

    routes(add) {
      add('GET', '/api/rooms/:id/activity', ({ params, url }) => {
        const roomId = host.room(params[0]!).id;
        const messageId = url.searchParams.get('messageId');
        if (messageId !== null) {
          if (host.message(messageId)?.roomId !== roomId) throw new HubError(404, 'not_found', 'No such message in this room');
          return (host.db.prepare('SELECT * FROM activity WHERE message_id = ? ORDER BY seq').all(messageId) as Row[]).map(toActivity);
        }
        const rows = host.db
          .prepare(
            `SELECT * FROM activity WHERE room_id = ? AND message_id IN (SELECT id FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT ${ROOM_MESSAGES})
             ORDER BY seq DESC LIMIT ${ROOM_STEPS}`,
          )
          .all(roomId, roomId) as Row[];
        return rows.reverse().map(toActivity);
      });
    },

    onActivity(turn, u) {
      let t = live.get(turn.messageId);
      if (!t) live.set(turn.messageId, (t = { steps: new Map(), full: false }));
      const known = t.steps.get(u.key);
      if (known) {
        const before = JSON.stringify(known);
        describe(known, u, turn);
        // A refusal is the last word; otherwise a finished step does not start again.
        if (u.status !== 'running' && known.status !== 'refused') setStatus(known, u.status);
        if (JSON.stringify(known) !== before) save(known, false);
        return;
      }
      if (!u.kind || t.full) return;
      const base = { id: `act_${randomUUID()}`, roomId: turn.roomId, messageId: turn.messageId, agentId: turn.agentId, startedAt: now(), endedAt: null };
      if (t.steps.size >= MAX_STEPS) {
        t.full = true;
        save({ ...base, kind: 'more', label: LABELS.more[1], detail: null, files: [], status: 'done', endedAt: base.startedAt }, true);
        return;
      }
      const a: Activity = { ...base, kind: u.kind, label: LABELS[u.kind][0], detail: null, files: [], status: 'running' };
      describe(a, u, turn);
      setStatus(a, u.status);
      t.steps.set(u.key, a);
      save(a, true);
    },

    afterTurn(turn, final) {
      const t = live.get(turn.messageId);
      live.delete(turn.messageId);
      for (const a of t?.steps.values() ?? []) {
        if (a.status !== 'running') continue;
        setStatus(a, final.status === 'complete' ? 'done' : 'stopped');
        save(a, false);
      }
    },
  };
};
