import { useEffect, useState } from 'react';
import { formatElapsed } from '../lib/time';

/** Grok Bot replies arrive all at once after up to 10 minutes. Show steady progress, not a stuck spinner. */
export const GROKBOT_LIMIT_MS = 10 * 60 * 1000;

export function GrokBotWaiting({ since, now }: { since: string; now?: () => number }) {
  const clock = now ?? Date.now;
  const [t, setT] = useState(clock);
  useEffect(() => {
    const id = setInterval(() => setT(clock()), 1000);
    return () => clearInterval(id);
  }, [clock]);
  const start = new Date(since).getTime();
  const elapsed = Number.isNaN(start) ? 0 : t - start;
  const pct = Math.min(100, Math.max(0, (elapsed / GROKBOT_LIMIT_MS) * 100));
  return (
    <div className="grokbot-wait" role="status">
      <div className="grokbot-wait-row">
        <span className="pulse-tiles" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>
          Working in Grok&rsquo;s cloud. The reply arrives all at once, usually within 10 minutes.
        </span>
      </div>
      <div className="grokbot-wait-meta">
        <span>Waiting {formatElapsed(elapsed)}</span>
        <span className="grokbot-bar" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </span>
        <span>up to 10m</span>
      </div>
    </div>
  );
}
