import { render } from '@testing-library/react';
import { Markdown } from './Markdown';
import { safeUrl } from '../lib/safeUrl';

function html(text: string) {
  const { container } = render(<Markdown text={text} />);
  return container;
}

describe('safe Markdown rendering of untrusted text', () => {
  it('renders ordinary Markdown', () => {
    const c = html('**bold** and `code`\n\n- item\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    expect(c.querySelector('strong')?.textContent).toBe('bold');
    expect(c.querySelector('code')?.textContent).toBe('code');
    expect(c.querySelector('li')?.textContent).toBe('item');
    expect(c.querySelector('table')).not.toBeNull();
  });

  const hostile = [
    '<script>window.__pwned = 1</script>',
    '<img src=x onerror="window.__pwned=1">',
    '<iframe src="https://evil.example"></iframe>',
    '<a href="javascript:alert(1)">click</a>',
    '<div onclick="alert(1)" style="position:fixed">overlay</div>',
    '<svg><script>alert(1)</script></svg>',
    '<style>body{display:none}</style>',
    '<form action="https://evil.example"><input name=x></form>',
  ];

  it.each(hostile)('shows raw HTML as literal text, never as markup: %s', (input) => {
    const c = html(input);
    // Every tag is shown, exactly as written, as text.
    expect(c.textContent?.replace(/\s+/g, '')).toBe(input.replace(/\s+/g, ''));
    expect(c.querySelector('a')).toBeNull();
    expect(c.querySelector('script, iframe, style, form, input, svg, div[onclick]')).toBeNull();
    expect(c.querySelector('img')).toBeNull();
    for (const el of Array.from(c.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.startsWith('on')).toBe(false);
        expect(attr.name).not.toBe('style');
      }
    }
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('treats every kind of raw HTML the same way: script content, img, iframe and javascript: links are all text', () => {
    const input = [
      'Before <script>steal()</script> after',
      '<script>\nsteal()\n</script>',
      '<img src=https://evil.example/t.png onerror=alert(1)>',
      'inline <img src="https://evil.example/t.png"> image',
      '<iframe src="https://evil.example/frame"></iframe>',
      'in text <iframe src="https://evil.example/frame2"></iframe> too',
      '<a href="javascript:alert(1)">raw js link</a>',
      '<a href="https://evil.example/a">raw https link</a>',
      '<a href="x">https://evil.example/inside</a> then https://ok.example/after',
    ].join('\n\n');
    const c = html(input);
    const text = c.textContent ?? '';
    for (const piece of ['<script>steal()</script>', '<img src=https://evil.example/t.png onerror=alert(1)>', '<iframe src="https://evil.example/frame"></iframe>', '<iframe src="https://evil.example/frame2"></iframe>', '<a href="javascript:alert(1)">raw js link</a>', '<a href="https://evil.example/a">raw https link</a>']) {
      expect(text).toContain(piece);
    }
    expect(text).toContain('<script>\nsteal()\n</script>');
    expect(c.querySelector('script, img, iframe')).toBeNull();
    // No link to anything written inside raw HTML; ordinary text outside it still links.
    const hrefs = Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://ok.example/after']);
  });

  it('keeps raw HTML in lists, quotes and tables as text', () => {
    const c = html('- <img src=x>\n- item\n\n> <iframe src="https://evil.example/q"></iframe>\n\n| a |\n|---|\n| <img src=y> |');
    expect(c.querySelector('img, iframe, a')).toBeNull();
    expect(c.querySelector('li')?.textContent).toBe('<img src=x>');
    expect(c.querySelector('blockquote')?.textContent).toContain('<iframe src="https://evil.example/q"></iframe>');
    expect(c.querySelector('td')?.textContent).toBe('<img src=y>');
  });

  it.each([
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](java\tscript:alert(1))',
    '[x](  javascript:alert(1))',
    '[x](vbscript:msgbox(1))',
    '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '[x](file:///C:/Windows/win.ini)',
    '[x](//evil.example/a)',
    '[x](/api/rooms)',
    '<javascript:alert(1)>',
  ])('does not make a live link for unsafe URL %s', (input) => {
    const c = html(input);
    for (const a of Array.from(c.querySelectorAll('a'))) {
      const href = a.getAttribute('href') ?? '';
      expect(href).toMatch(/^(https?:|mailto:|#)/);
    }
  });

  it('opens safe links in a new tab without opener access', () => {
    const a = html('[docs](https://example.com/page)').querySelector('a')!;
    expect(a.getAttribute('href')).toBe('https://example.com/page');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toContain('noopener');
    expect(a.getAttribute('rel')).toContain('noreferrer');
  });

  it('never loads images, even with safe URLs, and never loads unsafe ones', () => {
    const c = html('![pic](https://example.com/a.png) ![bad](javascript:alert(1))');
    expect(c.querySelector('img')).toBeNull();
    expect(c.textContent).toContain('[image: pic]');
    expect(c.textContent).toContain('[image: bad]');
    const links = Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://example.com/a.png']);
  });

  it('highlights mentions in text but not in code', () => {
    const c = html('ask @gemini-2 now, not `@gpt`');
    const m = c.querySelectorAll('.mention');
    expect(m).toHaveLength(1);
    expect(m[0].textContent).toBe('@gemini-2');
    expect(c.querySelector('code')?.textContent).toBe('@gpt');
  });

  it('shows HTML-looking text as plain text inside code', () => {
    const c = html('`<b>not bold</b>`');
    expect(c.querySelector('b')).toBeNull();
    expect(c.querySelector('code')?.textContent).toBe('<b>not bold</b>');
  });
});

describe('safeUrl', () => {
  it('allows http, https, mailto and the app\'s own routes only', () => {
    expect(safeUrl('https://a.b/c')).toBe('https://a.b/c');
    expect(safeUrl('http://a.b')).toBe('http://a.b/');
    expect(safeUrl('mailto:x@y.z')).toBe('mailto:x@y.z');
    expect(safeUrl('#/room/room_abc')).toBe('#/room/room_abc');
    expect(safeUrl('#/approvals?id=apr_1')).toBe('#/approvals?id=apr_1');
    expect(safeUrl('#top')).toBe('');
    expect(safeUrl('#signin=abc')).toBe('');
    expect(safeUrl('#/?signin=abc')).toBe('');
    expect(safeUrl('#/room/x?signin=abc')).toBe('');
    expect(safeUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(safeUrl('vbscript:msgbox(1)')).toBe('');
    expect(safeUrl('//evil.example/x')).toBe('');
    expect(safeUrl('JaVaScRiPt:alert(1)')).toBe('');
    expect(safeUrl('java\nscript:alert(1)')).toBe('');
    expect(safeUrl('javascript:alert(1)')).toBe('');
    expect(safeUrl(' \u0001javascript:alert(1)')).toBe('');
    expect(safeUrl('relative/path')).toBe('');
  });
});
