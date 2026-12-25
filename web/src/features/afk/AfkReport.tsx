import { useId } from 'react';
import type { AfkSession, Agent, Approval } from '../../api/types';
import { Markdown } from '../../components/Markdown';
import { SystemText } from '../../components/SystemText';
import { routeHash } from '../../state/hooks';
import { reportHeading, statusLabel, statusMeaning } from '../../state/afk';
import { AfkFacts } from './AfkBanner';
import { AgentQuote, agentName } from './parts';
import { Safe } from '../../lib/safeText';

/** A covered push in the report. `approved` is said only once the hub has confirmed the push. */
const COVERED_VERB: Partial<Record<Approval['status'], string>> = {
  pushing: 'Pushing now:',
  approved: 'Pushed',
  failed: 'Push not confirmed for',
};

interface Props {
  session: AfkSession;
  agents: Record<string, Agent>;
  /** Pending approvals from the session's room and its teams. */
  waiting: Approval[];
  /** team-branches: the standing approval and the pushes it covered, once known. */
  standing: Approval | null;
  covered: Approval[];
  /** False while the approval history is loading. */
  approvalsLoaded: boolean;
}

/**
 * One session for the owner's return. Three kinds of text are kept apart: facts from the hub and
 * the owner's own settings (plain), the hub's report entries (plain, with the hub's ids linked),
 * and agent-written text (labelled quotes, and the lead's report as untrusted Markdown).
 */
export function AfkReport({ session: s, agents, waiting, standing, covered, approvalsLoaded }: Props) {
  const id = useId();
  const lead = agentName(agents, s.leadId);
  return (
    <div className="afk-report">
      <section className={`afk-report-status afk-ended-${s.status}`} aria-labelledby={`${id}-status`}>
        <h3 id={`${id}-status`}>{statusLabel(s.status)}</h3>
        <p>{statusMeaning(s.status)}</p>
        {s.endReason && (
          <p>
            <span className="afk-label">The hub says</span> {s.endReason}
          </p>
        )}
        <p className="afk-banner-goal">
          <span className="afk-label">Your goal</span> {s.goal}
        </p>
      </section>

      <AfkFacts session={s} agents={agents} />

      <section aria-labelledby={`${id}-waiting`}>
        <h3 id={`${id}-waiting`} className="afk-report-h">
          Waiting for you now
        </h3>
        {waiting.length === 0 ? (
          <p className="muted">No requests from this session&rsquo;s room or its teams are waiting.</p>
        ) : (
          <ul className="afk-waiting">
            {waiting.map((a) => (
              <li key={a.id}>
                <a href={routeHash({ name: 'approvals', focus: a.id })}>Open this request in Approvals</a>
                <AgentQuote singleLine quote={{ agentId: a.agentId, agentName: agentName(agents, a.agentId), text: a.title }} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {s.publish === 'team-branches' && (
        <section className="afk-standing-box" aria-labelledby={`${id}-standing`}>
          <h3 id={`${id}-standing`} className="afk-report-h">
            Pushes approved in advance
          </h3>
          <p>
            You let this session push its own team branches without asking. {s.status === 'running'
              ? 'This lasts until the session ends. It covers nothing else: merging to main, deploying and other publishing still wait for you.'
              : 'That ended with the session. It covered nothing else: merging to main, deploying and other publishing still waited for you.'}
          </p>
          {!approvalsLoaded ? (
            <p className="muted">Loading the pushes…</p>
          ) : !standing ? (
            <p className="muted">The standing approval for this session is not in the approvals list.</p>
          ) : covered.length === 0 ? (
            <p className="muted">No push used it.</p>
          ) : (
            <ul className="afk-covered">
              {covered.map((a) => (
                <li key={a.id} className={`afk-covered-${a.status}`}>
                  <a href={routeHash({ name: 'approvals', focus: a.id })}>
                    {a.status === 'failed' && /(^|\n\n)Not pushed: /.test(a.note ?? '') ? 'Not pushed, says the hub:' : (COVERED_VERB[a.status] ?? 'Push of')} commit{' '}
                    <code>
                      <Safe text={a.push!.commit.slice(0, 12)} />
                    </code>
                  </a>{' '}
                  to{' '}
                  <code>
                    <Safe text={a.push!.branch} />
                  </code>
                  , {a.push!.files.length} {a.push!.files.length === 1 ? 'file' : 'files'}
                  {a.status === 'failed' && !/(^|\n\n)Not pushed: /.test(a.note ?? '') && <span>: the hub could not confirm it reached the remote. The request has the reason.</span>}
                  {a.status === 'failed' && /(^|\n\n)Not pushed: /.test(a.note ?? '') && <span>. The request has the hub&rsquo;s reason.</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="afk-lead-report" aria-labelledby={`${id}-lead`}>
        <h3 id={`${id}-lead`} className="afk-report-h">
          The lead&rsquo;s own report
        </h3>
        {s.leadReport ? (
          <>
            <p className="afk-untrusted-label">
              Written by agent <bdi>{lead}</bdi> <code>@{s.leadId}</code>. It is the agent&rsquo;s account, not checked by the hub; compare it with the
              hub&rsquo;s report below.
            </p>
            <div className="afk-untrusted">
              <Markdown text={s.leadReport} />
            </div>
          </>
        ) : (
          <p className="muted">{s.status === 'running' ? 'The lead writes this when it finishes the goal.' : 'The lead did not finish, so there is no report from it.'}</p>
        )}
      </section>

      <section className="afk-hub-report" aria-labelledby={`${id}-hub`}>
        <h3 id={`${id}-hub`} className="afk-report-h">
          The hub&rsquo;s report
        </h3>
        {!s.hubReport ? (
          <p className="muted">The hub writes its report when the session ends.</p>
        ) : (
          <>
            <p className="muted afk-hub-note">
              Written by the hub from what it saw. Anything an agent wrote is quoted under that agent&rsquo;s name.
            </p>
            {s.hubReport.sections.map((sec, i) => (
              <section key={`${sec.kind}-${i}`} className="afk-hub-section" aria-labelledby={`${id}-sec-${i}`}>
                <h4 id={`${id}-sec-${i}`}>{reportHeading(sec.kind)}</h4>
                {sec.entries.length === 0 ? (
                  <p className="muted">Nothing.</p>
                ) : (
                  <ul className="afk-entries">
                    {sec.entries.map((e, j) => (
                      <li key={j} className="afk-entry">
                        <SystemText text={e.text} />
                        {e.quote && <AgentQuote quote={e.quote} />}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </>
        )}
      </section>
    </div>
  );
}
