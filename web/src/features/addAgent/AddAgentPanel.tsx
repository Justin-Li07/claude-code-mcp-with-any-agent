import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AgentCreate, AgentQuickCreate } from '../../api/client';
import type { Agent, AgentOption, OptionProvider, SetupStep } from '../../api/types';
import { AgentForm } from '../agents/AgentForm';
import { Field } from '../agents/formParts';
import { copyText, plainText } from '../grokbot';
import { requestErrorText, type AgentOptionsController } from './optionsController';
import { toFieldError } from '../agents/errors';
import { isolateName } from '../../lib/safeText';
import './addAgent.css';

export const OPTION_LABEL: Record<OptionProvider, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };

const STATE_LABEL: Record<AgentOption['state'], string> = {
  ready: 'Found on this computer',
  not_installed: 'Not installed',
  not_signed_in: 'Not signed in',
  checking: 'Checking…',
  error: 'Needs a fix',
};

export interface AddAgentPanelProps {
  options: AgentOptionsController;
  /** The owner's agents, live, to show what is already added. */
  agents: Agent[];
  /** One button: `{ provider }` or `{ provider, another: true }`. */
  onQuickAdd: (body: AgentQuickCreate) => Promise<unknown>;
  /** Customize and set up by hand. */
  onCreate: (body: AgentCreate) => Promise<unknown>;
  /** The Connect Grok Bot part, shown when the owner presses Add Grok Bot. */
  grokConnect?: ReactNode;
  /** Contract v1.22: adding a Grok Bot by one message (the GrokBotJoin part). */
  grokJoin?: ReactNode;
  /** Starts Add Grok Bot (turns the connection on if needed, then copies the message). */
  onAddGrokBot?: () => void;
  /** Told when the Grok Bot section opens or closes, so the page shows the connect part only once. */
  onGrokOpen?: (open: boolean) => void;
  onClose?: () => void;
}

/** Only https links from the hub become links; anything else stays text. */
function httpsUrl(u: string | null): string | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The Add agent screen: one button per provider, with the hub's own setup steps when a CLI is
 * missing or signed out. Self-contained: the options come from its controller.
 */
export function AddAgentPanel(props: AddAgentPanelProps) {
  const { options: ctl } = props;
  const s = useSyncExternalStore(ctl.store.subscribe, ctl.store.get, ctl.store.get);
  const [grokOpen, setGrokOpen] = useState(false);
  const [byHand, setByHand] = useState<'grokbot' | 'other' | null>(null);
  const [announce, setAnnounce] = useState('');
  useEffect(() => {
    ctl.start();
    return () => ctl.stop();
  }, [ctl]);
  const { onGrokOpen } = props;
  useEffect(() => {
    onGrokOpen?.(grokOpen);
  }, [grokOpen, onGrokOpen]);
  useEffect(() => () => onGrokOpen?.(false), [onGrokOpen]);

  return (
    <section className="aa" aria-labelledby="aa-title">
      <header className="aa-head">
        <h3 className="aa-title" id="aa-title">
          Add an agent
        </h3>
        {props.onClose ? (
          <button type="button" className="tf-btn tf-btn-small" onClick={props.onClose}>
            Close
          </button>
        ) : null}
      </header>
      <p className="aa-muted">Press Add. The app sets everything up; there is nothing to type.</p>
      <div role="status" className="tf-sr-only">
        {announce}
      </div>

      {!s.options ? (
        s.loadError ? (
          <div className="aa-box aa-box-error" role="alert">
            <p>The list of agents could not be loaded. {s.loadError}</p>
            <div className="tf-actions aa-start">
              <button type="button" className="tf-btn tf-btn-small" onClick={() => void ctl.load()}>
                Try again
              </button>
            </div>
          </div>
        ) : (
          <p className="aa-muted">Looking for agents on this computer…</p>
        )
      ) : (
        <ul className="aa-list">
          {s.options.map((o) => (
            <OptionRow
              key={o.provider}
              option={o}
              agents={props.agents.filter((a) => a.provider === o.provider && a.teamRoomId === null)}
              refreshing={s.refreshing}
              onRefresh={() => void ctl.refresh()}
              onQuickAdd={props.onQuickAdd}
              onCreate={props.onCreate}
              onAdded={(text) => setAnnounce(text)}
            />
          ))}
        </ul>
      )}
      {s.refreshError ? (
        <div className="aa-box aa-box-error" role="alert">
          <p>Checking again did not work. {s.refreshError}</p>
          <div className="tf-actions aa-start">
            <button type="button" className="tf-btn tf-btn-small" onClick={() => void ctl.refresh()}>
              Check again
            </button>
          </div>
        </div>
      ) : null}

      <div className="aa-row aa-grok">
        <div className="aa-row-head">
          <span className="ag-tile ag-tile-grokbot" aria-hidden="true" />
          <h4 className="aa-name">Grok Bot</h4>
          <span className="aa-muted">Your bot in Grok’s cloud</span>
        </div>
        {!grokOpen ? (
          <div className="tf-actions aa-start">
            <button
              type="button"
              className="tf-btn tf-btn-primary"
              onClick={() => {
                setGrokOpen(true);
                props.onAddGrokBot?.();
              }}
            >
              Add Grok Bot
            </button>
          </div>
        ) : (
          <div className="aa-grok-body">
            {props.grokJoin ?? <p>First connect Grok Bots to this app. It is one button, below.</p>}
            {props.grokConnect}
            {props.grokJoin ? (
              <p className="aa-muted">If the bot cannot use the message, you can still add it with its webhook from Grok, under Set up by hand.</p>
            ) : (
              <p className="aa-muted">Once connected, add each bot with its webhook from Grok, under Set up by hand.</p>
            )}
            <div className="tf-actions aa-start">
              <button
                type="button"
                className="tf-linkbtn"
                aria-expanded={byHand === 'grokbot'}
                onClick={() => setByHand(byHand === 'grokbot' ? null : 'grokbot')}
              >
                {byHand === 'grokbot' ? 'Hide set up by hand' : 'Set up by hand'}
              </button>
              <button type="button" className="tf-linkbtn" onClick={() => setGrokOpen(false)}>
                Hide Grok Bot
              </button>
            </div>
            {byHand === 'grokbot' ? (
              <div className="aa-byhand">
                <AgentForm
                  mode="create"
                  initialProvider="grokbot"
                  webhookOpen
                  onSubmit={props.onCreate}
                  onCancel={() => setByHand(null)}
                  onSaved={() => {
                    setByHand(null);
                    setAnnounce('Grok Bot added.');
                  }}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>

      <div className="aa-other">
        <button type="button" className="tf-linkbtn" aria-expanded={byHand === 'other'} onClick={() => setByHand(byHand === 'other' ? null : 'other')}>
          {byHand === 'other' ? 'Hide other agents' : 'Another kind of agent (set up by hand)'}
        </button>
        {byHand === 'other' ? (
          <div className="aa-byhand">
            <AgentForm
              mode="create"
              onSubmit={props.onCreate}
              onCancel={() => setByHand(null)}
              onSaved={() => {
                setByHand(null);
                setAnnounce('Agent added.');
              }}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}

function OptionRow(props: {
  option: AgentOption;
  agents: Agent[];
  refreshing: boolean;
  onRefresh: () => void;
  onQuickAdd: (body: AgentQuickCreate) => Promise<unknown>;
  onCreate: (body: AgentCreate) => Promise<unknown>;
  onAdded: (text: string) => void;
}) {
  const o = props.option;
  const label = OPTION_LABEL[o.provider];
  const uid = useId();
  const [busy, setBusy] = useState<'add' | 'another' | 'custom' | null>(null);
  // A ref as well as state: a double click arrives before React re-renders the disabled button.
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // v1.24: a refused name, in the hub's words (it names the character), shown beside the Name field.
  const [nameError, setNameError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [name, setName] = useState(o.defaults.name);
  const [model, setModel] = useState(o.defaults.model ?? '');
  const [instructions, setInstructions] = useState('');
  const added = props.agents.length > 0;
  const checking = o.state === 'checking' || props.refreshing;
  const ready = o.state === 'ready' && !checking;

  useEffect(() => {
    if (!customizing) {
      setName(o.defaults.name);
      setModel(o.defaults.model ?? '');
    }
  }, [o.defaults.name, o.defaults.model, customizing]);

  async function run(kind: 'add' | 'another' | 'custom', call: () => Promise<unknown>, doneText: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(kind);
    setError(null);
    setNameError(null);
    setDone(null);
    try {
      await call();
      setDone(doneText);
      props.onAdded(doneText);
      if (kind === 'custom') {
        setCustomizing(false);
        setInstructions('');
      }
    } catch (err) {
      const fe = toFieldError(err);
      if (kind === 'custom' && fe.field === 'name') setNameError(fe.message);
      else setError(requestErrorText(err));
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  const step: SetupStep | null = o.state === 'not_installed' ? o.setup.install : o.state === 'not_signed_in' ? o.setup.signIn : null;

  return (
    <li className="aa-row" aria-labelledby={`${uid}-name`}>
      <div className="aa-row-head">
        <span className={`ag-tile ag-tile-${o.provider}`} aria-hidden="true" />
        <h4 className="aa-name" id={`${uid}-name`}>
          {label}
        </h4>
        <span className={`aa-state aa-state-${checking ? 'checking' : o.state}`}>
          <span className="ag-dot" aria-hidden="true" />
          {checking ? STATE_LABEL.checking : STATE_LABEL[o.state]}
          {!checking && o.state === 'ready' && o.version ? <span className="aa-muted"> · version {plainText(o.version, 40)}</span> : null}
        </span>
      </div>

      {!checking && o.state !== 'ready' && o.reason ? <p className="aa-reason">{plainText(o.reason, 300)}</p> : null}

      {!checking && step ? <Setup step={step} kind={o.state === 'not_installed' ? 'install' : 'signIn'} label={label} /> : null}

      <div className="tf-actions aa-start aa-actions">
        {added ? (
          <span className="aa-added">
            <span aria-hidden="true">✓ </span>Added
            <span className="aa-muted">
              {' '}
              as {props.agents.map((a) => `@${a.id}`).join(', ')}
            </span>
          </span>
        ) : (
          <button
            type="button"
            className="tf-btn tf-btn-primary"
            disabled={!ready || busy !== null}
            aria-label={`Add ${label}`}
            onClick={() => void run('add', () => props.onQuickAdd({ provider: o.provider }), `${label} added.`)}
          >
            {busy === 'add' ? 'Adding…' : 'Add'}
          </button>
        )}
        {o.state !== 'ready' || checking ? (
          <button type="button" className="tf-btn tf-btn-small" disabled={checking} onClick={props.onRefresh}>
            {checking ? 'Checking…' : 'Check again'}
          </button>
        ) : null}
      </div>

      <div className="aa-links">
        {added ? (
          <button
            type="button"
            className="tf-linkbtn aa-small"
            disabled={!ready || busy !== null}
            onClick={() => void run('another', () => props.onQuickAdd({ provider: o.provider, another: true }), `Another ${label} added.`)}
          >
            {busy === 'another' ? 'Adding another…' : `Add another ${label}`}
          </button>
        ) : null}
        <button type="button" className="tf-linkbtn aa-small" aria-expanded={customizing} aria-controls={`${uid}-custom`} onClick={() => setCustomizing((v) => !v)}>
          {customizing ? 'Hide Customize' : 'Customize'}
        </button>
      </div>

      {customizing ? (
        <form
          id={`${uid}-custom`}
          className="tf-form aa-custom"
          aria-label={`Customize ${label}`}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const n = name.trim();
            if (!n || n.length > 80) {
              setNameError('Enter a name of 1 to 80 characters.');
              return;
            }
            const body: AgentCreate = { provider: o.provider, name: n };
            if (model.trim()) body.model = model.trim();
            if (instructions.trim()) body.instructions = instructions;
            void run('custom', () => props.onCreate(body), `${isolateName(n)} added.`);
          }}
        >
          <p className="tf-hint">Optional. The defaults are already filled in.</p>
          <Field id={`${uid}-n`} label="Name" error={nameError ?? undefined}>
            {(a) => <input {...a} className="tf-input" value={name} maxLength={200} autoComplete="off" onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field id={`${uid}-m`} label="Model" hint="Leave blank to use the default model.">
            {(a) => <input {...a} className="tf-input tf-mono" value={model} autoComplete="off" spellCheck={false} onChange={(e) => setModel(e.target.value)} />}
          </Field>
          <Field id={`${uid}-i`} label="Instructions" hint="The agent’s role, sent with every turn. May be empty.">
            {(a) => <textarea {...a} className="tf-textarea" value={instructions} onChange={(e) => setInstructions(e.target.value)} />}
          </Field>
          <div className="tf-actions aa-start">
            <button type="submit" className="tf-btn tf-btn-primary" disabled={!ready || busy !== null}>
              {busy === 'custom' ? 'Adding…' : added ? `Add another ${label} like this` : `Add ${label} like this`}
            </button>
          </div>
        </form>
      ) : null}

      {error ? (
        <div className="aa-box aa-box-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {done ? <p className="aa-done">{done}</p> : null}
    </li>
  );
}

/** A setup step exactly as the hub gives it: text, a command with Copy, an https link. */
function Setup({ step, kind, label }: { step: SetupStep; kind: 'install' | 'signIn'; label: string }) {
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const url = httpsUrl(step.url);
  return (
    <div className="aa-setup">
      <p className="aa-strong">{kind === 'install' ? `To use ${label}, install it first:` : `To use ${label}, sign it in first:`}</p>
      <p className="aa-wrap">{plainText(step.text, 500)}</p>
      {step.command ? (
        <div className="aa-command">
          <code className="aa-code">{plainText(step.command, 300)}</code>
          <button
            type="button"
            className="tf-btn tf-btn-small"
            aria-label={`Copy the command for ${label}`}
            onClick={() => void copyText(step.command!).then((ok) => setCopied(ok ? 'ok' : 'failed'))}
          >
            {copied === 'failed' ? 'Copy again' : 'Copy'}
          </button>
          <span role="status" className={copied === 'failed' ? 'aa-copy-failed' : 'aa-copy-ok'}>
            {copied === 'ok' ? 'Copied.' : copied === 'failed' ? 'Copying did not work. Click on this page, then press Copy again.' : ''}
          </span>
        </div>
      ) : null}
      {url ? (
        <p>
          <a className="aa-link" href={url} target="_blank" rel="noopener noreferrer">
            Open the {kind === 'install' ? 'install' : 'sign-in'} page<span className="tf-sr-only"> (opens in a new tab)</span>
          </a>
        </p>
      ) : null}
      <p className="aa-muted">When you have done this, press Check again.</p>
    </div>
  );
}
