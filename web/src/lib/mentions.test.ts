import { agent } from '../test/fakes';
import { findMentionQuery, insertMention, insideCode, mentionOptions, parseMentions } from './mentions';

describe('findMentionQuery', () => {
  it('finds a mention at the start, after whitespace or after "("', () => {
    expect(findMentionQuery('@ge', 3)).toEqual({ start: 0, query: 'ge' });
    expect(findMentionQuery('hi @ge', 6)).toEqual({ start: 3, query: 'ge' });
    expect(findMentionQuery('(@ge', 4)).toEqual({ start: 1, query: 'ge' });
    expect(findMentionQuery('hi @', 4)).toEqual({ start: 3, query: '' });
  });
  it('ignores emails, words and code', () => {
    expect(findMentionQuery('me@ge', 5)).toBeNull();
    expect(findMentionQuery('`@ge', 4)).toBeNull();
    expect(findMentionQuery('```\n@ge', 7)).toBeNull();
    expect(findMentionQuery('hello', 5)).toBeNull();
  });
  it('insideCode tracks code spans and fences', () => {
    expect(insideCode('a `b` @x', 6)).toBe(false);
    expect(insideCode('a `b @x', 5)).toBe(true);
    expect(insideCode('```\ncode\n```\n@x', 13)).toBe(false);
  });
});

describe('mentionOptions', () => {
  const agents = [
    agent({ id: 'claude', name: 'Claude' }),
    agent({ id: 'gemini', name: 'Gemini', status: 'unavailable', statusReason: 'Gemini CLI is not installed' }),
    agent({ id: 'reviewer-2', name: 'Code Reviewer' }),
  ];
  it('matches id first, then name, and offers @all', () => {
    expect(mentionOptions(agents, '').map((o) => o.id)).toEqual(['claude', 'gemini', 'reviewer-2', 'all']);
    expect(mentionOptions(agents, 'rev').map((o) => o.id)).toEqual(['reviewer-2']);
    expect(mentionOptions(agents, 'code').map((o) => o.id)).toEqual(['reviewer-2']);
    expect(mentionOptions(agents, 'zzz')).toEqual([]);
  });
  it('shows the reason for unavailable agents', () => {
    expect(mentionOptions(agents, 'gem')[0].hint).toBe('unavailable: Gemini CLI is not installed');
  });
});

describe('insertMention', () => {
  it('replaces the typed query with the agent id and a space', () => {
    const text = 'please @cod check';
    const q = findMentionQuery(text, 11)!;
    expect(insertMention(text, q, 11, 'reviewer-2')).toEqual({ text: 'please @reviewer-2 check', caret: 19 });
  });
  it('replaces the rest of a partly typed word after the caret', () => {
    const q = findMentionQuery('@clxyz', 3)!;
    expect(insertMention('@clxyz', q, 3, 'claude').text).toBe('@claude ');
  });
});

describe('parseMentions', () => {
  it('lists mentions once each, in order, lower-cased, skipping code', () => {
    expect(parseMentions('@Claude then (@gpt) and @claude, `@grok`, me@x')).toEqual(['claude', 'gpt']);
  });
});
