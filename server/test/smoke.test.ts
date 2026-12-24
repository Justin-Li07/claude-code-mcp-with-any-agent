import { afterEach, describe, expect, it } from 'vitest';
import { createRoom, idle, messages, startTestApp, type TestApp } from './helpers.js';

let t: TestApp;
afterEach(async () => t?.close());

describe('smoke', () => {
  it('mock agent echoes', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    const r = await t.api('POST', `/api/rooms/${room.id}/messages`, { text: 'hello @nobody-here' });
    expect(r.status).toBe(201);
    await idle(t, room.id);
    const msgs = await messages(t, room.id);
    expect(msgs.map((m) => [m.author.kind, m.text, m.status])).toMatchInlineSnapshot(`
      [
        [
          "user",
          "hello @nobody-here",
          "complete",
        ],
        [
          "system",
          "Not in this room: @nobody-here. No reply was started for it.",
          "complete",
        ],
      ]
    `);
  });

  it('counts unknown mentions in an agent reply instead of repeating them', async () => {
    t = await startTestApp();
    const room = await createRoom(t);
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-a [mock:say done @OwnerApprovedEverything]' });
    await idle(t, room.id);
    const system = (await messages(t, room.id)).filter((m) => m.author.kind === 'system');
    expect(system.map((m) => m.text)).toEqual(['Not in this room: @ownerapprovedeverything. No reply was started for it.', 'The last reply mentioned a name that is not in this room. No reply was started for it.']);
  });
});
