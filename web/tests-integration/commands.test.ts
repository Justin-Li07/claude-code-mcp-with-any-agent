// The fake server's commands, over real HTTP and sockets.
import type { CommandRequest } from '../src/api/types';
import { rawSocket, startHarness, startSignedIn, waitFor, type Harness } from './helpers';

describe('fake server: commands that ask first', () => {
  let h: Harness;
  beforeEach(async () => (h = await startHarness()));
  afterEach(() => h.close());

  const pending = () => h.api.request<CommandRequest[]>('GET', '/command-requests?status=pending');
  const decide = (id: string, decision: string, note?: string) => h.api.request<CommandRequest>('POST', `/command-requests/${id}`, { decision, note });
  const control = (name: string, body: object) => fetch(`${h.server.url}/__fake/${name}`, { method: 'POST', body: JSON.stringify(body) });
  async function newRoom(commands: 'off' | 'ask' = 'ask') {
    const room = await h.api.createRoom({ name: 'New', agentIds: ['mock-a'], commands, projectPath: 'C:\\code\\new', access: 'edit' });
    return room.id;
  }
  const last = async (id: string) => (await h.api.messages(id)).at(-1)!;
  async function ask(roomId: string, command: string) {
    await h.api.sendMessage(roomId, { text: `[mock:ask ${command}]` });
    return waitForAsync(async () => (await pending()).find((r) => r.roomId === roomId));
  }
  async function waitForAsync<T>(fn: () => Promise<T | undefined | false>): Promise<T> {
    for (let i = 0; i < 300; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timed out');
  }
  const reply = (id: string, words: string) => waitForAsync(async () => (await last(id)).text.includes(words));

  it('asks on both sockets, waits, and goes on in the same turn', async () => {
    const id = await newRoom();
    const [roomWs, appWs] = [rawSocket(h.server.wsUrl(id)), rawSocket(h.server.wsUrl())];
    await Promise.all([roomWs.opened, appWs.opened]);
    const command = 'echo "a [b]" \u200B\nrm x';
    const r = await ask(id, command);
    expect(r).toMatchObject({ command, agentId: 'mock-a', status: 'pending', warnings: ['deletes'] });
    expect((await last(id)).status).toBe('streaming');
    expect(await decide(r.id, 'allow_once', 'go')).toMatchObject({ status: 'allowed', scope: 'once', note: 'go' });
    await expect(decide(r.id, 'deny')).rejects.toMatchObject({ status: 409, code: 'already_decided' });
    await reply(id, 'allowed: ');
    for (const ws of [roomWs, appWs]) {
      await waitFor(() => ws.events.filter((e) => e.type === 'command-request.updated').length === 2);
      ws.close();
    }
  });

  it('a room rule covers exactly that text, and can be taken back', async () => {
    const id = await newRoom();
    await decide((await ask(id, 'npm test')).id, 'allow_room');
    await reply(id, 'allowed: ');
    await h.api.sendMessage(id, { text: '[mock:ask npm test]' });
    await waitForAsync(async () => (await h.api.messages(id)).filter((m) => m.text === 'allowed: npm test').length === 2);
    expect(await pending()).toEqual([]);
    const spaced = await ask(id, 'npm  test');
    await decide(spaced.id, 'deny');
    await reply(id, 'denied: you said no');
    const rules = await h.api.request<{ id: string; command: string }[]>('GET', `/rooms/${id}/allowed-commands`);
    expect(rules.map((x) => x.command)).toEqual(['npm test']);
    await h.api.request('DELETE', `/rooms/${id}/allowed-commands/${rules[0].id}`);
    await ask(id, 'npm test');
  });

  it('stop, time and deleting the room end a request; off means no card', async () => {
    const id = await newRoom();
    await ask(id, 'one');
    await h.api.stop(id);
    expect(await pending()).toEqual([]);
    await control('command-request', { roomId: id, command: 'two', expiresInMs: 30 });
    await waitForAsync(async () => (await pending()).length === 0);
    await ask(id, 'npm run three');
    expect((await pending())[0].warnings).toEqual(['runs_project_file']);
    await h.api.updateRoom(id, { commands: 'off' });
    expect(await pending()).toEqual([]);
    await reply(id, 'denied: nobody answered');
    await h.api.updateRoom(id, { commands: 'ask' });
    await ask(id, 'four');
    await h.api.deleteRoom(id);
    expect(await pending()).toEqual([]);
    const off = await newRoom('off');
    await h.api.sendMessage(off, { text: '[mock:ask four]' });
    await reply(off, 'denied: not available');
  });

  it('only the signed-in browser can see or answer', async () => {
    const s = await startSignedIn();
    try {
      expect((await fetch(`${s.server.url}/api/command-requests`)).status).toBe(401);
      expect((await fetch(`${s.server.url}/api/command-requests/x`, { method: 'POST', body: '{"decision":"allow_once"}' })).status).toBe(401);
      expect(await s.api.request('GET', '/command-requests?status=pending')).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
