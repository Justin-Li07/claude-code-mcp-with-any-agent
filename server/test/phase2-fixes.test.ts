import Database from 'better-sqlite3';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, Store } from '../src/db.js';
import { startTestApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await t?.close();
  t = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

describe('API keys', () => {
  it('refuses any apiKey or apiKeyIsFree field with api_key_not_supported; agents have no hasFreeApiKey', async () => {
    t = await startTestApp();
    for (const extra of [{ apiKey: 'not-a-real-key-000' }, { apiKeyIsFree: true }, { apiKey: 'x', apiKeyIsFree: true }, { apiKey: null }]) {
      const created = await t.api('POST', '/api/agents', { name: 'Keyed', provider: 'claude', ...extra });
      expect(created.status, JSON.stringify(extra)).toBe(400);
      expect(created.body).toMatchObject({ error: { code: 'api_key_not_supported' } });
      const patched = await t.api('PATCH', '/api/agents/claude', extra);
      expect(patched.status).toBe(400);
      expect(patched.body).toMatchObject({ error: { code: 'api_key_not_supported' } });
    }
    const agents = (await t.api<Record<string, unknown>[]>('GET', '/api/agents')).body;
    expect(agents.some((a) => a.name === 'Keyed')).toBe(false);
    expect(agents.every((a) => !('hasFreeApiKey' in a))).toBe(true);
  });
});

describe('/ws refusal', () => {
  it('answers 401 Unauthorized on the status line', async () => {
    t = await startTestApp();
    const line = await new Promise<string>((resolve, reject) => {
      const s = net.connect(t!.port, '127.0.0.1', () => {
        s.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${t!.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let data = '';
      s.on('data', (d) => (data += d));
      s.on('close', () => resolve(data.split('\r\n')[0]!));
      s.on('error', reject);
    });
    expect(line).toBe('HTTP/1.1 401 Unauthorized');
  });
});

describe('upgrade backups', () => {
  it('a start that fails leaves the database unchanged and no backup; the next start makes exactly one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hub-backup-'));
    dirs.push(dir);
    const file = path.join(dir, 'hub.sqlite');
    // A version 1 database: tables, WAL, and no schema version.
    const v1 = new Database(file);
    v1.pragma('journal_mode = WAL');
    v1.exec("CREATE TABLE rooms (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, project_path TEXT, agent_ids TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, access TEXT NOT NULL DEFAULT 'read', recall INTEGER NOT NULL DEFAULT 1, had_grokbot INTEGER NOT NULL DEFAULT 0, team TEXT, created_at TEXT NOT NULL)");
    v1.exec("INSERT INTO rooms (id, name, agent_ids, created_at) VALUES ('room_1', 'Old', '[]', '2026-01-01')");
    v1.close();
    const backups = () => readdirSync(dir).filter((f) => f.endsWith('.bak'));

    chmodSync(file, 0o444);
    for (let i = 0; i < 2; i++) expect(() => new Store(file)).toThrow();
    expect(backups()).toEqual([]);
    chmodSync(file, 0o666);
    const check = new Database(file, { readonly: true });
    expect(check.pragma('user_version', { simple: true })).toBe(0);
    expect(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'notes'").get()).toEqual({ n: 0 });
    check.close();

    const store = new Store(file);
    expect(store.backupPath).not.toBeNull();
    expect(store.getRoom('room_1')?.name).toBe('Old');
    store.close();
    expect(backups()).toHaveLength(1);
    const again = new Store(file);
    expect(again.backupPath).toBeNull();
    again.close();
    expect(backups()).toHaveLength(1);
    const after = new Database(file, { readonly: true });
    expect(after.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    after.close();
  });
});
