import { describe, expect, it } from 'vitest';
import { hasSignInCode, takeSignInCode, type LocationLike } from './signIn';
import { parseHash } from './hooks';

function fakeWin(hash: string, pathname = '/', search = '') {
  const calls: string[] = [];
  const win: LocationLike = {
    location: { pathname, search, hash },
    history: {
      state: null,
      replaceState: (_d, _u, url) => {
        calls.push(String(url));
        const i = String(url).indexOf('#');
        win.location.hash = i === -1 ? '' : String(url).slice(i);
      },
    },
  };
  return { win, calls };
}

describe('takeSignInCode', () => {
  it('takes #signin=X and leaves no fragment behind', () => {
    const { win, calls } = fakeWin('#signin=abc_DEF-123');
    expect(takeSignInCode(win)).toBe('abc_DEF-123');
    expect(calls).toEqual(['/']);
    expect(win.location.hash).toBe('');
    expect(parseHash(win.location.hash)).toEqual({ name: 'home' });
  });

  it('keeps the route and other parameters, and the path and query', () => {
    const { win, calls } = fakeWin('#/room/abc?signin=xyz&tab=notes', '/app/', '?v=1');
    expect(takeSignInCode(win)).toBe('xyz');
    expect(calls).toEqual(['/app/?v=1#/room/abc?tab=notes']);
    const { win: w2 } = fakeWin('#/?signin=xyz');
    expect(takeSignInCode(w2)).toBe('xyz');
    expect(w2.location.hash).toBe('#/');
  });

  it('removes an empty code and returns it as an empty string', () => {
    const { win } = fakeWin('#signin=');
    expect(takeSignInCode(win)).toBe('');
    expect(win.location.hash).toBe('');
  });

  it('drops an odd-shaped fragment entirely rather than leave the code', () => {
    const { win } = fakeWin('#/agents&signin=zzz');
    expect(takeSignInCode(win)).toBe('zzz');
    expect(win.location.hash).toBe('');
  });

  it('does nothing without a code', () => {
    for (const h of ['', '#/agents', '#/room/abc', '#/room/barsignin=1']) {
      const { win, calls } = fakeWin(h);
      expect(takeSignInCode(win)).toBeNull();
      expect(calls).toEqual([]);
    }
  });

  it('ignores the old #code= form, so it stays in place and is never sent', () => {
    const { win, calls } = fakeWin('#code=abc');
    expect(takeSignInCode(win)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('hasSignInCode', () => {
  it('spots a code without reading it', () => {
    expect(hasSignInCode('#signin=x')).toBe(true);
    expect(hasSignInCode('#/room/a?signin=x')).toBe(true);
    expect(hasSignInCode('#/room/signin=x')).toBe(false);
    expect(hasSignInCode('')).toBe(false);
  });
});
