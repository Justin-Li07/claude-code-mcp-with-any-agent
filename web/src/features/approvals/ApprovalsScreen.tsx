import { useEffect, useMemo, useState } from 'react';
import type { Approval } from '../../api/types';
import { pendingApprovals } from '../../state/appController';
import { useAppState, useServices } from '../../state/hooks';
import { ApprovalCard } from './ApprovalCard';

/** All approvals: pending first, then the history. Facts from the hub are kept apart from agent text. */
export function ApprovalsScreen({ focus }: { focus?: string } = {}) {
  const app = useAppState();
  const { app: ctl } = useServices();
  const [historyError, setHistoryError] = useState<string | null>(null);
  const pending = pendingApprovals(app);
  // A push being made (pushing) is not waiting for you: it is in the history, labelled Pushing now.
  const decided = useMemo(() => app.approvals.filter((a) => a.status !== 'pending'), [app.approvals]);
  const agents = useMemo(() => new Map(app.agents.map((a) => [a.id, a])), [app.agents]);
  const rooms = useMemo(() => new Map(app.rooms.map((r) => [r.id, r])), [app.rooms]);

  useEffect(() => {
    if (app.auth === 'signedIn' && !app.approvalHistoryLoaded)
      ctl.loadApprovalHistory().catch((err: unknown) => setHistoryError(err instanceof Error ? err.message : 'Could not load the history.'));
  }, [app.auth, app.approvalHistoryLoaded, ctl]);

  // A link from a system message opens one request: scroll to it once it is on screen.
  const focusLoaded = !!focus && app.approvals.some((a) => a.id === focus);
  useEffect(() => {
    if (!focus || !focusLoaded) return;
    document.getElementById(`approval-${focus}`)?.scrollIntoView?.({ block: "start" });
  }, [focus, focusLoaded]);

  const card = (a: Approval) => (
    <ApprovalCard
      key={a.id}
      focused={a.id === focus}
      approval={a}
      agent={agents.get(a.agentId)}
      room={rooms.get(a.roomId)}
      onDecide={(decision, note) => ctl.decideApproval(a.id, note ? { decision, note } : { decision })}
      loadDiff={() => ctl.approvalDiff(a.id)}
      onDecideFailed={() => void ctl.refreshApprovals().catch(() => undefined)}
    />
  );

  return (
    <main className="page page-approvals" aria-labelledby="approvals-title">
      <h1 id="approvals-title">Approvals</h1>
      <p className="muted approvals-intro">
        Agents ask here before they publish anything. Only you can decide, from this signed-in browser; a chat message never
        counts as approval. Pushes are enforced by the hub: it pushes exactly the commit shown. Anything else is{' '}
        <strong>Not enforced</strong>: the app cannot check what the agent then does.
      </p>
      <p className="muted approvals-intro">
        The hub enforces this only for its own tools. Grok Bots work in Grok&rsquo;s cloud, so also set approval rules in
        Grok and protect your main branch on GitHub.
      </p>

      <section aria-labelledby="approvals-pending-h">
        <h2 id="approvals-pending-h">
          Waiting for you <span className={`count-pill ${pending.length ? 'count-pill-alert' : ''}`}>{pending.length}</span>
        </h2>
        {pending.length === 0 ? <p className="muted">Nothing is waiting for a decision.</p> : <div className="approval-list">{pending.map(card)}</div>}
      </section>

      <section aria-labelledby="approvals-history-h" className="approvals-history">
        <h2 id="approvals-history-h">History</h2>
        {historyError && (
          <p className="error-text" role="alert">
            {historyError}
          </p>
        )}
        {!app.approvalHistoryLoaded && !historyError && <p className="muted">Loading…</p>}
        {app.approvalHistoryLoaded && decided.length === 0 && <p className="muted">No decided requests yet.</p>}
        {decided.length > 0 && <div className="approval-list">{decided.map(card)}</div>}
      </section>
    </main>
  );
}
