import type { RoomController } from '../../state/roomController';
import { useStore } from '../../state/hooks';
import { UsagePanel } from './UsagePanel';

/** UsagePanel wired to one room's controller, so it follows usage.updated live. */
export function RoomUsage({ controller }: { controller: RoomController }) {
  const s = useStore(controller.store);
  return <UsagePanel usage={s.usage} agents={s.agents} />;
}
