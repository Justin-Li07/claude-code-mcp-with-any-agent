import { useId, useState, type FormEvent } from 'react';
import type { Agent, Room } from '../../api/types';
import { isTeamHelper } from '../../api/types';
import { providerLabel } from '../agents/AgentForm';
import { toFieldError } from '../agents/errors';
import { ConfirmDelete, Field, focusSoon, FormError } from '../agents/formParts';
import '../agents/forms.css';
import './rooms.css';
import { SafeName, isolateName } from '../../lib/safeText';
import { useCommandSupport } from '../commands/hooks';
import { NoCardNotes } from '../commands/NoCardNotes';

export interface RoomCreateBody {
  name: string;
  projectPath?: string;
  agentIds: string[];
  access?: Room['access'];
  recall?: boolean;
  shareToGitHub?: boolean;
  webAccess?: boolean;
  commands?: Room['commands'];
}
export interface RoomPatchBody {
  name?: string;
  agentIds?: string[];
  access?: Room['access'];
  recall?: boolean;
  shareToGitHub?: boolean;
  webAccess?: boolean;
  commands?: Room['commands'];
}

/** Providers whose web search the hub cannot reliably turn off: they cannot reply while webAccess is off. */
export const NO_REPLY_WITHOUT_WEB: Agent['provider'][] = ['gemini', 'grok', 'grokbot'];

export type RoomFormProps =
  | {
      mode: 'create';
      agents: Agent[];
      onSubmit: (body: RoomCreateBody) => Promise<unknown>;
      onCancel?: () => void;
      onSaved?: (result: unknown) => void;
    }
  | {
      mode: 'edit';
      room: Room;
      agents: Agent[];
      onSubmit: (patch: RoomPatchBody) => Promise<unknown>;
      /** Shows a confirmed Delete room action when given. */
      onDelete?: () => Promise<unknown>;
      /** How many team rooms were started from this room; they are deleted with it. */
      teamCount?: number;
      onCancel?: () => void;
      onSaved?: (result: unknown) => void;
      onDeleted?: () => void;
    };

type Errors = Partial<Record<'name' | 'projectPath' | 'agentIds' | 'form', string>>;
const FIELDS = new Set(['name', 'projectPath', 'agentIds']);

function sameList(a: string[], b: string[]) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Create or edit a room: name, project folder, agents and access. */
export function RoomForm(props: RoomFormProps) {
  const uid = useId();
  const room = props.mode === 'edit' ? props.room : null;
  const [name, setName] = useState(room?.name ?? '');
  const [projectPath, setProjectPath] = useState(room?.projectPath ?? '');
  const [agentIds, setAgentIds] = useState<string[]>(room?.agentIds ?? []);
  const [access, setAccess] = useState<Room['access']>(room?.access ?? 'read');
  // Contract: recall is on by default.
  const [recall, setRecall] = useState(room?.recall ?? true);
  // Contract: shareToGitHub is off by default; webAccess is on by default.
  const [share, setShare] = useState(room?.shareToGitHub ?? false);
  const [webAccess, setWebAccess] = useState(room?.webAccess !== false);
  // Commands that ask first: off for rooms that exist, offered already ticked for new rooms with edit access.
  const [commandsChoice, setCommandsChoice] = useState<boolean | null>(null);
  const commandSupport = useCommandSupport();
  const isTeamRoom = !!room?.team;
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const folder = room ? room.projectPath : projectPath.trim() || null;
  const choosable = props.agents.filter((a) => !isTeamHelper(a));
  // Contract v1.36: it has an effect only with edit access.
  const showCommands = (commandSupport || room?.commands === 'ask') && !!folder && access === 'edit';
  const askCommands = commandsChoice ?? (room ? room.commands === 'ask' : true);
  const agentsChanged = room ? !sameList(agentIds, room.agentIds) : true;
  const isBot = (id: string) => props.agents.find((a) => a.id === id)?.provider === 'grokbot';
  const hasBot = agentIds.some(isBot);
  const hadBot = !!room && room.agentIds.some(isBot);
  // Contract v1.17: recall works only while the room has a Grok Bot. It stops when the last one
  // leaves, but the saved value is kept and applies again (and is shown) if one is added later.
  const showRecall = hasBot;
  const byId = new Map(props.agents.map((a) => [a.id, a]));
  const first = agentIds.length ? byId.get(agentIds[0]) : undefined;
  const silencedByNoWeb = agentIds.map((id) => byId.get(id)).filter((a): a is Agent => !!a && NO_REPLY_WITHOUT_WEB.includes(a.provider));

  function toggle(id: string, on: boolean) {
    setAgentIds((cur) => (on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id)));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    const next: Errors = {};
    if (!trimmed) next.name = 'Enter a name for the room.';
    if (agentsChanged && agentIds.length === 0) next.agentIds = 'Choose at least one agent.';
    if (!room && projectPath.trim() && !isAbsolutePath(projectPath.trim()))
      next.projectPath = 'Write the full path to the folder, such as C:\\Users\\you\\code\\app.';
    if (Object.keys(next).length) {
      setErrors(next);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      let result: unknown;
      if (props.mode === 'create') {
        const body: RoomCreateBody = { name: trimmed, agentIds, access: folder ? access : 'read' };
        if (projectPath.trim()) body.projectPath = projectPath.trim();
        if (hasBot) body.recall = recall;
        if (share) body.shareToGitHub = true;
        if (!webAccess) body.webAccess = false;
        if (showCommands && askCommands) body.commands = 'ask';
        result = await props.onSubmit(body);
      } else {
        const patch: RoomPatchBody = {};
        if (trimmed !== props.room.name) patch.name = trimmed;
        if (agentsChanged) patch.agentIds = agentIds;
        if (access !== props.room.access) patch.access = access;
        if (showRecall && recall !== props.room.recall) patch.recall = recall;
        if (share !== props.room.shareToGitHub) patch.shareToGitHub = share;
        if (!isTeamRoom && webAccess !== (props.room.webAccess !== false)) patch.webAccess = webAccess;
        if (showCommands && askCommands !== (props.room.commands === 'ask')) patch.commands = askCommands ? 'ask' : 'off';
        result = await props.onSubmit(patch);
      }
      props.onSaved?.(result);
    } catch (err) {
      const fe = toFieldError(err);
      setErrors({ [fe.field && FIELDS.has(fe.field) ? fe.field : 'form']: fe.message });
    } finally {
      setBusy(false);
    }
  }

  async function doDelete() {
    if (props.mode !== 'edit' || !props.onDelete) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await props.onDelete();
      setConfirming(false);
      props.onDeleted?.();
    } catch (err) {
      setDeleteError(toFieldError(err).message);
    } finally {
      setDeleteBusy(false);
    }
  }

  const ids = {
    name: `${uid}-name`,
    path: `${uid}-path`,
    agents: `${uid}-agents`,
    access: `${uid}-access`,
  };
  const accessHelpId = `${ids.access}-help`;
  const agentsErrId = `${ids.agents}-error`;

  return (
    <div className="rf-wrap">
      <form className="tf-form rf-form" onSubmit={submit} noValidate aria-label={room ? `Edit room ${isolateName(room.name)}` : 'Create a room'}>
        <Field id={ids.name} label="Room name" required error={errors.name}>
          {(a) => (
            <input {...a} className="tf-input" value={name} autoComplete="off" onChange={(e) => setName(e.target.value)} />
          )}
        </Field>

        {room ? (
          <div className="tf-field">
            <span className="tf-label">Project folder</span>
            <span className="tf-mono rf-path">{room.projectPath ?? 'None (a separate empty folder made for this room)'}</span>
            <p className="tf-hint">The folder is chosen when the room is created and cannot be changed.</p>
          </div>
        ) : (
          <Field
            id={ids.path}
            label={
              <>
                Project folder <span className="tf-optional">(optional)</span>
              </>
            }
            error={errors.projectPath}
            hint="The full path of an existing folder the agents work in. Leave blank and the hub makes an empty folder just for this room. It cannot be changed later."
          >
            {(a) => (
              <input
                {...a}
                className="tf-input tf-mono"
                value={projectPath}
                placeholder="C:\Users\you\code\my-app"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setProjectPath(e.target.value)}
              />
            )}
          </Field>
        )}

        <fieldset
          className="tf-fieldset"
          aria-describedby={errors.agentIds ? agentsErrId : undefined}
          aria-invalid={errors.agentIds ? true : undefined}
        >
          <legend className="tf-legend">
            Agents<span className="tf-required"> (at least one)</span>
          </legend>
          <p className="tf-hint">
            A message with no @mention goes to the first agent chosen
            {first ? (
              <>
                , now{' '}
                <strong>
                  <SafeName text={first.name} />
                </strong>
              </>
            ) : null}
            .
          </p>
          {room && room.agentIds.length === 0 ? (
            <p className="tf-warn">This room has no agents, so messages get no replies. Choose at least one.</p>
          ) : null}
          {choosable.length === 0 ? <p className="tf-hint">No agents yet. Add one on the Agents screen first.</p> : null}
          <ul className="rf-agents">
            {choosable.map((a) => {
              const cid = `${ids.agents}-${a.id}`;
              const pos = agentIds.indexOf(a.id);
              return (
                <li key={a.id}>
                  <label className="tf-choice" htmlFor={cid}>
                    <input
                      id={cid}
                      type="checkbox"
                      checked={pos !== -1}
                      onChange={(e) => toggle(a.id, e.target.checked)}
                    />
                    <span className="tf-choice-text">
                      <span>
                        <SafeName text={a.name} /> <code className="tf-mono rf-agent-id">@{a.id}</code>
                        {pos === 0 && agentIds.length > 1 ? <span className="rf-badge"> first</span> : null}
                      </span>
                      <span className="tf-hint">
                        {providerLabel(a.provider)}
                        {a.status === 'unavailable' ? ` · Unavailable: ${a.statusReason ?? 'no reason given'}` : ''}
                        {a.status === 'busy' ? ' · Busy' : ''}
                        {a.provider === 'grokbot' ? ' · Cannot see local files; shares code through GitHub' : ''}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {errors.agentIds ? (
            <p className="tf-error" id={agentsErrId}>
              {errors.agentIds}
            </p>
          ) : null}
        </fieldset>

        <fieldset className="tf-fieldset" aria-describedby={accessHelpId}>
          <legend className="tf-legend">What agents may do in the project folder</legend>
          <div id={accessHelpId} className="rf-access-help">
            {folder ? (
              <>
                <p className="tf-hint">
                  <strong>Read only</strong> (<code className="tf-mono">{folder}</code>): Agents can look but are set not to change anything. They can read other files on this computer.
                </p>
                <p className="tf-hint">
                  <strong>Read and edit</strong>: Agents can change files in this folder, and are set to keep changes inside it. They can read other files on this computer. They do not ask you first for each change. Changes are not undone for you, so keep the folder under version
                  control (such as Git) if you want to review or roll back their work. An agent whose tool has no safe edit
                  mode stays read-only and says so.
                </p>
              </>
            ) : (
              <p className="tf-hint">
                {room
                  ? 'This room has no project folder. Its agents work in a separate empty folder made for this room and can always edit it.'
                  : 'Without a project folder, agents work in a separate empty folder made for this room and can always edit it. Enter a folder above to choose access.'}
              </p>
            )}
          </div>
          <div className="rf-access-options" role="radiogroup" aria-label="Access">
            <label className="tf-choice">
              <input
                type="radio"
                name={ids.access}
                value="read"
                checked={access === 'read' || !folder}
                disabled={!folder}
                onChange={() => setAccess('read')}
              />
              <span className="tf-choice-text">
                <span>Read only</span>
                <span className="tf-hint">
                  Recommended. Agents can look but are set not to change anything. They can read other files on this computer.
                </span>
              </span>
            </label>
            <label className="tf-choice">
              <input
                type="radio"
                name={ids.access}
                value="edit"
                checked={access === 'edit' && !!folder}
                disabled={!folder}
                onChange={() => setAccess('edit')}
              />
              <span className="tf-choice-text">
                <span>Read and edit</span>
                <span className="tf-hint">
                  Agents can change files in this folder, and are set to keep changes inside it. They can read other files on this computer.
                </span>
              </span>
            </label>
          </div>
          {folder && access === 'edit' ? (
            <p className="tf-warn" role="note">
              Agents in this room will be able to change and delete files in <code className="tf-mono">{folder}</code>.
              {room && room.access !== 'edit' ? ' This takes effect from the next turn.' : ''}
            </p>
          ) : null}
          {room && folder && room.access === 'edit' && access === 'read' ? (
            <p className="tf-hint">Agents go back to read only from the next turn.</p>
          ) : null}
        </fieldset>

        {showCommands ? (
          <fieldset className="tf-fieldset rf-commands">
            <legend className="tf-legend">Commands</legend>
            <label className="tf-choice" htmlFor={`${uid}-commands`}>
              <input id={`${uid}-commands`} type="checkbox" checked={askCommands} aria-describedby={`${uid}-commands-help`} onChange={(e) => setCommandsChoice(e.target.checked)} />
              <span className="tf-choice-text">
                <span>Let Claude ask me to run commands</span>
              </span>
            </label>
            <div id={`${uid}-commands-help`} className="rf-access-help">
              <p className="tf-hint">
                When this is on and a command needs your answer, a card shows it to you exactly, and Claude waits for up to a day. The room stays busy until
                you answer. When it is off, Claude cannot run such a command here.
              </p>
              <p className="tf-warn">A command you allow runs with your own account and can reach your whole computer, not only the project folder.</p>
              <NoCardNotes hint="tf-hint" warn="tf-warn" />
              {room?.commands === 'ask' && !askCommands ? (
                <p className="tf-warn" role="note">
                  When you save, commands that wait in this room end without running, and the ones you allowed in this room are taken back.
                </p>
              ) : null}
            </div>
          </fieldset>
        ) : null}

        {room?.commands === 'ask' && !showCommands ? (
          <p className="tf-hint" role="note">
            Claude asks to run commands only with Read and edit access, so no cards appear without it.
          </p>
        ) : null}

        <fieldset className="tf-fieldset rf-share">
          <legend className="tf-legend">Sharing to GitHub</legend>
          <label className="tf-choice" htmlFor={`${uid}-share`}>
            <input id={`${uid}-share`} type="checkbox" checked={share} aria-describedby={`${uid}-share-help`} onChange={(e) => setShare(e.target.checked)} />
            <span className="tf-choice-text">
              <span>{isTeamRoom ? 'Let this team ask to push its branch to GitHub' : 'Let teams started here ask to push their branch to GitHub'}</span>
            </span>
          </label>
          <p className="tf-hint" id={`${uid}-share-help`}>
            Off by default. When on, a team&rsquo;s agents can ask you to publish the team&rsquo;s own branch to the project&rsquo;s
            GitHub repository. Nothing is pushed until you approve it in Approvals, where you see the branch, the files and the
            changes. Only that branch is pushed, never your main branch. It works only for a project folder that is a Git
            repository with a GitHub remote, with Read and edit access.
            {!isTeamRoom && ' Teams started later take this setting with them.'}
          </p>
          {share && (!folder || access !== 'edit') ? (
            <p className="tf-warn" role="note">
              Teams can only share with a project folder and Read and edit access, so this has no effect yet.
            </p>
          ) : null}
        </fieldset>

        {isTeamRoom ? (
          <p className="tf-hint" role="note">
            Web research follows the room that started this team ({room!.webAccess === false ? 'off' : 'on'}).
          </p>
        ) : (
          <fieldset className="tf-fieldset rf-web">
            <legend className="tf-legend">Web research</legend>
            <label className="tf-choice" htmlFor={`${uid}-web`}>
              <input id={`${uid}-web`} type="checkbox" checked={webAccess} aria-describedby={`${uid}-web-help`} onChange={(e) => setWebAccess(e.target.checked)} />
              <span className="tf-choice-text">
                <span>Let agents search and read the web</span>
              </span>
            </label>
            <p className="tf-hint" id={`${uid}-web-help`}>
              On by default. Agents may use their own web search and page reading to look things up, and give links to their
              sources. What they find on the web is untrusted. Turning this off turns off web research only: agents still use
              what they already know. With it off, Claude and GPT run with their web tools turned off. Gemini, Grok and Grok
              Bots cannot reply in this room at all, because the hub cannot reliably turn off their web search.
            </p>
            {!webAccess && silencedByNoWeb.length > 0 ? (
              <p className="tf-warn" role="alert">
                With web research off, {silencedByNoWeb.map((a) => isolateName(a.name)).join(', ')} cannot reply in this room. {silencedByNoWeb.length === 1 ? 'Its turns fail' : 'Their turns fail'} with a reason saying so.
              </p>
            ) : null}
          </fieldset>
        )}

        {showRecall ? (
          <fieldset className="tf-fieldset rf-recall">
            <legend className="tf-legend">Grok Bot recall</legend>
            <label className="tf-choice" htmlFor={`${uid}-recall`}>
              <input
                id={`${uid}-recall`}
                type="checkbox"
                checked={recall}
                aria-describedby={`${uid}-recall-help`}
                onChange={(e) => setRecall(e.target.checked)}
              />
              <span className="tf-choice-text">
                <span>Let Grok Bots look this room up later</span>
              </span>
            </label>
            <p className="tf-warn" id={`${uid}-recall-help`}>
              When this is on, any Grok Bot on your Grok account could read this room’s messages later from the Grok app,
              not only the bots in this room, because they all share one connection to Tessera. Turn it off to keep this
              room private from them.
            </p>
          </fieldset>
        ) : hadBot ? (
          <p className="tf-hint" role="note">
            Without a Grok Bot, no Grok Bot can look this room up. Your recall choice is kept for if you add one again.
          </p>
        ) : null}

        <FormError message={errors.form ?? null} />

        <div className="tf-actions">
          {props.onCancel ? (
            <button type="button" className="tf-btn" onClick={props.onCancel} disabled={busy}>
              Cancel
            </button>
          ) : null}
          <button type="submit" className="tf-btn tf-btn-primary" disabled={busy}>
            {busy ? 'Saving…' : room ? 'Save changes' : 'Create room'}
          </button>
        </div>
      </form>

      {props.mode === 'edit' && props.onDelete ? (
        <div className="rf-danger">
          {confirming ? (
            <ConfirmDelete
              title={isTeamRoom ? 'Delete this team room?' : `Delete ${isolateName(props.room.name)}?`}
              confirmLabel="Delete room"
              busy={deleteBusy}
              error={deleteError}
              onCancel={() => {
                setConfirming(false);
                setDeleteError(null);
                focusSoon(`${uid}-delete`);
              }}
              onConfirm={() => void doDelete()}
            >
              <p>
                The room and its conversation are deleted, and any agent working in it stops first. This cannot be undone.
              </p>
              {isTeamRoom ? (
                <p>
                  The team&rsquo;s own copy of the project is deleted too, including the files Git ignores in that copy, such as{' '}
                  <code>.env</code> or <code>node_modules</code>. Your project folder is not touched. The team branch and the work
                  committed on it are kept. If the team copy has changes that are not committed, nothing is deleted and you are
                  told so.
                </p>
              ) : (
                <>
                  <p>Files in the project folder are not deleted.</p>
                  {props.teamCount ? (
                    <p>
                      {props.teamCount === 1 ? 'The team started here is' : `The ${props.teamCount} teams started here are`}{' '}
                      deleted too, with {props.teamCount === 1 ? 'its own copy' : 'their own copies'} of the project, including
                      the files Git ignores in {props.teamCount === 1 ? 'that copy' : 'those copies'}, such as <code>.env</code>{' '}
                      or <code>node_modules</code>. Team branches and the work committed on them are kept. If any team copy has
                      changes that are not committed, nothing is deleted and you are told so.
                    </p>
                  ) : null}
                </>
              )}
            </ConfirmDelete>
          ) : (
            <button
              type="button"
              id={`${uid}-delete`}
              className="tf-btn tf-btn-danger"
              onClick={() => setConfirming(true)}
            >
              Delete room
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Windows (C:\ or \\server\share) or POSIX absolute path. The hub does the real check. */
export function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]+\\[^\\]+/.test(p) || p.startsWith('/');
}
