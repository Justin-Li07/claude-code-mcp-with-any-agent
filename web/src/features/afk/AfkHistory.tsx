import { useEffect, useState } from 'react';
import type { AfkSession } from '../../api/types';
import { Modal } from '../../components/Modal';
import { elapsedOf, formatElapsed, formatWhen, sessionRoomIds, standingApproval, coveredPushes, statusLabel } from '../../state/afk';
import { useAppState, useServices, useStore } from '../../state/hooks';
import type { RoomController } from '../../state/roomController';
import { AfkReport } from './AfkReport';
import { useNow } from './parts';

/** The room's sessions, newest first, each opening its report. */
export function AfkHistory({ sessions, loaded, onOpen }: { sessions: AfkSession[]; loaded: boolean; onOpen: (id: string) => void }) {
  const now = useNow();
  return (
    <section className="afk-history" aria-labelledby="afk-history-h">
      <h3 id="afk-history-h" className="panel-section-title">
        Away mode sessions ({sessions.length})
      </h3>
      {!loaded && <p className="muted">Loading sessions…</p>}
      {loaded && sessions.length === 0 && <p className="muted panel-hint">None yet. Type /afk and a goal, or press AFK, to let the agents work while you are away.</p>}
      {sessions.length > 0 && (
        <ul className="afk-history-list">
          {sessions.map((s) => (
            <li key={s.id}>
              <button type="button" className="afk-history-item" onClick={() => onOpen(s.id)}>
                <span className={`afk-status afk-status-${s.status}`}>{statusLabel(s.status)}</span>
                <span className="afk-history-goal">{s.goal}</span>
                <span className="muted afk-history-meta">
                  {formatWhen(s.startedAt)} · {formatElapsed(elapsedOf(s, now))} · {s.turnsUsed} {s.turnsUsed === 1 ? 'turn' : 'turns'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A session's report in a dialog, with the app's approvals for the links and the standing approval. */
export function AfkReportModal({ controller, sessionId, onClose }: { controller: RoomController; sessionId: string; onClose: () => void }) {
  const s = useStore(controller.store);
  const app = useAppState();
  const { app: appCtl } = useServices();
  const session = s.afk.find((x) => x.id === sessionId) ?? null;
  const needsHistory = session?.publish === 'team-branches';
  const [loaded, setLoaded] = useState(!needsHistory || app.approvalHistoryLoaded);

  useEffect(() => {
    if (!needsHistory) return;
    let live = true;
    // Covered pushes are approved at once, so they are not in the pending list: load the history.
    appCtl
      .loadApprovalHistory()
      .catch(() => undefined)
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [needsHistory, appCtl]);

  if (!session) {
    return (
      <Modal title="Away mode session" onClose={onClose}>
        <p className="muted">This session is no longer listed for this room.</p>
      </Modal>
    );
  }
  const rooms = sessionRoomIds(session, app.rooms);
  const waiting = app.approvals.filter((a) => a.status === 'pending' && rooms.includes(a.roomId));
  const standing = standingApproval(session, app.approvals);
  return (
    <Modal title={session.status === 'running' ? 'Away mode: running' : 'Away mode report'} onClose={onClose} wide>
      <AfkReport
        session={session}
        agents={s.agents}
        waiting={waiting}
        standing={standing}
        covered={coveredPushes(standing, app.approvals)}
        approvalsLoaded={loaded}
      />
    </Modal>
  );
}
