import { useId, useMemo, useState } from 'react';
import { ApiError, type AfkStart } from '../../api/client';
import { AFK_GOAL_MAX, type AfkSession, type Agent, type Room } from '../../api/types';
import { afkErrorText, canLead, checkCommands, draftFrom, startBlocks } from '../../state/afk';
import { useAppState } from '../../state/hooks';
import { SafeName, isolateName } from '../../lib/safeText';

interface Props {
  room: Room;
  /** The room's agents, in agentIds order. */
  agents: Agent[];
  /** The room's sessions, newest first. */
  sessions: AfkSession[];
  /** False until sessions have loaded once; the settings are then filled in from the newest. */
  sessionsLoaded: boolean;
  running: AfkSession | null;
  /** A turn is running or queued in the room. */
  busy: boolean;
  initialGoal: string;
  onStart: (body: AfkStart) => Promise<AfkSession>;
  onStarted: (s: AfkSession) => void;
  onCancel: () => void;
}

/**
 * The only place a session starts. Typing /afk or pressing the AFK button opens this; nothing is
 * sent until the owner confirms here.
 */
export function AfkStartDialog({ room, agents, sessions, sessionsLoaded, running, busy, initialGoal, onStart, onStarted, onCancel }: Props) {
  const draft = useMemo(() => draftFrom(initialGoal, sessions, agents), [initialGoal, sessions, agents]);
  const [goal, setGoal] = useState(draft.goal);
  const [leadId, setLeadId] = useState(draft.leadId);
  const [commands, setCommands] = useState(draft.commands.join('\n'));
  const [publish, setPublish] = useState<AfkSession['publish']>('hold');
  const [understood, setUnderstood] = useState(false);
  const [busySend, setBusySend] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The hub's own words about the allowed commands (invalid_request), shown beside the field until they change.
  const [cmdsError, setCmdsError] = useState<{ for: string; message: string } | null>(null);
  const id = useId();

  const blocks = startBlocks(room, agents, { running, busy });
  const leads = agents.filter(canLead);
  const others = agents.filter((a) => !canLead(a));
  const checked = checkCommands(commands.split('\n'));
  const hubCmdsError = cmdsError && cmdsError.for === commands ? cmdsError.message : null;
  const goalTrim = goal.trim();
  const goalError = goalTrim.length > AFK_GOAL_MAX ? `The goal can have at most ${AFK_GOAL_MAX.toLocaleString()} characters.` : null;
  const teamBranches = publish === 'team-branches';
  // Every Grok Bot in the app matters, connected or not: a team the session starts may include any
  // of them. Only the app-wide feed reports agents being added and removed, so it is read here.
  const app = useAppState();
  const inRoom = room.agentIds.flatMap((aid) => app.agents.find((a) => a.id === aid) ?? agents.find((a) => a.id === aid) ?? []);
  const grokBots = inRoom.filter((a) => a.provider === 'grokbot');
  const otherGrokBots = app.agents.filter((a) => a.provider === 'grokbot' && !room.agentIds.includes(a.id));
  // Not loaded, failed, or not live (a change could be missed): "no Grok Bot" cannot be trusted.
  const agentsUnknown = !app.loaded || app.conn !== 'live';
  const canSubmit = blocks.length === 0 && !!goalTrim && !goalError && checked.ok && !!leadId && understood && !busySend;

  const submit = async () => {
    if (!canSubmit || !checked.ok) return;
    setBusySend(true);
    setError(null);
    try {
      const s = await onStart({ goal: goalTrim, leadId, allowedCommands: checked.commands, publish });
      onStarted(s);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_request' && /command/i.test(err.message)) setCmdsError({ for: commands, message: err.message });
      else setError(afkErrorText(err));
      setBusySend(false);
    }
  };

  return (
    <form
      className="tf-form afk-start"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      aria-describedby={blocks.length ? `${id}-blocks` : undefined}
    >
      <p className="muted afk-intro">
        The agents work on your goal without you, in a separate copy of the project on their own branch, until it is done, you stop it, it is stuck, or
        they run out of usage. Nothing starts until you press Start.
      </p>

      {blocks.length > 0 && (
        <div id={`${id}-blocks`} className="banner banner-warn afk-blocks" role="alert">
          <div>
            <strong>This room cannot start away mode yet.</strong>
            <ul>
              {blocks.map((b) => (
                <li key={b.code}>{b.text}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="tf-field">
        <label className="tf-label" htmlFor={`${id}-goal`}>
          Goal <span className="tf-required">(required)</span>
        </label>
        <textarea
          id={`${id}-goal`}
          className="tf-textarea"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          rows={3}
          data-autofocus
          aria-invalid={goalError ? true : undefined}
          aria-describedby={`${id}-goal-hint`}
          placeholder="What should the agents get done while you are away?"
        />
        <span id={`${id}-goal-hint`} className={goalError ? 'error-text' : 'tf-hint muted'}>
          {goalError ?? `${goalTrim.length.toLocaleString()} of ${AFK_GOAL_MAX.toLocaleString()} characters. It is posted in the room as your message.`}
        </span>
      </div>

      <div className="tf-field">
        <label className="tf-label" htmlFor={`${id}-lead`}>
          Lead agent
        </label>
        <select id={`${id}-lead`} className="tf-select" value={leadId} onChange={(e) => setLeadId(e.target.value)} disabled={leads.length === 0} aria-describedby={`${id}-lead-hint`}>
          {leads.length === 0 && <option value="">No agent here can lead</option>}
          {leads.map((a) => (
            <option key={a.id} value={a.id}>
              {isolateName(a.name)} (@{a.id})
            </option>
          ))}
        </select>
        <span id={`${id}-lead-hint`} className="tf-hint muted">
          The lead plans, hands out work, and decides when the goal is done.
          {others.length > 0 && ` ${others.map((a) => isolateName(a.name)).join(', ')} can help but cannot lead.`}
        </span>
      </div>

      <div className="tf-field">
        <label className="tf-label" htmlFor={`${id}-cmds`}>
          Allowed commands <span className="tf-optional">(optional, one per line)</span>
        </label>
        <textarea
          id={`${id}-cmds`}
          className="tf-textarea tf-mono afk-cmds"
          value={commands}
          onChange={(e) => setCommands(e.target.value)}
          rows={3}
          spellCheck={false}
          aria-invalid={!checked.ok || hubCmdsError ? true : undefined}
          aria-describedby={`${id}-cmds-hint`}
          placeholder={'npm test\nnpm run lint'}
        />
        <span id={`${id}-cmds-hint`} className={checked.ok && !hubCmdsError ? 'tf-hint muted' : 'error-text'} role={hubCmdsError ? 'alert' : undefined}>
          {!checked.ok
            ? checked.error
            : hubCmdsError
              ? hubCmdsError
              : 'Exact commands agents may run without asking, such as npm test. Up to 20; no ( or ), no *, and none starting with -.'}
        </span>
      </div>

      <fieldset className="tf-field afk-publish">
        <legend className="tf-legend">Publishing</legend>
        <label className="afk-radio">
          <input type="radio" name={`${id}-publish`} value="hold" checked={publish === 'hold'} onChange={() => setPublish('hold')} />
          <span>
            <strong>Hold everything for my return</strong> (recommended)
            <span className="muted afk-radio-hint">Nothing leaves this computer. Requests wait in Approvals.</span>
          </span>
        </label>
        <label className={`afk-radio ${room.shareToGitHub ? '' : 'afk-radio-off'}`}>
          <input
            type="radio"
            name={`${id}-publish`}
            value="team-branches"
            checked={teamBranches}
            disabled={!room.shareToGitHub}
            onChange={() => setPublish('team-branches')}
          />
          <span>
            <strong>Let agents push this session&rsquo;s team branches without asking</strong>
            <span className="muted afk-radio-hint">
              {room.shareToGitHub
                ? 'Pushes to the session’s own team/… branches are approved at once until the session ends. Merging to main, deploying and everything else still wait for you.'
                : 'Needs “Share to GitHub” on in this room’s Settings.'}
            </span>
          </span>
        </label>
        {draft.lastUsedTeamBranches && (
          <p className="afk-carry" role="note">
            Your last session here let agents push team branches. This one holds everything unless you choose that again.
          </p>
        )}
        {!sessionsLoaded && <p className="muted tf-hint">Loading the settings of the last session…</p>}
      </fieldset>

      <section className="afk-confirm" aria-labelledby={`${id}-confirm-h`}>
        <h3 id={`${id}-confirm-h`}>Before you start</h3>
        <ul>
          <li>
            <strong>Allowed commands run unattended.</strong> A command such as <code>npm test</code> runs whatever code the agents have written, with
            nobody watching.
          </li>
          <li>
            <strong>It can use up your whole subscription allowance.</strong> A session has no time or turn limit. It runs until the goal is done, you
            stop it, it is stuck, or every agent is out of usage.
          </li>
          <li>
            <strong>Uncommitted work is not included.</strong> The agents start from the project&rsquo;s last commit, in a separate worktree.
          </li>
          {grokBots.length > 0 && (
            <li className="afk-confirm-warn" data-testid="afk-grok-cloud">
              <strong>Grok Bot turns send this room&rsquo;s conversation to Grok&rsquo;s cloud.</strong>{' '}
              <Names agents={grokBots} /> {grokBots.length === 1 ? 'is' : 'are'} in this room. Even with &ldquo;hold&rdquo;, each Grok Bot turn sends
              the room&rsquo;s recent conversation to Grok&rsquo;s cloud; only code and other publishing are held. Agents may also bring your Grok Bots
              into teams, and text from the team is then sent to Grok&rsquo;s cloud, even when publishing is on hold.
            </li>
          )}
          {grokBots.length === 0 && otherGrokBots.length > 0 && (
            <li className="afk-confirm-warn" data-testid="afk-grok-cloud">
              <strong>Agents may bring your Grok Bots into teams.</strong> Text from the team is then sent to Grok&rsquo;s cloud, even when publishing
              is on hold; only code and other publishing are held. Your Grok Bots: <Names agents={otherGrokBots} />.
            </li>
          )}
          {grokBots.length === 0 && otherGrokBots.length === 0 && agentsUnknown && (
            <li className="afk-confirm-warn" data-testid="afk-grok-cloud">
              <strong>The app cannot check for Grok Bots right now.</strong> If you have any, agents may bring them into teams, and text from the team
              is then sent to Grok&rsquo;s cloud, even when publishing is on hold.
            </li>
          )}
          {teamBranches && (
            <li className="afk-confirm-warn">
              <strong>The app cannot check what Grok Bots push.</strong>{' '}
              {grokBots.length > 0
                ? `${grokBots.map((a) => isolateName(a.name)).join(', ')} can push their own grokbot/… branches, and the hub cannot see what is in them.`
                : 'If a Grok Bot joins, it can push its own grokbot/… branches, and the hub cannot see what is in them.'}
            </li>
          )}
        </ul>
        <label className="afk-check">
          <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
          <span>I understand, start away mode with these settings.</span>
        </label>
      </section>

      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}

      <div className="tf-actions afk-actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
          {busySend ? 'Starting…' : 'Start away mode'}
        </button>
      </div>
    </form>
  );
}

function Names({ agents }: { agents: Agent[] }) {
  return (
    <>
      {agents.map((a, i) => (
        <span key={a.id}>
          {i > 0 && ', '}
          <SafeName text={a.name} />
        </span>
      ))}
    </>
  );
}
