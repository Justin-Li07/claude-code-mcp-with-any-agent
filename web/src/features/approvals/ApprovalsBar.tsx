import type { Approval, Agent, Room } from '../../api/types';
import { routeHash } from '../../state/hooks';
import { isolateName } from '../../lib/safeText';

/**
 * Shown at the top of every screen while anything waits for a decision, so it cannot be missed
 * from any project. Names come from the app's own lists; no agent-written text appears here.
 */
export function ApprovalsBar({ pending, agents, rooms, roomId }: { pending: Approval[]; agents: Agent[]; rooms: Room[]; roomId?: string }) {
  if (pending.length === 0) return null;
  const here = roomId ? pending.filter((a) => a.roomId === roomId).length : 0;
  const first = pending[pending.length - 1]; // oldest waiting
  const who = isolateName(agents.find((a) => a.id === first.agentId)?.name ?? first.agentId);
  const foundRoom = rooms.find((r) => r.id === first.roomId);
  const where = foundRoom ? isolateName(foundRoom.name) : 'a deleted room';
  const text =
    pending.length === 1
      ? `${who} is waiting for your approval in ${where}.`
      : `${pending.length} requests are waiting for your approval, the oldest from ${who} in ${where}.`;
  return (
    <div className="approvals-bar" role="status" aria-live="polite">
      <span className="approvals-bar-icon" aria-hidden="true">
        !
      </span>
      <span className="approvals-bar-text">
        <strong>Approval needed.</strong> {text}
        {here > 0 && pending.length > here && <span> {here} from this room.</span>}
      </span>
      <a className="btn btn-sm approvals-bar-btn" href={routeHash({ name: 'approvals' })}>
        Review {pending.length === 1 ? 'request' : `${pending.length} requests`}
      </a>
    </div>
  );
}
