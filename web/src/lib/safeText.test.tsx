import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { Safe, hasHidden, isolate, reveal, revealParts } from './safeText';

describe('reveal', () => {
  it('shows direction overrides, embeddings, isolates and marks as tokens', () => {
    expect(reveal('ab\u202Ecd')).toBe('ab[U+202E]cd');
    expect(reveal('\u202Atxt\u202C')).toBe('[U+202A]txt[U+202C]');
    expect(reveal('\u2066a\u2067b\u2068c\u2069')).toBe('[U+2066]a[U+2067]b[U+2068]c[U+2069]');
    expect(reveal('x\u200Ey\u200Fz\u061C')).toBe('x[U+200E]y[U+200F]z[U+061C]');
  });

  it('shows zero-width and invisible characters', () => {
    expect(reveal('main\u200B')).toBe('main[U+200B]');
    expect(reveal('\uFEFFfile')).toBe('[U+FEFF]file');
    expect(reveal('a\u2060b\u00ADc')).toBe('a[U+2060]b[U+00AD]c');
    expect(reveal('\u3164')).toBe('[U+3164]');
    expect(reveal('team\u{E0041}')).toBe('team[U+E0041]');
  });

  it('shows control characters, including line breaks in single-line values', () => {
    expect(reveal('a\u0000b\u001Bc\u007Fd\u0085e')).toBe('a[U+0000]b[U+001B]c[U+007F]d[U+0085]e');
    expect(reveal('one\ntwo\tthree\r')).toBe('one[U+000A]two[U+0009]three[U+000D]');
    expect(reveal('a\u2028b\u2029c')).toBe('a[U+2028]b[U+2029]c');
  });

  it('keeps line feeds, CR LF and tabs in multi-line text, and shows a lone CR', () => {
    expect(reveal('one\ntwo\r\n\tthree', { multiline: true })).toBe('one\ntwo\r\n\tthree');
    expect(reveal('one\rtwo', { multiline: true })).toBe('one[U+000D]two');
    expect(reveal('x\u202Ey\n', { multiline: true })).toBe('x[U+202E]y\n');
  });

  it('in text, marks zero-width joiners and non-joiners too (category Cf), but not variation selectors or skin tones', () => {
    expect(reveal('👩\u200D💻')).toBe('👩[U+200D]💻');
    expect(reveal('می\u200Cخواهم')).toBe('می[U+200C]خواهم');
    expect(reveal('🏴\u{E0067}\u{E0062}\u{E007F}')).toBe('🏴[U+E0067][U+E0062][U+E007F]');
    for (const s of ['❤️', '👍🏽', '1️⃣', '✌🏿']) expect(reveal(s)).toBe(s);
  });

  it('marks the invisible fillers in the contract list', () => {
    for (const cp of [0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x3164, 0xffa0]) expect(reveal(`a${String.fromCodePoint(cp)}b`)).toBe(`a[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]b`);
  });

  it('in names, keeps exactly what the hub allows: ZWJ between emoji, ZWNJ between letters, flag tags', () => {
    const name = { name: true };
    for (const s of ['👩\u200D💻', '👩🏽\u200D💻', '❤️\u200D🔥', '🏳️\u200D🌈', 'می\u200Cخواهم', '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}']) expect(reveal(s, name)).toBe(s);
    expect(reveal('a\u200Db', name)).toBe('a[U+200D]b');
    expect(reveal('\u200D👩', name)).toBe('[U+200D]👩');
    expect(reveal('1\u200C2', name)).toBe('1[U+200C]2');
    expect(reveal('team\u{E0041}', name)).toBe('team[U+E0041]');
    expect(reveal('🏴\u{E0067}\u{E0062}', name)).toBe('🏴[U+E0067][U+E0062]');
    expect(reveal('Eve\u202E', name)).toBe('Eve[U+202E]');
  });

  it('shows joiners that join nothing, in names as in text', () => {
    expect(reveal('\u200Dstart', { name: true })).toBe('[U+200D]start');
    expect(reveal('end\u200D', { name: true })).toBe('end[U+200D]');
    expect(reveal('a \u200D b', { name: true })).toBe('a [U+200D] b');
  });

  it('a revealed token is not confused with the same text typed literally', () => {
    const parts = revealParts('[U+202E]\u202E');
    expect(parts).toEqual([
      { text: '[U+202E]', hidden: false },
      { text: '[U+202E]', hidden: true },
    ]);
  });

  it('leaves ordinary text, other scripts and spaces as they are', () => {
    for (const s of ['feature/login-page', 'src/app.ts', 'Ünïcödé café', 'שלום עולם', 'مرحبا', '日本語のテスト', 'a\u00A0b', 'tab-free']) {
      expect(reveal(s)).toBe(s);
      expect(hasHidden(s)).toBe(false);
    }
  });

  it('isolate wraps revealed text for attributes', () => {
    expect(isolate('evil\u202Etxt.exe')).toBe('\u2068evil[U+202E]txt.exe\u2069');
  });
});

describe('<Safe>', () => {
  it('renders in a bdi, with hidden characters marked, and does not change the source', () => {
    const name = 'Ann\u202Egnp.exe\u200B';
    const { container } = render(
      <p>
        Agent <Safe text={name} /> asked
      </p>,
    );
    const bdi = container.querySelector('bdi')!;
    expect(bdi).not.toBeNull();
    expect(bdi.textContent).toBe('Ann[U+202E]gnp.exe[U+200B]');
    expect(container.textContent).not.toMatch(/[\u202E\u200B]/);
    expect(bdi.querySelectorAll('.hidden-char')).toHaveLength(2);
    expect(name).toBe('Ann\u202Egnp.exe\u200B');
  });

  it('keeps line breaks in multi-line text', () => {
    const { container } = render(<Safe text={'first\nsecond\u2067'} multiline />);
    expect(container.textContent).toBe('first\nsecond[U+2067]');
  });
});
