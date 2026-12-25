/** Components for hub-passed text; the rules and plain-string helpers are in reveal.ts. */
import type { ReactNode } from 'react';
import { revealParts } from './reveal';

export { hasHidden, isolate, isolateName, reveal, revealParts, token, type SafeOptions, type SafePart } from './reveal';

/**
 * Hub-passed text in the page: isolated in a <bdi>, with hidden characters shown as marked tokens.
 * Put it inside the caller's own element (code, q, strong) where one is wanted.
 */
export function Safe({ text, multiline, name, className }: { text: string; multiline?: boolean; name?: boolean; className?: string }): ReactNode {
  const parts = revealParts(text, { multiline, name });
  return (
    <bdi className={className}>
      {parts.map((p, i) =>
        p.hidden ? (
          <span key={i} className="hidden-char" title="A hidden or control character, shown by the app">
            {p.text}
          </span>
        ) : (
          p.text
        ),
      )}
    </bdi>
  );
}

/** <Safe> for a name (agent, helper, team or room). */
export function SafeName({ text, className }: { text: string; className?: string }): ReactNode {
  return <Safe text={text} name className={className} />;
}
