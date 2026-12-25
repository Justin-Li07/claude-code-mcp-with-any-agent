import { useState, useSyncExternalStore } from 'react';
import type { AgentCreate, AgentPatch } from '../../api/client';
import type { Agent } from '../../api/types';
import { AgentForm, providerLabel } from './AgentForm';
import { toFieldError } from './errors';
import { ConfirmDelete, focusSoon } from './formParts';
import { GrokBotCardConnect, GrokBotConnect, plainAgentReason, type GrokConnectionController } from '../grokbot';
import './agents.css';

export interface AgentsScreenProps {
  agents: Agent[];
  /** Room names by id, to say where a busy agent is working. Optional. */
  roomNames?: Record<string, string>;
  onCreate: (body: AgentCreate) => Promise<unknown>;
  onUpdate: (id: string, patch: AgentPatch) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  /** The Grok Bot connection. Without it, the screen shows no Connect Grok Bot button. */
  grokConnect?: GrokConnectionController;
}

const noSubscribe = () => () => {};
const noState = () => null;

/** Whether the owner can and should turn the Grok Bot connection on (it is off or failed, and set from the app). */
function useConnectionOff(c: GrokConnectionController | undefined): boolean {
  const conn = useSyncExternalStore(c ? c.store.subscribe : noSubscribe, c ? () => c.store.get().conn : noState, c ? () => c.store.get().conn : noState);
  return !!conn && conn.setBy === 'app' && (conn.state === 'off' || conn.state === 'failed');
}

const STATUS_TEXT: Record<Agent['status'], string> = { ready: 'Ready', busy: 'Busy', unavailable: 'Unavailable' };

/** The agents screen: list, add, edit and delete agents. Data and actions come in as props. */
export function AgentsScreen(props: AgentsScreenProps) {
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const connectionOff = useConnectionOff(props.grokConnect);

  async function confirmDelete(agent: Agent) {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await props.onDelete(agent.id);
      setDeletingId(null);
      setNotice(agent.provider === 'grokbot' ? `${agent.name} was disconnected.` : `${agent.name} was deleted.`);
    } catch (err) {
      setDeleteError(toFieldError(err).message);
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <section className="ag-screen" aria-labelledby="ag-title">
      <header className="ag-header">
        <h2 id="ag-title" className="ag-title">
          Agents
        </h2>
        {!adding ? (
          <button
            type="button"
            className="tf-btn tf-btn-primary"
            onClick={() => {
              setAdding(true);
              setNotice('');
            }}
          >
            Add agent
          </button>
        ) : null}
      </header>
      <div role="status" className="tf-sr-only">
        {notice}
      </div>

      {props.grokConnect ? <GrokBotConnect controller={props.grokConnect} /> : null}

      {adding ? (
        <div className="ag-panel">
          <h3 className="ag-subtitle">Add an agent</h3>
          <AgentForm
            mode="create"
            onSubmit={props.onCreate}
            onCancel={() => setAdding(false)}
            onSaved={() => {
              setAdding(false);
              setNotice('Agent added.');
            }}
          />
        </div>
      ) : null}

      {props.agents.length === 0 ? <p className="ag-empty">No agents yet. Add one to start a room.</p> : null}

      <ul className="ag-list">
        {props.agents.map((a) => {
          const builtin = a.provider === 'mock';
          const busyRooms = a.busyRoomIds.map((id) => props.roomNames?.[id] ?? id);
          return (
            <li key={a.id} className="ag-card" aria-labelledby={`ag-name-${a.id}`}>
              <div className="ag-card-head">
                <span className={`ag-tile ag-tile-${a.provider}`} aria-hidden="true" />
                <div className="ag-card-titles">
                  <h3 className="ag-name" id={`ag-name-${a.id}`}>
                    {a.name}
                  </h3>
                  <code className="ag-id" title="Type this after @ to mention the agent. It never changes.">
                    @{a.id}
                  </code>
                </div>
                <span className={`ag-status ag-status-${a.status}`}>
                  <span className="ag-dot" aria-hidden="true" />
                  {STATUS_TEXT[a.status]}
                </span>
              </div>

              {a.status === 'unavailable' ? (
                <p className="tf-warn ag-reason">
                  {plainAgentReason(a.statusReason, { grokbot: a.provider === 'grokbot', connectionOff: connectionOff && a.hasWebhookKey })}
                </p>
              ) : null}
              {a.provider === 'grokbot' && props.grokConnect && connectionOff ? (
                <GrokBotCardConnect controller={props.grokConnect} botName={a.name} />
              ) : null}
              {a.status === 'busy' && busyRooms.length ? (
                <p className="ag-meta">Working in: {busyRooms.join(', ')}</p>
              ) : null}

              <dl className="ag-details">
                <div>
                  <dt>Provider</dt>
                  <dd>{providerLabel(a.provider)}</dd>
                </div>
                <div>
                  <dt>Model</dt>
                  <dd>{a.model ?? 'Default'}</dd>
                </div>
                {a.provider === 'grokbot' ? (
                  <>
                    <div>
                      <dt>Webhook host</dt>
                      <dd>{a.webhookHost ?? 'Not set'}</dd>
                    </div>
                    <div>
                      <dt>Webhook key</dt>
                      <dd>{a.hasWebhookKey ? 'Stored' : 'Not set'}</dd>
                    </div>
                  </>
                ) : null}
              </dl>
              {a.instructions ? <p className="ag-instructions">{a.instructions}</p> : null}

              {builtin ? (
                <p className="ag-meta">Built-in test agent. It cannot be edited or deleted.</p>
              ) : editingId === a.id ? (
                <div className="ag-panel">
                  <AgentForm
                    key={a.id}
                    mode="edit"
                    agent={a}
                    onSubmit={(patch) => props.onUpdate(a.id, patch)}
                    onCancel={() => {
                      setEditingId(null);
                      focusSoon(`ag-edit-${a.id}`);
                    }}
                    onSaved={() => {
                      setEditingId(null);
                      setNotice(`${a.name} saved.`);
                    }}
                  />
                </div>
              ) : deletingId === a.id ? (
                <ConfirmDelete
                  title={a.provider === 'grokbot' ? `Disconnect ${a.name}?` : `Delete ${a.name}?`}
                  confirmLabel={a.provider === 'grokbot' ? 'Disconnect' : 'Delete'}
                  busy={deleteBusy}
                  error={deleteError}
                  onCancel={() => {
                    setDeletingId(null);
                    setDeleteError(null);
                    focusSoon(`ag-del-${a.id}`);
                  }}
                  onConfirm={() => void confirmDelete(a)}
                >
                  {a.provider === 'grokbot' ? (
                    <p>
                      This only disconnects the bot from Tessera and deletes its stored key here. The bot still exists in Grok;
                      delete it there if you no longer need it.
                    </p>
                  ) : null}
                  <p>
                    {a.status === 'busy' ? 'Its running turn stops. ' : ''}
                    It is removed from its rooms and its tasks become unassigned. Its past messages stay. The id @{a.id} is
                    never reused.
                  </p>
                </ConfirmDelete>
              ) : (
                <div className="tf-actions ag-actions">
                  <button
                    type="button"
                    id={`ag-edit-${a.id}`}
                    className="tf-btn tf-btn-small"
                    aria-label={`Edit ${a.name}`}
                    onClick={() => {
                      setEditingId(a.id);
                      setDeletingId(null);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    id={`ag-del-${a.id}`}
                    className="tf-btn tf-btn-small tf-btn-danger"
                    aria-label={a.provider === 'grokbot' ? `Disconnect ${a.name}` : `Delete ${a.name}`}
                    onClick={() => {
                      setDeletingId(a.id);
                      setEditingId(null);
                      setDeleteError(null);
                    }}
                  >
                    {a.provider === 'grokbot' ? 'Disconnect' : 'Delete'}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
