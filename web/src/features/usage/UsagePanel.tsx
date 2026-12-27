import { useId } from 'react';
import type { Agent, Usage } from '../../api/types';
import '../agents/forms.css';
import './usage.css';
import { SafeName, isolateName } from '../../lib/safeText';

export interface UsagePanelProps {
  /** As a list or keyed by agent id (RoomState.usage works as is). */
  usage: Usage[] | Record<string, Usage>;
  /** For names; a list or keyed by id. Agents not found are shown by id. */
  agents: Agent[] | Record<string, Agent>;
}

const fmt = new Intl.NumberFormat();

/** null from the hub means the provider does not report it: show "unknown", never 0. */
export function formatTokens(n: number | null): string {
  return n === null ? 'unknown' : fmt.format(n);
}

/** Sum of known values; `partial` when some are unknown, null when all are. */
export function sumTokens(values: (number | null)[]): { total: number | null; partial: boolean } {
  const known = values.filter((v): v is number => v !== null);
  if (values.length === 0) return { total: 0, partial: false };
  if (known.length === 0) return { total: null, partial: false };
  return { total: known.reduce((a, b) => a + b, 0), partial: known.length < values.length };
}

function totalText(t: { total: number | null; partial: boolean }) {
  if (t.total === null) return 'unknown';
  return t.partial ? `at least ${fmt.format(t.total)}` : fmt.format(t.total);
}

/** Per-agent turns and tokens for the room's lifetime. Re-renders from props, so it follows usage.updated live. */
export function UsagePanel(props: UsagePanelProps) {
  const uid = useId();
  const rows = Array.isArray(props.usage) ? props.usage : Object.values(props.usage);
  const agents = Array.isArray(props.agents) ? props.agents : Object.values(props.agents);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const anyUnknown = rows.some((r) => r.inputTokens === null || r.outputTokens === null);
  const titleId = `${uid}-title`;
  const noteId = `${uid}-note`;
  const unknownCell = (n: number | null) =>
    n === null ? (
      <span className="up-unknown" title="This provider does not report token counts">
        unknown
      </span>
    ) : (
      fmt.format(n)
    );

  return (
    <section className="up-panel" aria-labelledby={titleId}>
      <h2 className="up-title" id={titleId}>
        Usage
      </h2>
      {rows.length === 0 ? (
        <p className="up-empty">No agent turns in this room yet.</p>
      ) : (
        <div className="up-scroll" tabIndex={0} role="region" aria-labelledby={titleId}>
          <table className="up-table" aria-describedby={anyUnknown ? noteId : undefined}>
            <caption className="tf-sr-only">Turns and tokens per agent since the room was created</caption>
            <thead>
              <tr>
                <th scope="col">Agent</th>
                <th scope="col" className="up-num">Turns</th>
                <th scope="col" className="up-num">Input tokens</th>
                <th scope="col" className="up-num">Output tokens</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.agentId}>
                  <th scope="row" className="up-agent" title={isolateName(byId.get(u.agentId)?.name ?? `@${u.agentId}`)}>
                    <SafeName text={byId.get(u.agentId)?.name ?? `@${u.agentId}`} />
                  </th>
                  <td className="up-num">{fmt.format(u.turns)}</td>
                  <td className="up-num">{unknownCell(u.inputTokens)}</td>
                  <td className="up-num">{unknownCell(u.outputTokens)}</td>
                </tr>
              ))}
            </tbody>
            {rows.length > 1 ? (
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td className="up-num">{fmt.format(rows.reduce((a, r) => a + r.turns, 0))}</td>
                  <td className="up-num">{totalText(sumTokens(rows.map((r) => r.inputTokens)))}</td>
                  <td className="up-num">{totalText(sumTokens(rows.map((r) => r.outputTokens)))}</td>
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      )}
      {anyUnknown ? (
        <p className="up-note" id={noteId}>
          “unknown” means that provider does not report token counts; it is not zero.
        </p>
      ) : null}
    </section>
  );
}
