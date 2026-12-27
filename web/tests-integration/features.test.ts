// The fake server's side of a feature (fake-server/features): routes, controls, raw answers and turns.
import type { FakeFeature, MakeFakeFeature } from '../fake-server/features/feature';
import type { RoomFile } from '../src/api/types';
import { rawSocket, startHarness, startSignedIn, waitFor } from './helpers';

const list = vi.hoisted(() => ({ FAKE_FEATURES: [] as MakeFakeFeature[] }));
vi.mock('../fake-server/features', () => list);

const file = { id: 'f1', name: 'a.png' } as RoomFile;

function use(f: Partial<FakeFeature>) {
  list.FAKE_FEATURES.splice(0, 9, () => ({ name: 'files', ...f }));
}

describe('fake server features', () => {
  it('serves a feature’s routes and controls behind sign-in, and never logs a ticket', async () => {
    use({
      routes: [['GET', /^\/api\/things\/([^/]+)$/, (m) => [200, { id: m[1] }]]],
      controls: [['POST', /^\/__fake\/thing$/, (_m, b) => [200, b]]],
      raw: {
        path: /^\/(media|api\/upload)\//,
        handle: async (_req, res) => void res.writeHead(200, { 'Content-Type': 'image/png' }).end('bytes'),
      },
    });
    const h = await startSignedIn();
    try {
      expect(await h.api.request('GET', '/things/7')).toEqual({ id: '7' });
      expect((await fetch(`${h.server.url}/api/things/7`)).status).toBe(401);
      expect((await fetch(`${h.server.url}/api/upload/x`)).status).toBe(401);
      expect(await (await fetch(`${h.server.url}/media/secret-ticket`)).text()).toBe('bytes');
      expect(await (await fetch(`${h.server.url}/__fake/thing`, { method: 'POST', body: '{"a":1}' })).json()).toEqual({ a: 1 });
      expect(h.logs.join('\n')).toContain('GET /media/… 200');
      expect(h.logs.join('\n')).not.toContain('secret-ticket');
    } finally {
      await h.close();
    }
  });

  it('lets a feature work during a turn, attach files and follow the room', async () => {
    const calls: string[] = [];
    use({
      messageFiles: (_r, b) => (Array.isArray(b.fileIds) ? [file] : []),
      beforeReply: async (t) => {
        await t.wait(t.source.includes('long') ? 60_000 : 1);
        return t.source.includes('own words') ? 'my own words' : undefined;
      },
      afterTurn: (t) => void calls.push(t.message.status),
      roomDeleted: (id) => void calls.push(`deleted ${id}`),
    });
    const h = await startHarness();
    const room = await h.api.createRoom({ name: 'New', agentIds: ['mock-a'] });
    expect(room.commands).toBe('off');
    expect((await h.api.updateRoom(room.id, { commands: 'ask' })).commands).toBe('ask');
    const s = rawSocket(h.server.wsUrl(room.id));
    await s.opened;
    const last = async () => (await h.api.messages(room.id)).at(-1)!;
    try {
      const sent = await h.api.sendMessage(room.id, { text: '', fileIds: ['f1'] });
      expect(sent.files).toEqual([file]);
      await expect(h.api.sendMessage(room.id, { text: '' })).rejects.toMatchObject({ code: 'invalid_text' });
      await waitFor(() => calls.length === 1);
      await h.api.sendMessage(room.id, { text: 'use your own words' });
      await waitFor(() => calls.length === 2);
      expect(await last()).toMatchObject({ text: 'my own words', status: 'complete', files: [] });
      await h.api.sendMessage(room.id, { text: 'a long one' });
      await waitFor(() => s.events.filter((e) => e.type === 'message.created').length === 6);
      await h.api.stop(room.id);
      await waitFor(() => calls.length === 3);
      expect(calls).toEqual(['complete', 'complete', 'stopped']);
      await h.api.deleteRoom(room.id);
      expect(calls.at(-1)).toBe(`deleted ${room.id}`);
    } finally {
      s.close();
      await h.close();
    }
  });
});
