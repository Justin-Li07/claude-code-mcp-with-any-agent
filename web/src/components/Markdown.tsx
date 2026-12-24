import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeUrl } from '../lib/safeUrl';

// Minimal mdast shapes so we do not need extra type packages.
interface MdNode {
  type: string;
  value?: string;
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

const remarkPlugins = [remarkGfm, remarkMentions];

/**
 * Renders untrusted Markdown. Raw HTML is dropped (skipHtml), links and images go
 * through an allow-list of schemes, and nothing is injected with innerHTML.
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
