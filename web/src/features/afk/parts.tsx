import { useEffect, useState } from 'react';
import type { AfkReportEntry, Agent } from '../../api/types';
import { Safe } from '../../lib/safeText';

/** The current time, refreshed every `everyMs` (elapsed times are shown in minutes). */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** An agent's name from the app's own records, falling back to its id. */
export function agentName(agents: Record<string, Agent>, id: string): string {
  return agents[id]?.name ?? id;
}

/**
 * Text an agent supplied, shown as theirs: a labelled quote under the agent's name, never joined
 * to the hub's words. `bdi` keeps direction overrides inside the quote from reordering the page.
 */
export function AgentQuote({ quote, singleLine }: { quote: NonNullable<AfkReportEntry['quote']>; singleLine?: boolean }) {
  const name = quote.agentName.trim();
  const who = name ? (
    <>
      {/* A commit author (no agent id) is text, not a name: every hidden character is shown. */}
      <Safe className="afk-quote-name" text={name} name={!!quote.agentId} />
      {quote.agentId && <code className="afk-quote-id">@{quote.agentId}</code>}
    </>
  ) : quote.agentId ? (
    <code className="afk-quote-id">@{quote.agentId}</code>
  ) : null;
  if (!quote.text) {
    // The entry only names the agent.
    return (
      <span className="afk-agent-chip">
        <span className="afk-quote-kind">Agent</span> {who ?? <span className="muted">unnamed</span>}
      </span>
    );
  }
  return (
    <figure className="afk-quote">
      <figcaption className="afk-quote-cap">
        <span className="afk-quote-kind">{quote.agentId ? 'Written by agent' : 'Supplied by an agent'}</span>
        {who && <> {who}</>}
      </figcaption>
      <blockquote className="afk-quote-text">
        <Safe text={quote.text} multiline={!singleLine} />
      </blockquote>
    </figure>
  );
}
