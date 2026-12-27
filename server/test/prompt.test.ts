import { afterEach, describe, expect, it } from 'vitest';
import { buildPrompt, HISTORY_BUDGET, MAX_TRIGGER, PromptTooLong } from '../src/prompt.js';
import type { Message } from '../src/types.js';
import { createRoom, idle, messages, startTestApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

function msg(id: string, text: string, kind: 'user' | 'agent' = 'agent'): Message {
  return { id, roomId: 'r', author: { kind, id: kind === 'agent' ? 'mock-a' : null, name: kind === 'agent' ? 'Mock A' : 'You' }, text, status: 'complete', error: null, replyTo: null, createdAt: '', files: [] };
}

const parts = (history: Message[], trigger: Message) => ({
  agent: { id: 'mock-b', name: 'Mock B', instructions: '' },
  roomName: 'Room',
  others: [{ id: 'mock-a', name: 'Mock A' }],
  cwd: '/tmp/x',
  canEdit: false,
  history,
  trigger,
});

describe('prompts', () => {
  it('include the message being answered in full, even when history is dropped', () => {
    const big = 'handoff-start ' + 'x'.repeat(150_000) + ' handoff-end';
    const history = [msg('m1', 'old '.repeat(HISTORY_BUDGET / 4), 'user'), msg('m2', 'recent note', 'user')];
    const trigger = msg('m3', big);
    const p = buildPrompt(parts([...history, trigger], trigger));
    expect(p).toContain(big);
    expect(p.endsWith(big)).toBe(true);
    expect(p).toContain('recent note');
    expect(p).toContain('1 older message is left out');
    expect(p).toContain('Message to answer, from [agent] Mock A:');
  });

  it('fail with a plain reason instead of cutting a message that is too long', () => {
    const trigger = msg('m1', 'y'.repeat(MAX_TRIGGER + 1));
    expect(() => buildPrompt(parts([trigger], trigger))).toThrow(PromptTooLong);
    expect(() => buildPrompt(parts([trigger], trigger))).toThrow(/Save it as a file/);
  });

  it('a 50,000-character hand-off reaches the next agent whole', async () => {
    t = await startTestApp({ mockChunkMs: 0 });
    const room = await createRoom(t);
    const big = 'B'.repeat(25_000) + ' middle ' + 'E'.repeat(25_000);
    // The directive sits in a code span so the owner's message itself does not mention mock-b.
    await t.api('POST', `/api/rooms/${room.id}/messages`, { text: '@mock-a `[mock:say @mock-b ' + big + ']`' });
    await idle(t, room.id, 60_000);
    const replies = (await messages(t, room.id)).filter((m) => m.author.id === 'mock-b');
    expect(replies).toHaveLength(1);
    // mock-b echoes the trigger it was given, without the @.
    expect(replies[0]!.text).toBe('echo: mock-b ' + big);
  }, 90_000);
});
