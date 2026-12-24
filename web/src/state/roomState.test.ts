import { agent, msg, room } from '../test/fakes';
import {
  applyEvent,
  applySnapshot,
  initialRoomState,
  isRunning,
  mergeLatestPage,
  settlePending,
  upsertMessage,
  waitingGrokBots,
  type RoomState,
} from './roomState';

function loaded(messages = [msg({ id: 'a', text: 'hello', status: 'streaming' })]): RoomState {
  return applySnapshot(initialRoomState('r1'), {
    room: room({ id: 'r1' }),
    agents: [agent({ id: 'mock-a' })],
    messages,
    tasks: [],
    usage: [],
    pageSize: 50,
  });
}

describe('message.delta offsets', () => {
  it('appends when offset equals the held length', () => {
    const r = applyEvent(loaded(), { type: 'message.delta', messageId: 'a', offset: 5, text: ' world' });
    expect(r.refetch).toBe(false);
    expect(r.state.messages[0].text).toBe('hello world');
  });

  it('ignores a delta we already have (offset below held length)', () => {
    const s = loaded();
    const r = applyEvent(s, { type: 'message.delta', messageId: 'a', offset: 2, text: 'llo' });
    expect(r.refetch).toBe(false);
    expect(r.state).toBe(s);
  });

  it('asks for a refetch when a piece was missed (offset above held length)', () => {
    const s = loaded();
    const r = applyEvent(s, { type: 'message.delta', messageId: 'a', offset: 9, text: 'x' });
    expect(r.refetch).toBe(true);
    expect(r.state.messages[0].text).toBe('hello');
  });

  it('asks for a refetch for a delta on an unknown message', () => {
    expect(applyEvent(loaded(), { type: 'message.delta', messageId: 'zzz', offset: 0, text: 'x' }).refetch).toBe(true);
  });

  it('counts offsets in JavaScript string units (emoji are two)', () => {
    let s = loaded([msg({ id: 'a', text: '', status: 'streaming' })]);
    s = applyEvent(s, { type: 'message.delta', messageId: 'a', offset: 0, text: '😀' }).state;
    const r = applyEvent(s, { type: 'message.delta', messageId: 'a', offset: 2, text: '!' });
    expect(r.refetch).toBe(false);
    expect(r.state.messages[0].text).toBe('😀!');
  });

  it('message.updated replaces the whole message', () => {
    const r = applyEvent(loaded(), { type: 'message.updated', message: msg({ id: 'a', text: 'final', status: 'complete' }) });
    expect(r.state.messages).toHaveLength(1);
    expect(r.state.messages[0]).toMatchObject({ text: 'final', status: 'complete' });
  });
});

describe('duplicate matching by id', () => {
  it('a repeated message.created never adds a second copy', () => {
    const m = msg({ id: 'u1', author: { kind: 'user', id: null, name: 'You' }, text: 'hi' });
    let s = loaded([]);
    s = applyEvent(s, { type: 'message.created', message: m }).state;
    s = applyEvent(s, { type: 'message.created', message: m }).state;
    expect(s.messages.filter((x) => x.id === 'u1')).toHaveLength(1);
  });

  it('a late message.created does not roll back streamed text', () => {
    let s = loaded();
    s = applyEvent(s, { type: 'message.delta', messageId: 'a', offset: 5, text: '!' }).state;
    s = applyEvent(s, { type: 'message.created', message: msg({ id: 'a', text: '', status: 'streaming' }) }).state;
    expect(s.messages[0].text).toBe('hello!');
  });

  it('upsertMessage keeps one entry per id', () => {
    const a = msg({ id: 'x' });
    expect(upsertMessage(upsertMessage([], a, 'created'), a, 'created')).toHaveLength(1);
    expect(upsertMessage([a], { ...a, text: 'new' }, 'replace')[0].text).toBe('new');
  });

  it('the echo of a user message hides the matching pending bubble', () => {
    const pending = [{ tempId: 't1', text: 'hi', state: 'sending' as const, error: null, createdAt: '' }];
    const echo = msg({ id: 'u1', author: { kind: 'user', id: null, name: 'You' }, text: 'hi' });
    expect(settlePending(pending, echo)).toEqual([]);
    expect(settlePending(pending, { ...echo, author: { kind: 'agent', id: 'x', name: 'x' } })).toHaveLength(1);
  });
});

describe('mergeLatestPage', () => {
  const older = [msg({ id: '1' }), msg({ id: '2' }), msg({ id: '3' })];
  it('keeps older pages when the new page overlaps', () => {
    const page = [msg({ id: '2' }), msg({ id: '3', text: 'changed' }), msg({ id: '4' })];
    const r = mergeLatestPage(older, page, 3, false);
    expect(r.messages.map((m) => m.id)).toEqual(['1', '2', '3', '4']);
    expect(r.messages[2].text).toBe('changed');
  });
  it('starts over when the page does not overlap (missed more than a page)', () => {
    const page = [msg({ id: '7' }), msg({ id: '8' }), msg({ id: '9' })];
    const r = mergeLatestPage(older, page, 3, false);
    expect(r.messages.map((m) => m.id)).toEqual(['7', '8', '9']);
    expect(r.hasMore).toBe(true);
  });
});

describe('room, agent, task and usage events', () => {
  it('room.updated with paused is applied, room.deleted marks the room gone', () => {
    let s = applyEvent(loaded(), { type: 'room.updated', room: room({ id: 'r1', paused: true }) }).state;
    expect(s.room?.paused).toBe(true);
    s = applyEvent(s, { type: 'room.deleted', roomId: 'r1' }).state;
    expect(s.deleted).toBe(true);
    expect(s.conn).toBe('gone');
  });

  it('usage.updated and task.updated update live', () => {
    let s = applyEvent(loaded(), { type: 'usage.updated', usage: { agentId: 'mock-a', turns: 3, inputTokens: 10, outputTokens: null } }).state;
    expect(s.usage['mock-a'].turns).toBe(3);
    const task = { id: 't1', roomId: 'r1', title: 'Do it', assigneeId: null, status: 'todo' as const, createdAt: '' };
    s = applyEvent(s, { type: 'task.updated', task }).state;
    s = applyEvent(s, { type: 'task.updated', task: { ...task, status: 'done' } }).state;
    expect(s.tasks).toEqual([{ ...task, status: 'done' }]);
  });

  it('agent.deleted removes the agent but keeps its messages and name', () => {
    const s = applyEvent(loaded([msg({ id: 'a', text: 'bye' })]), { type: 'agent.deleted', agentId: 'mock-a' }).state;
    expect(s.agents['mock-a']).toBeUndefined();
    expect(s.messages[0].author.name).toBe('Mock A');
  });

  it('isRunning uses busyRoomIds for this room only', () => {
    let s = loaded([]);
    s = applyEvent(s, { type: 'agent.updated', agent: agent({ id: 'mock-a', status: 'busy', busyRoomIds: ['other'] }) }).state;
    expect(isRunning(s)).toBe(false);
    s = applyEvent(s, { type: 'agent.updated', agent: agent({ id: 'mock-a', status: 'busy', busyRoomIds: ['r1'] }) }).state;
    expect(isRunning(s)).toBe(true);
  });

  it('waitingGrokBots finds streaming Grok Bot messages', () => {
    let s = loaded([msg({ id: 'g', author: { kind: 'agent', id: 'bot', name: 'Scout' }, status: 'streaming' })]);
    expect(waitingGrokBots(s)).toEqual([]);
    s = applyEvent(s, { type: 'agent.updated', agent: agent({ id: 'bot', provider: 'grokbot', name: 'Scout' }) }).state;
    expect(waitingGrokBots(s).map((a) => a.id)).toEqual(['bot']);
  });
});
