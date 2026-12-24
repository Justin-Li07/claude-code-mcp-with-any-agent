// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import { NOTE_MAX_LENGTH } from '../src/api/types';
import { AppController } from '../src/state/appController';
import { RoomController } from '../src/state/roomController';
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

describe('room notes', () => {
  it('lists oldest first; the owner edits and deletes; text is checked', async () => {
    const notes = await h.api.notes('tessera-chat-ui');
    expect(notes.length).toBeGreaterThanOrEqual(3);
    expect(notes.map((n) => n.createdAt)).toEqual(notes.map((n) => n.createdAt).slice().sort());
    expect(notes.some((n) => n.updatedAt !== null)).toBe(true);
    expect(notes.some((n) => n.author.kind === 'user') && notes.some((n) => n.author.kind === 'agent')).toBe(true);
    const ws = rawSocket(h.server.wsUrl('tessera-chat-ui'));
    await ws.opened;
    const edited = await h.api.updateNote(notes[0].id, 'Messages are oldest first.');
    expect(edited.text).toBe('Messages are oldest first.');
    expect(edited.updatedAt).toBeTruthy();
    expect(await code(h.api.updateNote(notes[0].id, '   '))).toBe('400 invalid_text');
    expect(await code(h.api.updateNote(notes[0].id, 'x'.repeat(NOTE_MAX_LENGTH + 1)))).toBe('400 invalid_text');
    expect(await code(h.api.updateNote(notes[0].id, 'x'.repeat(NOTE_MAX_LENGTH)))).toBe('ok');
    await h.api.deleteNote(notes[1].id);
    expect(await code(h.api.deleteNote(notes[1].id))).toBe('404 not_found');
    await waitFor(() => ws.events.some((e) => e.type === 'note.deleted' && e.noteId === notes[1].id), 2000, 'note.deleted');
    expect(ws.events.filter((e) => e.type === 'note.updated').length).toBe(2);
    ws.close();
  });

  it('agents save notes with remember; a room with 100 notes refuses with notes_full', async () => {
    await h.api.sendMessage('mock-playground', { text: '@mock-a [mock:remember The build uses Vite]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    const n = await h.api.notes('mock-playground');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ text: 'The build uses Vite', author: { kind: 'agent', id: 'mock-a' } });
    expect((await h.api.notes('notes-full')).length).toBe(100);
    await h.api.sendMessage('notes-full', { text: '@mock-a [mock:remember One more]' });
    await waitFor(() => h.server.hub.idle(), 3000, 'idle');
    expect((await h.api.notes('notes-full')).length).toBe(100);
    expect((await h.api.messages('notes-full')).at(-1)!.text).toMatch(/notes_full/);
  });

  it('RoomController loads notes with the room and follows note events', async () => {
    const rc = new RoomController('tessera-chat-ui', { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [20] });
    disposers.push(() => rc.dispose());
    rc.start();
    await waitFor(() => rc.state.conn === 'live', 3000, 'live');
    expect(rc.state.notesLoaded).toBe(true);
    const count = rc.state.notes.length;
    h.server.hub.remember('tessera-chat-ui', { kind: 'agent', id: 'gpt', name: 'GPT' }, 'New fact');
    await waitFor(() => rc.state.notes.length === count + 1, 2000, 'note event');
    expect(rc.state.notes.at(-1)!.text).toBe('New fact');
    const id = rc.state.notes[0].id;
    await rc.updateNote(id, 'Changed');
    expect(rc.state.notes[0].text).toBe('Changed');
    await rc.deleteNote(id);
    expect(rc.state.notes.some((x) => x.id === id)).toBe(false);
  });

  it('notes failing to load do not hold up the chat', async () => {
    h.server.failNext({ path: '/api/rooms/scratchpad/notes', times: 1 });
    const rc = new RoomController('scratchpad', { api: h.api, wsUrl: h.server.wsUrl, WebSocketImpl: WS, delays: [20] });
    disposers.push(() => rc.dispose());
    rc.start();
    await waitFor(() => rc.state.conn === 'live', 3000, 'live');
    expect(rc.state.loaded).toBe(true);
    expect(rc.state.notesLoaded).toBe(false);
  });
});

describe('free API keys', () => {
  const KEY = 'sk-free-test-0123456789abcdef';

  it('needs apiKeyIsFree, shows only hasFreeApiKey, and never returns, sends or logs the key', async () => {
    const appWs = rawSocket(h.server.wsUrl());
    await appWs.opened;
    expect(await code(h.api.createAgent({ name: 'Paid?', provider: 'gpt', apiKey: KEY }))).toBe('400 key_not_marked_free');
    const a = await h.api.createAgent({ name: 'Free GPT', provider: 'gpt', apiKey: KEY, apiKeyIsFree: true });
    expect(a.hasFreeApiKey).toBe(true);
    expect(JSON.stringify(a)).not.toContain(KEY);
    const b = await h.api.updateAgent('claude', { apiKey: KEY, apiKeyIsFree: true });
    expect(b.hasFreeApiKey).toBe(true);
    expect(await code(h.api.updateAgent('gpt', { apiKey: KEY }))).toBe('400 key_not_marked_free');
    expect(await code(h.api.updateAgent('grok-bot', { apiKey: KEY, apiKeyIsFree: true }))).toBe('400 invalid_api_key');
    expect(await code(h.api.updateAgent('gpt', { apiKey: '', apiKeyIsFree: true }))).toBe('400 invalid_api_key');
    h.server.hub.setCredentialStoreDown(true);
    expect(await code(h.api.updateAgent('gpt', { apiKey: KEY, apiKeyIsFree: true }))).toBe('503 credential_store_unavailable');
    h.server.hub.setCredentialStoreDown(false);
    expect((await h.api.agents()).find((x) => x.id === 'grok')!.hasFreeApiKey).toBe(true);
    await waitFor(() => appWs.raw.length > 0, 2000, 'events');
    expect(JSON.stringify(await h.api.agents())).not.toContain(KEY);
    expect(appWs.raw.join('\n')).not.toContain(KEY);
    expect(h.logs.join('\n')).not.toContain(KEY);
    appWs.close();
  });
});

describe('notices', () => {
  it('lists newest first; recall_used at most once per room in the window, app-wide socket only', async () => {
    const list = await h.api.notices();
    expect(new Set(list.map((n) => n.kind))).toEqual(new Set(['sign_in', 'owner_key_shown', 'sign_in_link_created', 'recall_used']));
    expect(list.map((n) => n.createdAt)).toEqual(list.map((n) => n.createdAt).slice().sort().reverse());
    const appWs = rawSocket(h.server.wsUrl());
    const roomWs = rawSocket(h.server.wsUrl('grok-bot-research'));
    await Promise.all([appWs.opened, roomWs.opened]);
    expect(h.server.hub.recallUsed('grok-bot-research')).toEqual({ notice: true });
    expect(h.server.hub.recallUsed('grok-bot-research')).toEqual({ notice: false });
    // No grokbot in the room: same error as a room that does not exist.
    expect(() => h.server.hub.recallUsed('scratchpad')).toThrow(/No room/);
    expect(() => h.server.hub.recallUsed('nope')).toThrow(/No room/);
    await waitFor(() => appWs.events.some((e) => e.type === 'notice'), 2000, 'notice');
    const n = appWs.events.find((e) => e.type === 'notice')!;
    expect(n.type === 'notice' && n.notice.text).toContain('Grok Bot research');
    expect(roomWs.events.some((e) => e.type === 'notice')).toBe(false);
    expect((await h.api.notices())[0].kind).toBe('recall_used');
    appWs.close();
    roomWs.close();
  });

  it('AppController keeps notices newest first, at most 50', async () => {
    const app = new AppController(h.api, h.server.wsUrl(), WS, [20]);
    disposers.push(() => app.dispose());
    app.start();
    await waitFor(() => app.store.get().conn === 'live', 3000, 'live');
    for (let i = 0; i < 55; i++) h.server.hub.addNotice('owner_key_shown', `shown ${i}`);
    await waitFor(() => app.store.get().notices[0]?.text === 'shown 54', 2000, 'notices');
    expect(app.store.get().notices).toHaveLength(50);
  });
});
