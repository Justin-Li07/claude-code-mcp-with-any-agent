import Database from 'better-sqlite3';
import { cleanName } from './names.js';
import { randomUUID } from 'node:crypto';
import type { RoomFile } from './features/files/types.js';
import { rmSync } from 'node:fs';
import type { Access, Approval, ApprovalPush, ApprovalStatus, Author, MemoryHit, Message, MessageStatus, Note, Notice, Provider, Room, Task, TaskStatus, Team, Usage } from './types.js';

/** An agent as stored. Status is computed by the hub. */
export interface AgentRecord {
  id: string;
  name: string;
  provider: Provider;
  model: string | null;
  instructions: string;
  webhookUrl: string | null;
  teamRoomId: string | null;
  createdAt: string;
}

interface AgentRow {
  id: string;
  name: string;
  provider: Provider;
  model: string | null;
  instructions: string;
  webhook_url: string | null;
  team_room_id: string | null;
  deleted: number;
  created_at: string;
}

/** A stored name as the API returns it (PROTOCOL: Names and invisible characters). */
function readName(name: string, fallback: string): string {
  return cleanName(name) || fallback;
}

function toAgent(r: AgentRow): AgentRecord {
  return {
    id: r.id,
    name: readName(r.name, r.id),
    provider: r.provider,
    model: r.model,
    instructions: r.instructions,
    webhookUrl: r.webhook_url,
    teamRoomId: r.team_room_id,
    createdAt: r.created_at,
  };
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

interface RoomRow {
  id: string;
  name: string;
  project_path: string | null;
  agent_ids: string;
  paused: number;
  streak: number;
  access: Access;
  recall: number;
  had_grokbot: number;
  team: string | null;
  share_to_github: number;
  web_access: number;
  commands: string | null;
  created_at: string;
}

/** What the hub keeps about a team besides the public Team fields. Never sent to clients. */
export interface TeamInternal {
  roomId: string;
  leadId: string;
  /** The agent that started it, or null for an MCP client with the owner key. */
  starterAgentId: string | null;
  /** SHA-256 of the finishKey given to an owner-key client. */
  finishKeyHash: string | null;
  worktreePath: string | null;
  worktreeRoot: string | null;
  baseCommit: string | null;
  /** Name of the Git remote for share_branch and merge_bot_branch, such as origin. */
  remoteName: string | null;
  /**
   * The worktree's own Git folder and the project's common Git folder, recorded when the team was
   * made. Every hub Git command for the team names them explicitly. Absent for teams made before
   * they were recorded; the hub then finds them from the project's repository and stores them.
   */
  gitDir?: string | null;
  commonDir?: string | null;
  /** The owner's message that continued a paused team while the running teams were full. */
  resumeMessageId?: string | null;
}

interface MessageRow {
  seq: number;
  id: string;
  room_id: string;
  author_kind: Author['kind'];
  author_id: string | null;
  author_name: string;
  text: string;
  status: MessageStatus;
  error: string | null;
  reply_to: string | null;
  created_at: string;
}

interface TaskRow {
  id: string;
  room_id: string;
  title: string;
  assignee_id: string | null;
  status: TaskStatus;
  created_at: string;
}

interface UsageRow {
  agent_id: string;
  turns: number;
  input_tokens: number | null;
  output_tokens: number | null;
}

function readTeam(json: string): Team {
  const team = JSON.parse(json) as Team;
  return team.startedBy ? { ...team, startedBy: { ...team.startedBy, name: readName(team.startedBy.name, team.startedBy.id ?? 'MCP client') } } : team;
}

function toRoom(r: RoomRow): Room {
  return {
    id: r.id,
    name: readName(r.name, 'Unnamed room'),
    projectPath: r.project_path,
    agentIds: JSON.parse(r.agent_ids) as string[],
    paused: r.paused === 1,
    createdAt: r.created_at,
    access: r.access,
    recall: r.recall === 1,
    shareToGitHub: r.share_to_github === 1,
    webAccess: r.web_access !== 0,
    commands: r.commands === 'ask' ? 'ask' : 'off',
    team: r.team ? readTeam(r.team) : null,
  };
}

function toMessage(r: MessageRow): Message {
  return {
    id: r.id,
    roomId: r.room_id,
    author: { kind: r.author_kind, id: r.author_id, name: readName(r.author_name, r.author_id ?? 'Unknown') },
    text: r.text,
    status: r.status,
    error: r.error,
    replyTo: r.reply_to,
    createdAt: r.created_at,
    files: [],
  };
}

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    roomId: r.room_id,
    title: r.title,
    assigneeId: r.assignee_id,
    status: r.status,
    createdAt: r.created_at,
  };
}

interface NoteRow {
  id: string;
  room_id: string;
  author_kind: 'user' | 'agent';
  author_id: string | null;
  author_name: string;
  text: string;
  created_at: string;
  updated_at: string | null;
  lesson: number | null;
}

function toNote(r: NoteRow): Note {
  return { id: r.id, roomId: r.room_id, author: { kind: r.author_kind, id: r.author_id, name: readName(r.author_name, r.author_id ?? 'Unknown') }, text: r.text, createdAt: r.created_at, updatedAt: r.updated_at, lesson: !!r.lesson };
}

interface ApprovalRow {
  id: string;
  room_id: string;
  agent_id: string;
  title: string;
  details: string;
  push: string | null;
  status: ApprovalStatus;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  standing: number | null;
  covered_by: string | null;
}

function toApproval(r: ApprovalRow): Approval {
  return {
    id: r.id,
    roomId: r.room_id,
    agentId: r.agent_id,
    title: r.title,
    details: r.details,
    push: r.push ? (JSON.parse(r.push) as ApprovalPush) : null,
    status: r.status,
    note: r.note,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    standing: !!r.standing,
    coveredBy: r.covered_by ?? null,
  };
}

/** SQLite storage. All calls are synchronous. */
/**
 * Schema version, kept in SQLite's user_version. Version 1 databases have none (0); 2 is phase 2.
 * Changes are additive, so a version 1 build can still open a version 2 database.
 */
export const SCHEMA_VERSION = 2;

export class Store {
  /** Features make and use their own tables here; the hub's tables are used only through this class. */
  readonly db: Database.Database;

  /** The files of a message, given by the files feature. */
  filesOf: (messageId: string) => RoomFile[] = () => [];

  /** Where the database was copied before its structure changed, if it was this time. */
  readonly backupPath: string | null = null;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    // Databases made by version 1 have tables but no schema version. Copy the whole database
    // before adding anything, so an upgrade can always be undone by restoring the copy.
    const version = this.db.pragma('user_version', { simple: true }) as number;
    const hasTables = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rooms'").get();
    if (hasTables && version < SCHEMA_VERSION && file !== ':memory:') {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = `${file}.before-schema-${SCHEMA_VERSION}-${stamp}.bak`;
      this.db.prepare('VACUUM INTO ?').run(backup);
      this.backupPath = backup;
    }
    const schema = `
      CREATE TABLE IF NOT EXISTS rooms (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        project_path TEXT,
        agent_ids TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        streak INTEGER NOT NULL DEFAULT 0,
        access TEXT NOT NULL DEFAULT 'read',
        recall INTEGER NOT NULL DEFAULT 1,
        had_grokbot INTEGER NOT NULL DEFAULT 0,
        team TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        instructions TEXT NOT NULL DEFAULT '',
        webhook_url TEXT,
        team_room_id TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        author_kind TEXT NOT NULL,
        author_id TEXT,
        author_name TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        reply_to TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, seq);
      CREATE TABLE IF NOT EXISTS tasks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        assignee_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notices (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      -- Sign-in codes are stored only as SHA-256 hashes. Browser sessions are never stored: they
      -- live in the running hub's memory (auth.ts).
      CREATE TABLE IF NOT EXISTS sign_in_codes (
        hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      DROP TABLE IF EXISTS sessions;
      CREATE TABLE IF NOT EXISTS teams (
        room_id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        author_kind TEXT NOT NULL,
        author_id TEXT,
        author_name TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS notes_room ON notes(room_id, seq);
      CREATE TABLE IF NOT EXISTS approvals (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        details TEXT NOT NULL,
        push TEXT,
        status TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE TABLE IF NOT EXISTS afk_sessions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS afk_sessions_room ON afk_sessions(room_id, seq);
      CREATE TABLE IF NOT EXISTS usage (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        PRIMARY KEY (room_id, agent_id)
      );
    `;
    // Every change is one transaction: if any step fails, the database is left as it was, and
    // this attempt's backup is removed so failed starts do not pile up copies.
    try {
      this.db.transaction(() => {
        this.db.exec(schema);
        this.migrate();
        if ((this.db.pragma('user_version', { simple: true }) as number) < SCHEMA_VERSION) this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
      })();
    } catch (err) {
      if (this.backupPath) rmSync(this.backupPath, { force: true });
      this.db.close();
      throw err;
    }
  }

  /** Adds columns that databases made by earlier builds lack. */
  private migrate(): void {
    const cols = (this.db.prepare('PRAGMA table_info(rooms)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('recall')) this.db.exec('ALTER TABLE rooms ADD COLUMN recall INTEGER NOT NULL DEFAULT 1');
    if (!cols.includes('had_grokbot')) this.db.exec('ALTER TABLE rooms ADD COLUMN had_grokbot INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('share_to_github')) this.db.exec('ALTER TABLE rooms ADD COLUMN share_to_github INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('web_access')) this.db.exec('ALTER TABLE rooms ADD COLUMN web_access INTEGER NOT NULL DEFAULT 1');
    if (!cols.includes('commands')) this.db.exec("ALTER TABLE rooms ADD COLUMN commands TEXT NOT NULL DEFAULT 'off'");
    if (!cols.includes('teams_since_owner')) this.db.exec('ALTER TABLE rooms ADD COLUMN teams_since_owner INTEGER NOT NULL DEFAULT 0');
    const approvalCols = (this.db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).map((c) => c.name);
    // The exact remote URL a push was requested for. Never returned by the API.
    if (!approvalCols.includes('push_url')) this.db.exec('ALTER TABLE approvals ADD COLUMN push_url TEXT');
    // Phase 3: set only by the hub, for AFK sessions' standing approvals and the pushes they covered.
    if (!approvalCols.includes('standing')) this.db.exec('ALTER TABLE approvals ADD COLUMN standing INTEGER NOT NULL DEFAULT 0');
    if (!approvalCols.includes('covered_by')) this.db.exec('ALTER TABLE approvals ADD COLUMN covered_by TEXT');
    // Phase 3: lessons from AFK sessions are notes marked as such. Older builds ignore the column.
    const noteCols = (this.db.prepare('PRAGMA table_info(notes)').all() as { name: string }[]).map((c) => c.name);
    if (!noteCols.includes('lesson')) this.db.exec('ALTER TABLE notes ADD COLUMN lesson INTEGER NOT NULL DEFAULT 0');
  }

  private message(r: MessageRow): Message {
    return { ...toMessage(r), files: this.filesOf(r.id) };
  }

  /** A room as the API returns it. A team's leadId comes from the hub's own record, so older teams have it too. */
  private room(r: RoomRow): Room {
    const room = toRoom(r);
    if (room.team) room.team.leadId = this.getTeamInternal(room.id)?.leadId ?? null;
    return room;
  }

  // Notes ----------------------------------------------------------------------------------------

  insertNote(n: Note): void {
    this.db
      .prepare('INSERT INTO notes (id, room_id, author_kind, author_id, author_name, text, created_at, updated_at, lesson) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(n.id, n.roomId, n.author.kind, n.author.id, n.author.name, n.text, n.createdAt, n.updatedAt, n.lesson ? 1 : 0);
  }

  getNote(id: string): Note | null {
    const r = this.db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as NoteRow | undefined;
    return r ? toNote(r) : null;
  }

  /** Oldest first. */
  listNotes(roomId: string): Note[] {
    return (this.db.prepare('SELECT * FROM notes WHERE room_id = ? ORDER BY seq').all(roomId) as NoteRow[]).map(toNote);
  }

  /** Ordinary notes only; lessons have their own limit. */
  countNotes(roomId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE room_id = ? AND lesson = 0').get(roomId) as { n: number }).n;
  }

  /** Total characters of the room's lessons. */
  lessonChars(roomId: string): number {
    return (this.db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS n FROM notes WHERE room_id = ? AND lesson = 1').get(roomId) as { n: number }).n;
  }

  deleteLessons(roomId: string): string[] {
    const ids = (this.db.prepare('SELECT id FROM notes WHERE room_id = ? AND lesson = 1').all(roomId) as { id: string }[]).map((r) => r.id);
    this.db.prepare('DELETE FROM notes WHERE room_id = ? AND lesson = 1').run(roomId);
    return ids;
  }

  // AFK sessions ---------------------------------------------------------------------------------

  /** Stores a session with any internal fields; the hub strips those before sending. */
  saveAfk<T extends { id: string; roomId: string }>(s: T): void {
    this.db
      .prepare('INSERT INTO afk_sessions (id, room_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
      .run(s.id, s.roomId, JSON.stringify(s));
  }

  getAfk<T>(id: string): T | null {
    const r = this.db.prepare('SELECT data FROM afk_sessions WHERE id = ?').get(id) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as T) : null;
  }

  /** Newest first. */
  listAfk<T>(roomId?: string): T[] {
    const rows = (roomId
      ? this.db.prepare('SELECT data FROM afk_sessions WHERE room_id = ? ORDER BY seq DESC').all(roomId)
      : this.db.prepare('SELECT data FROM afk_sessions ORDER BY seq DESC').all()) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data) as T);
  }

  updateNoteText(id: string, text: string, updatedAt: string): void {
    this.db.prepare('UPDATE notes SET text = ?, updated_at = ? WHERE id = ?').run(text, updatedAt, id);
  }

  deleteNote(id: string): void {
    this.db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  }

  /**
   * Messages and notes in the given rooms whose text contains every word of the query (ignoring
   * case), newest first.
   */
  searchMemory(roomIds: string[], words: string[], limit: number): MemoryHit[] {
    if (!roomIds.length || !words.length) return [];
    const rooms = roomIds.map(() => '?').join(', ');
    const like = words.map(() => "text LIKE ? ESCAPE '\\'").join(' AND ');
    const patterns = words.map((w) => '%' + w.replace(/[\\%_]/g, (c) => '\\' + c) + '%');
    const sql = `
      SELECT 'message' AS kind, m.id AS id, m.room_id AS room_id, r.name AS room_name, m.author_kind AS author_kind, m.author_id AS author_id, m.author_name AS author_name, m.text AS text, m.created_at AS created_at
        FROM messages m JOIN rooms r ON r.id = m.room_id
        WHERE m.room_id IN (${rooms}) AND m.status IN ('complete', 'stopped') AND ${like.replace(/text/g, 'm.text')}
      UNION ALL
      SELECT 'note' AS kind, n.id AS id, n.room_id AS room_id, r.name AS room_name, n.author_kind AS author_kind, n.author_id AS author_id, n.author_name AS author_name, n.text AS text, n.created_at AS created_at
        FROM notes n JOIN rooms r ON r.id = n.room_id
        WHERE n.room_id IN (${rooms}) AND ${like.replace(/text/g, 'n.text')}
      ORDER BY created_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...roomIds, ...patterns, ...roomIds, ...patterns, limit) as {
      kind: 'message' | 'note'; id: string; room_id: string; room_name: string; author_kind: string; author_id: string | null; author_name: string; text: string; created_at: string;
    }[];
    return rows.map((r) => ({
      kind: r.kind,
      id: r.id,
      roomId: r.room_id,
      roomName: readName(r.room_name, 'Unnamed room'),
      author: { kind: r.author_kind, id: r.author_id, name: readName(r.author_name, r.author_id ?? 'Unknown') },
      text: r.text,
      createdAt: r.created_at,
    }));
  }

  // Approvals ----------------------------------------------------------------------------------

  insertApproval(a: Approval, pushUrl: string | null = null): void {
    this.db
      .prepare('INSERT INTO approvals (id, room_id, agent_id, title, details, push, status, note, created_at, decided_at, push_url, standing, covered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.roomId, a.agentId, a.title, a.details, a.push ? JSON.stringify(a.push) : null, a.status, a.note, a.createdAt, a.decidedAt, pushUrl, a.standing ? 1 : 0, a.coveredBy);
  }

  /** The exact remote URL recorded when a push was requested, or null. */
  getApprovalPushUrl(id: string): string | null {
    const r = this.db.prepare('SELECT push_url FROM approvals WHERE id = ?').get(id) as { push_url: string | null } | undefined;
    return r?.push_url ?? null;
  }

  getApproval(id: string): Approval | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
    return r ? toApproval(r) : null;
  }

  /** Newest first. */
  listApprovals(status: ApprovalStatus | null): Approval[] {
    const rows = (status
      ? this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY seq DESC').all(status)
      : this.db.prepare('SELECT * FROM approvals ORDER BY seq DESC').all()) as ApprovalRow[];
    return rows.map(toApproval);
  }

  /** Sets the outcome only if the approval is still pending; returns whether it changed. */
  decideApproval(id: string, status: ApprovalStatus, note: string | null, decidedAt: string): boolean {
    return this.db.prepare("UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(status, note, decidedAt, id).changes === 1;
  }

  /** Changes a decided approval's status, such as approved to failed when a push fails. */
  setApprovalStatus(id: string, status: ApprovalStatus, note: string | null): void {
    this.db.prepare('UPDATE approvals SET status = ?, note = ? WHERE id = ?').run(status, note, id);
  }

  // Notices ------------------------------------------------------------------------------------

  insertNotice(n: Notice): number {
    return Number(this.db.prepare('INSERT INTO notices (id, kind, text, created_at) VALUES (?, ?, ?, ?)').run(n.id, n.kind, n.text, n.createdAt).lastInsertRowid);
  }

  /** Newest first. */
  listNotices(limit: number): Notice[] {
    return (this.db.prepare('SELECT id, kind, text, created_at FROM notices ORDER BY seq DESC LIMIT ?').all(limit) as { id: string; kind: Notice['kind']; text: string; created_at: string }[]).map(
      (r) => ({ id: r.id, kind: r.kind, text: r.text, createdAt: r.created_at }),
    );
  }

  /** Notices added after `seq` (for those written by the server's commands), oldest first. */
  noticesAfter(seq: number): { seq: number; notice: Notice }[] {
    return (this.db.prepare('SELECT seq, id, kind, text, created_at FROM notices WHERE seq > ? ORDER BY seq').all(seq) as { seq: number; id: string; kind: Notice['kind']; text: string; created_at: string }[]).map(
      (r) => ({ seq: r.seq, notice: { id: r.id, kind: r.kind, text: r.text, createdAt: r.created_at } }),
    );
  }

  lastNoticeSeq(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM notices').get() as { s: number }).s;
  }

  // Sign-in codes and sessions (hashes only) ---------------------------------------------------

  insertSignInCode(hash: string, expiresAt: number): void {
    this.db.prepare('INSERT INTO sign_in_codes (hash, expires_at) VALUES (?, ?)').run(hash, expiresAt);
  }

  /** Deletes the code and says whether it existed and had not expired. Each code works once. */
  consumeSignInCode(hash: string, now: number): boolean {
    const row = this.db.prepare('DELETE FROM sign_in_codes WHERE hash = ? RETURNING expires_at').get(hash) as { expires_at: number } | undefined;
    this.db.prepare('DELETE FROM sign_in_codes WHERE expires_at <= ?').run(now);
    return !!row && row.expires_at > now;
  }



  /** Rooms that have recall on and have had a Grok Bot, for the gateway's recall tool. */
  listRecallRooms(): Room[] {
    return (this.db.prepare('SELECT * FROM rooms WHERE recall = 1 AND had_grokbot = 1 ORDER BY seq').all() as RoomRow[]).map((r) => this.room(r));
  }

  markHadGrokBot(id: string): void {
    this.db.prepare('UPDATE rooms SET had_grokbot = 1 WHERE id = ?').run(id);
  }

  close(): void {
    this.db.close();
  }

  /** Marks messages left streaming by a previous run as failed. */
  failInterruptedMessages(error: string): number {
    return this.db
      .prepare(`UPDATE messages SET status = 'failed', error = ? WHERE status = 'streaming'`)
      .run(error).changes;
  }

  // Meta

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  // Agents

  listAgents(): AgentRecord[] {
    return (this.db.prepare('SELECT * FROM agents WHERE deleted = 0 ORDER BY seq').all() as AgentRow[]).map(toAgent);
  }

  getAgent(id: string): AgentRecord | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ? AND deleted = 0').get(id) as AgentRow | undefined;
    return row ? toAgent(row) : null;
  }

  /** True if the id was ever used, including by a deleted agent. */
  agentIdUsed(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id) !== undefined;
  }

  insertAgent(a: AgentRecord): void {
    this.db
      .prepare(
        `INSERT INTO agents (id, name, provider, model, instructions, webhook_url, team_room_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.id, a.name, a.provider, a.model, a.instructions, a.webhookUrl, a.teamRoomId, a.createdAt);
  }

  updateAgent(a: AgentRecord): void {
    this.db
      .prepare('UPDATE agents SET name = ?, model = ?, instructions = ?, webhook_url = ? WHERE id = ? AND deleted = 0')
      .run(a.name, a.model, a.instructions, a.webhookUrl, a.id);
  }

  /** Marks an agent deleted. The row stays so its id is never reused. */
  deleteAgent(id: string): void {
    this.db.prepare('UPDATE agents SET deleted = 1, webhook_url = NULL WHERE id = ?').run(id);
  }

  // Rooms

  listRooms(): Room[] {
    return (this.db.prepare('SELECT * FROM rooms ORDER BY seq').all() as RoomRow[]).map((r) => this.room(r));
  }

  getRoom(id: string): Room | null {
    const row = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as RoomRow | undefined;
    return row ? this.room(row) : null;
  }

  insertRoom(room: Room): void {
    this.db
      .prepare(
        'INSERT INTO rooms (id, name, project_path, agent_ids, paused, access, recall, team, share_to_github, web_access, commands, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        room.id,
        room.name,
        room.projectPath,
        JSON.stringify(room.agentIds),
        room.paused ? 1 : 0,
        room.access,
        room.recall ? 1 : 0,
        room.team ? JSON.stringify(room.team) : null,
        room.shareToGitHub ? 1 : 0,
        room.webAccess ? 1 : 0,
        room.commands,
        room.createdAt,
      );
  }

  getTeamInternal(roomId: string): TeamInternal | null {
    const r = this.db.prepare('SELECT data FROM teams WHERE room_id = ?').get(roomId) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as TeamInternal) : null;
  }

  setTeamInternal(t: TeamInternal): void {
    this.db.prepare('INSERT INTO teams (room_id, data) VALUES (?, ?) ON CONFLICT(room_id) DO UPDATE SET data = excluded.data').run(t.roomId, JSON.stringify(t));
  }

  deleteTeamInternal(roomId: string): void {
    this.db.prepare('DELETE FROM teams WHERE room_id = ?').run(roomId);
  }

  getTeamsSinceOwner(id: string): number {
    return (this.db.prepare('SELECT teams_since_owner AS n FROM rooms WHERE id = ?').get(id) as { n: number } | undefined)?.n ?? 0;
  }

  setTeamsSinceOwner(id: string, n: number): void {
    this.db.prepare('UPDATE rooms SET teams_since_owner = ? WHERE id = ?').run(n, id);
  }

  updateRoom(
    id: string,
    fields: { name?: string; agentIds?: string[]; paused?: boolean; access?: Access; recall?: boolean; team?: Team | null; shareToGitHub?: boolean; webAccess?: boolean; commands?: Room['commands'] },
  ): void {
    if (fields.commands !== undefined) this.db.prepare('UPDATE rooms SET commands = ? WHERE id = ?').run(fields.commands, id);
    if (fields.webAccess !== undefined) this.db.prepare('UPDATE rooms SET web_access = ? WHERE id = ?').run(fields.webAccess ? 1 : 0, id);
    if (fields.shareToGitHub !== undefined) this.db.prepare('UPDATE rooms SET share_to_github = ? WHERE id = ?').run(fields.shareToGitHub ? 1 : 0, id);
    if (fields.recall !== undefined) this.db.prepare('UPDATE rooms SET recall = ? WHERE id = ?').run(fields.recall ? 1 : 0, id);
    if (fields.access !== undefined) this.db.prepare('UPDATE rooms SET access = ? WHERE id = ?').run(fields.access, id);
    if (fields.team !== undefined)
      this.db.prepare('UPDATE rooms SET team = ? WHERE id = ?').run(fields.team ? JSON.stringify(fields.team) : null, id);
    if (fields.name !== undefined) this.db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(fields.name, id);
    if (fields.agentIds !== undefined)
      this.db.prepare('UPDATE rooms SET agent_ids = ? WHERE id = ?').run(JSON.stringify(fields.agentIds), id);
    if (fields.paused !== undefined)
      this.db.prepare('UPDATE rooms SET paused = ? WHERE id = ?').run(fields.paused ? 1 : 0, id);
  }

  getStreak(id: string): number {
    const row = this.db.prepare('SELECT streak FROM rooms WHERE id = ?').get(id) as { streak: number } | undefined;
    return row?.streak ?? 0;
  }

  setStreak(id: string, streak: number): void {
    this.db.prepare('UPDATE rooms SET streak = ? WHERE id = ?').run(streak, id);
  }

  deleteRoom(id: string): void {
    this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
  }

  // Messages

  insertMessage(m: Message): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, room_id, author_kind, author_id, author_name, text, status, error, reply_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.id, m.roomId, m.author.kind, m.author.id, m.author.name, m.text, m.status, m.error, m.replyTo, m.createdAt);
  }

  updateMessage(m: Message): void {
    this.db
      .prepare('UPDATE messages SET text = ?, status = ?, error = ? WHERE id = ?')
      .run(m.text, m.status, m.error, m.id);
  }

  setMessageText(id: string, text: string): void {
    this.db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, id);
  }

  getMessage(id: string): Message | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? this.message(row) : null;
  }

  /** A page of messages, oldest first. Returns null when `before` is not a message in the room. */
  listMessages(roomId: string, before: string | null, limit: number): Message[] | null {
    let rows: MessageRow[];
    if (before) {
      const anchor = this.db
        .prepare('SELECT seq FROM messages WHERE id = ? AND room_id = ?')
        .get(before, roomId) as { seq: number } | undefined;
      if (!anchor) return null;
      rows = this.db
        .prepare('SELECT * FROM messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
        .all(roomId, anchor.seq, limit) as MessageRow[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?')
        .all(roomId, limit) as MessageRow[];
    }
    return rows.reverse().map((r) => this.message(r));
  }

  // Tasks

  listTasks(roomId: string): Task[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE room_id = ? ORDER BY seq').all(roomId) as TaskRow[]).map(toTask);
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  insertTask(t: Task): void {
    this.db
      .prepare('INSERT INTO tasks (id, room_id, title, assignee_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(t.id, t.roomId, t.title, t.assigneeId, t.status, t.createdAt);
  }

  updateTask(t: Task): void {
    this.db
      .prepare('UPDATE tasks SET title = ?, assignee_id = ?, status = ? WHERE id = ?')
      .run(t.title, t.assigneeId, t.status, t.id);
  }

  // Usage

  listUsage(roomId: string): Usage[] {
    const rows = this.db
      .prepare('SELECT agent_id, turns, input_tokens, output_tokens FROM usage WHERE room_id = ?')
      .all(roomId) as UsageRow[];
    return rows.map((r) => ({
      agentId: r.agent_id,
      turns: r.turns,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
    }));
  }

  /** Adds one turn and any reported tokens. Token totals stay null until a provider reports them. */
  addUsage(roomId: string, agentId: string, inputTokens: number | null, outputTokens: number | null): Usage {
    this.db
      .prepare(
        `INSERT INTO usage (room_id, agent_id, turns, input_tokens, output_tokens) VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(room_id, agent_id) DO UPDATE SET
           turns = turns + 1,
           input_tokens = CASE WHEN excluded.input_tokens IS NULL THEN input_tokens
                               ELSE COALESCE(input_tokens, 0) + excluded.input_tokens END,
           output_tokens = CASE WHEN excluded.output_tokens IS NULL THEN output_tokens
                                ELSE COALESCE(output_tokens, 0) + excluded.output_tokens END`,
      )
      .run(roomId, agentId, inputTokens, outputTokens);
    const r = this.db
      .prepare('SELECT agent_id, turns, input_tokens, output_tokens FROM usage WHERE room_id = ? AND agent_id = ?')
      .get(roomId, agentId) as UsageRow;
    return { agentId: r.agent_id, turns: r.turns, inputTokens: r.input_tokens, outputTokens: r.output_tokens };
  }
}
