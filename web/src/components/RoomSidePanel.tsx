import type { Agent, Task, Usage } from '../api/types';
import { formatCount } from '../lib/time';

/**
 * Default task and usage views. The interactive versions live in src/features/tasks and
 * src/features/usage; RoomView passes the same data either way.
 */
export function TaskListBasic({ tasks, agents }: { tasks: Task[]; agents: Record<string, Agent> }) {
  if (tasks.length === 0) return <p className="muted">No tasks yet.</p>;
  return (
    <ul className="task-list">
      {tasks.map((t) => (
        <li key={t.id} data-status={t.status}>
          <span className={`task-status task-${t.status}`}>{t.status}</span>
          <span className="task-title">{t.title}</span>
          {t.assigneeId && <code className="task-assignee">@{agents[t.assigneeId]?.id ?? t.assigneeId}</code>}
        </li>
      ))}
    </ul>
  );
}

export function UsageBasic({ usage, agents, agentIds }: { usage: Record<string, Usage>; agents: Record<string, Agent>; agentIds: string[] }) {
  const ids = Array.from(new Set([...agentIds, ...Object.keys(usage)]));
  if (ids.length === 0) return <p className="muted">No usage yet.</p>;
  return (
    <table className="usage-table">
      <thead>
        <tr>
          <th scope="col">Agent</th>
          <th scope="col">Turns</th>
          <th scope="col">In</th>
          <th scope="col">Out</th>
        </tr>
      </thead>
      <tbody>
        {ids.map((id) => {
          const u = usage[id];
          return (
            <tr key={id}>
              <th scope="row">{agents[id]?.name ?? id}</th>
              <td>{u ? u.turns : 0}</td>
              <td>{formatCount(u ? u.inputTokens : null)}</td>
              <td>{formatCount(u ? u.outputTokens : null)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
