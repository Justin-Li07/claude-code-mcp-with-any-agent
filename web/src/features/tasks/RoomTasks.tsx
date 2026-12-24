import type { RoomController } from '../../state/roomController';
import { useStore } from '../../state/hooks';
import { TaskList } from './TaskList';

/** TaskList wired to one room's controller, so it follows task.updated live. */
export function RoomTasks({ controller }: { controller: RoomController }) {
  const s = useStore(controller.store);
  return (
    <TaskList
      tasks={s.tasks}
      agents={s.agents}
      assignableIds={s.room?.agentIds}
      onCreate={(title, assigneeId) => controller.createTask(title, assigneeId)}
      onUpdate={(id, patch) => controller.updateTask(id, patch)}
    />
  );
}
