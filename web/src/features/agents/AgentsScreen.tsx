import { useCallback, useState, useSyncExternalStore } from 'react';
import type { AgentCreate, AgentPatch, AgentQuickCreate } from '../../api/client';
import type { AfkSession, Agent, Approval, Room } from '../../api/types';
import { AddAgentPanel, deleteConsequences, type AgentOptionsController } from '../addAgent';
import { GROKBOT_CONNECT_ID } from '../grokbot/GrokBotConnect';
import { AgentForm, providerLabel } from './AgentForm';
import { toFieldError } from './errors';
import { ConfirmDelete, focusSoon } from './formParts';
import { GrokBotCardConnect, GrokBotConnect, GrokBotJoin, plainAgentReason, type GrokConnectionController, type GrokPairingController } from '../grokbot';
import './agents.css';
import { SafeName, isolateName } from '../../lib/safeText';

export interface AgentsScreenProps {
  agents: Agent[];
  /** Room names by id, to say where a busy agent is working. Optional. */
  roomNames?: Record<string, string>;
  onCreate: (body: AgentCreate) => Promise<unknown>;
  onUpdate: (id: string, patch: AgentPatch) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  /** The Grok Bot connection. Without it, the screen shows no Connect Grok Bot button. */
  grokConnect?: GrokConnectionController;
  /** Contract v1.20: the one-button Add agent screen. Without it, Add agent opens the full form. */
  options?: AgentOptionsController;
  onQuickAdd?: (body: AgentQuickCreate) => Promise<unknown>;
  /** For the delete confirmation: rooms and teams it is in, and its waiting approvals. */
  rooms?: Room[];
  approvals?: Approval[];
  /** Running away mode sessions, for the delete confirmation. */
  afk?: AfkSession[];
  /** Contract v1.22: adding a Grok Bot by one message. */
  pairing?: GrokPairingController;
  /** Adds an agent to a room (offered after a Grok Bot is allowed). */
  onAddToRoom?: (roomId: string, agentId: string) => Promise<unknown>;
}

/** Bring the New password button into view (or the connection part, if the button is not shown). */
function goToNewPassword() {
  const el = document.getElementById('grokbot-new-password') ?? document.getElementById(GROKBOT_CONNECT_ID);
  el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  el?.focus({ preventScroll: true });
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
  const [grokInAdd, setGrokInAdd] = useState(false);
  const onGrokOpen = useCallback((open: boolean) => setGrokInAdd(open), []);
  const oneButton = !!(props.options && props.onQuickAdd);

  async function confirmDelete(agent: Agent) {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await props.onDelete(agent.id);
      setDeletingId(null);
      setNotice(`${isolateName(agent.name)} was deleted.`);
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

      {props.grokConnect && !(adding && grokInAdd) ? <GrokBotConnect controller={props.grokConnect} /> : null}
      {props.pairing && !(adding && grokInAdd) ? (
        <GrokBotJoin pairing={props.pairing} rooms={props.rooms} onAddToRoom={props.onAddToRoom} pendingOnly />
      ) : null}

      {adding && oneButton ? (
        <AddAgentPanel
          options={props.options!}
          agents={props.agents}
          onQuickAdd={props.onQuickAdd!}
          onCreate={props.onCreate}
          grokConnect={props.grokConnect ? <GrokBotConnect controller={props.grokConnect} /> : undefined}
          grokJoin={props.pairing ? <GrokBotJoin pairing={props.pairing} rooms={props.rooms} onAddToRoom={props.onAddToRoom} /> : undefined}
          onAddGrokBot={props.pairing ? () => void props.pairing!.addGrokBot() : undefined}
          onGrokOpen={onGrokOpen}
          onClose={() => setAdding(false)}
        />
      ) : adding ? (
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
                    <SafeName text={a.name} />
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
                <p className="ag-meta">Working in: {busyRooms.map((n) => isolateName(n)).join(', ')}</p>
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
                      setNotice(`${isolateName(a.name)} saved.`);
                    }}
                  />
                </div>
              ) : deletingId === a.id ? (
                <ConfirmDelete
                  title={`Delete ${isolateName(a.name)}?`}
                  confirmLabel="Delete"
                  busy={deleteBusy}
                  error={deleteError}
                  onCancel={() => {
                    setDeletingId(null);
                    setDeleteError(null);
                    focusSoon(`ag-del-${a.id}`);
                  }}
                  onConfirm={() => void confirmDelete(a)}
                >
                  <DeleteDetails agent={a} agents={props.agents} rooms={props.rooms ?? []} approvals={props.approvals ?? []} roomNames={props.roomNames} afk={props.afk} />
                </ConfirmDelete>
              ) : (
                <div className="tf-actions ag-actions">
                  <button
                    type="button"
                    id={`ag-edit-${a.id}`}
                    className="tf-btn tf-btn-small"
                    aria-label={`Customize ${isolateName(a.name)}`}
                    onClick={() => {
                      setEditingId(a.id);
                      setDeletingId(null);
                    }}
                  >
                    Customize
                  </button>
                  <button
                    type="button"
                    id={`ag-del-${a.id}`}
                    className="tf-btn tf-btn-small tf-btn-danger"
                    aria-label={`Delete ${isolateName(a.name)}`}
                    onClick={() => {
                      setDeletingId(a.id);
                      setEditingId(null);
                      setDeleteError(null);
                    }}
                  >
                    Delete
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

function DeleteDetails({
  agent,
  agents,
  rooms,
  approvals,
  roomNames,
  afk,
}: {
  agent: Agent;
  agents: Agent[];
  rooms: Room[];
  approvals: Approval[];
  roomNames?: Record<string, string>;
  afk?: AfkSession[];
}) {
  const d = deleteConsequences(agent, { agents, rooms, approvals, roomNames, afk });
  return (
    <>
      <p>This happens at once:</p>
      <ul className="ag-del-list">
        {d.items.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
      {d.grokbot ? (
        <>
          <p>
            The bot itself still exists in Grok. Delete it there too if you no longer need it.
          </p>
          {d.grokbot.otherBots ? (
            <p>
              All your Grok Bots share one connection in Grok. So while another Grok Bot is still connected, this bot could still
              look up shared chats that contain a Grok Bot (rooms with Recall on). To cut it off completely, press{' '}
              <button type="button" className="tf-linkbtn" onClick={goToNewPassword}>
                New password
              </button>{' '}
              afterwards. Your other Grok Bots then need the new header value in Grok.
            </p>
          ) : (
            <p>It is your last Grok Bot here, so looking up shared chats stops at once.</p>
          )}
        </>
      ) : null}
    </>
  );
}
