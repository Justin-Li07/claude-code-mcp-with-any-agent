import { useId, useState, type FormEvent } from 'react';
import type { Agent, Task } from '../../api/types';
import { toFieldError } from '../agents/errors';
import '../agents/forms.css';
import './tasks.css';
import { isolateName } from '../../lib/safeText';

export interface TaskListProps {
  tasks: Task[];
  /** Agents to show names for, as a list or keyed by id (RoomState.agents works as is). */
  agents: Agent[] | Record<string, Agent>;
  /** Agent ids that can be assigned, usually room.agentIds. Defaults to every agent given. */
  assignableIds?: string[];
  onCreate: (title: string, assigneeId?: string) => Promise<unknown>;
  onUpdate: (id: string, patch: { title?: string; assigneeId?: string | null; status?: Task['status'] }) => Promise<unknown>;
}

const STATUSES: { value: Task['status']; label: string }[] = [
  { value: 'todo', label: 'To do' },
  { value: 'doing', label: 'Doing' },
  { value: 'done', label: 'Done' },
];

/** The room's task list. Re-renders from props, so it follows task.updated events live. */
export function TaskList(props: TaskListProps) {
  const uid = useId();
  const agentList = Array.isArray(props.agents) ? props.agents : Object.values(props.agents);
  const byId = new Map(agentList.map((a) => [a.id, a]));
  const assignable = (props.assignableIds ?? agentList.map((a) => a.id)).filter((id) => byId.has(id));
  const [title, setTitle] = useState('');
  const [assignee, setAssignee] = useState('');
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [rowBusy, setRowBusy] = useState<Record<string, boolean>>({});

  async function add(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const t = title.trim();
    if (!t) {
      setAddError('Enter what needs doing.');
      return;
    }
    setBusy(true);
    setAddError(null);
    try {
      await props.onCreate(t, assignee || undefined);
      setTitle('');
    } catch (err) {
      setAddError(toFieldError(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function update(task: Task, patch: Parameters<TaskListProps['onUpdate']>[1]) {
    setRowBusy((b) => ({ ...b, [task.id]: true }));
    setRowErrors(({ [task.id]: _drop, ...rest }) => rest);
    try {
      await props.onUpdate(task.id, patch);
    } catch (err) {
      setRowErrors((r) => ({ ...r, [task.id]: toFieldError(err).message }));
    } finally {
      setRowBusy(({ [task.id]: _drop, ...rest }) => rest);
    }
  }

  function nameOf(id: string | null) {
    if (!id) return 'Unassigned';
    const name = byId.get(id)?.name;
    return name !== undefined ? isolateName(name) : `@${id} (removed)`;
  }

  const titleId = `${uid}-title`;
  const newTitleId = `${uid}-new`;
  const addErrId = `${uid}-adderr`;
  const counts = STATUSES.map((s) => ({ ...s, n: props.tasks.filter((t) => t.status === s.value).length }));

  return (
    <section className="tl-panel" aria-labelledby={titleId}>
      <h2 className="tl-title" id={titleId}>
        Tasks
        <span className="tl-count">
          {props.tasks.length === 0 ? ' (none)' : ` (${counts.map((c) => `${c.n} ${c.label.toLowerCase()}`).join(', ')})`}
        </span>
      </h2>

      {props.tasks.length === 0 ? <p className="tl-empty">No tasks yet. Agents can add them too.</p> : null}

      {STATUSES.map((s) => {
        const list = props.tasks.filter((t) => t.status === s.value);
        if (!list.length) return null;
        const groupId = `${uid}-${s.value}`;
        return (
          <div key={s.value} className="tl-group">
            <h3 className="tl-group-title" id={groupId}>
              {s.label}
            </h3>
            <ul className="tl-list" aria-labelledby={groupId}>
              {list.map((t) => {
                const options = t.assigneeId && !assignable.includes(t.assigneeId) ? [...assignable, t.assigneeId] : assignable;
                return (
                  <li key={t.id} className={`tl-item tl-item-${t.status}`} aria-busy={rowBusy[t.id] || undefined}>
                    <span className="tl-item-title" id={`${uid}-t-${t.id}`}>
                      {t.title}
                    </span>
                    <div className="tl-item-controls">
                      <label className="tl-control">
                        <span className="tf-sr-only">Status of “{t.title}”</span>
                        <select
                          className="tf-select tl-select"
                          value={t.status}
                          disabled={rowBusy[t.id]}
                          onChange={(e) => void update(t, { status: e.target.value as Task['status'] })}
                        >
                          {STATUSES.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="tl-control">
                        <span className="tf-sr-only">Assignee of “{t.title}”</span>
                        <select
                          className="tf-select tl-select"
                          value={t.assigneeId ?? ''}
                          disabled={rowBusy[t.id]}
                          onChange={(e) => void update(t, { assigneeId: e.target.value || null })}
                        >
                          <option value="">Unassigned</option>
                          {options.map((id) => (
                            <option key={id} value={id}>
                              {nameOf(id)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {rowErrors[t.id] ? (
                      <p className="tf-error tl-row-error" role="alert">
                        {rowErrors[t.id]}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}

      <form className="tl-add" onSubmit={add} noValidate aria-label="Add a task">
        <label className="tf-label" htmlFor={newTitleId}>
          New task
        </label>
        <div className="tl-add-row">
          <input
            id={newTitleId}
            className="tf-input"
            value={title}
            autoComplete="off"
            aria-describedby={addError ? addErrId : undefined}
            aria-invalid={addError ? true : undefined}
            onChange={(e) => setTitle(e.target.value)}
          />
          <label className="tl-control">
            <span className="tf-sr-only">Assign new task to</span>
            <select className="tf-select tl-select" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
              <option value="">Unassigned</option>
              {assignable.map((id) => (
                <option key={id} value={id}>
                  {nameOf(id)}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="tf-btn tf-btn-primary" disabled={busy}>
            {busy ? 'Adding…' : 'Add'}
          </button>
        </div>
        {addError ? (
          <p className="tf-error" id={addErrId} role="alert">
            {addError}
          </p>
        ) : null}
      </form>
    </section>
  );
}
