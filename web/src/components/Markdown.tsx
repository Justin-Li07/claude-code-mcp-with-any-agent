import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeUrl } from '../lib/safeUrl';

// Minimal mdast shapes so we do not need extra type packages.
interface MdNode {
  type: string;
  value?: string;
  alt?: string | null;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

/** Wrap "@id" in text nodes (never in code) so mentions stand out. */
function remarkMentions() {
  const re = /(^|[\s(])@([a-zA-Z0-9-]+)/g;
  const walk = (node: MdNode) => {
    if (!node.children) return;
    const out: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && child.value && child.value.includes('@')) {
        const v = child.value;
        let last = 0;
        let m: RegExpExecArray | null;
        re.lastIndex = 0;
        while ((m = re.exec(v))) {
          const at = m.index + m[1].length;
          if (at > last) out.push({ type: 'text', value: v.slice(last, at) });
          out.push({
            type: 'mention',
            children: [{ type: 'text', value: '@' + m[2] }],
            data: { hName: 'span', hProperties: { className: ['mention'] } },
          });
          last = at + 1 + m[2].length;
        }
        if (last < v.length) out.push({ type: 'text', value: v.slice(last) });
      } else {
        walk(child);
        out.push(child);
      }
    }
    node.children = out;
  };
  return (tree: MdNode) => walk(tree);
}

/**
 * Show raw HTML from untrusted text as the literal text it is. Block HTML becomes a paragraph of
 * plain text, inline HTML becomes plain text. No link is made inside it: not from an address in a
 * tag (even one the parser did not take as HTML, such as `<img src=https://...` or an unfinished
 * tag), and not between an opening and closing tag. Nothing is parsed as markup, so nothing can
 * run or load.
 */
function remarkRawHtmlAsText() {
  // Per paragraph (or heading, or table cell): whether we are inside "<tag ..." not yet ended by
  // ">", and how many inline tags are open. Shared with the bold, italic and link nodes inside it.
  interface InlineState {
    inTag: boolean;
    open: number;
  }
  const scan = (st: InlineState, text: string) => {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '<' && /[A-Za-z/!?]/.test(text[i + 1] ?? '')) st.inTag = true;
      else if (text[i] === '>') st.inTag = false;
    }
  };
  const walk = (node: MdNode, inherited: InlineState | null) => {
    if (!node.children) return;
    const phrasing = isPhrasingParent(node.type);
    const st = phrasing ? (inherited ?? { inTag: false, open: 0 }) : null;
    const out: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === 'html') {
        const raw = child.value ?? '';
        const text: MdNode = { type: 'text', value: raw };
        if (st) {
          if (/^<\//.test(raw)) st.open = Math.max(0, st.open - 1);
          else if (/^<[a-zA-Z]/.test(raw) && !/\/>\s*$/.test(raw) && !/<\/[a-zA-Z][^>]*>\s*$/.test(raw)) st.open += 1;
          scan(st, raw);
          out.push(text);
        } else {
          // A block of HTML sits directly in the document, a list item or a quote: give it its own paragraph.
          out.push({ type: 'paragraph', children: [text], data: { hProperties: { className: ['md-raw-html'] } } });
        }
      } else if (st && (st.inTag || st.open > 0) && LINKISH.has(child.type)) {
        const value = child.type.startsWith('image') ? `[image: ${child.alt || 'untitled'}]` : plainText(child);
        scan(st, value);
        out.push({ type: 'text', value });
      } else {
        if (st && child.type === 'text') scan(st, child.value ?? '');
        walk(child, st);
        out.push(child);
      }
    }
    node.children = out;
  };
  return (tree: MdNode) => walk(tree, null);
}

const LINKISH = new Set(['link', 'linkReference', 'image', 'imageReference']);

function plainText(node: MdNode): string {
  return node.value ?? (node.children ?? []).map(plainText).join('');
}

const PHRASING_PARENTS = new Set(['paragraph', 'heading', 'tableCell', 'emphasis', 'strong', 'delete', 'link', 'linkReference', 'mention']);
function isPhrasingParent(type: string) {
  return PHRASING_PARENTS.has(type);
}

const components: Components = {
  a({ href, children }) {
    const url = href ? safeUrl(href) : '';
    if (!url) return <span className="md-unsafe-link">{children}</span>;
    if (url.startsWith('#')) return <a href={url}>{children}</a>;
    return (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  },
  // Never load remote images from untrusted text; show them as links instead.
  img({ src, alt }) {
    const url = typeof src === 'string' ? safeUrl(src) : '';
    const label = `image: ${alt || 'untitled'}`;
    if (!url || url.startsWith('#')) return <span className="md-image">[{label}]</span>;
    return (
      <a className="md-image" href={url} target="_blank" rel="noopener noreferrer nofollow">
        [{label}]
      </a>
    );
  },
};

const remarkPlugins = [remarkGfm, remarkMentions, remarkRawHtmlAsText];

/**
 * Renders untrusted Markdown. Raw HTML is shown as literal text (and skipHtml stays on as a second
 * guard), links and images go through an allow-list of schemes, and nothing is injected with innerHTML.
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} urlTransform={safeUrl} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
