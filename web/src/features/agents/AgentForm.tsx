import { useId, useRef, useState, type FormEvent } from 'react';
import type { AgentCreate, AgentPatch } from '../../api/client';
import type { Agent, Provider } from '../../api/types';
import { toFieldError } from './errors';
import { Field, FormError } from './formParts';
import { isolateName } from '../../lib/safeText';

/** Providers the owner can add. Mock agents come from the server's MOCK_AGENTS setting only. */
export const PROVIDER_OPTIONS: { value: Exclude<Provider, 'mock'>; label: string }[] = [
  { value: 'claude', label: 'Claude' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'gpt', label: 'GPT' },
  { value: 'grok', label: 'Grok (local app)' },
  { value: 'grokbot', label: 'Grok Bot (runs in xAI’s cloud)' },
];

export function providerLabel(p: Provider): string {
  if (p === 'mock') return 'Mock';
  return PROVIDER_OPTIONS.find((o) => o.value === p)?.label ?? p;
}

/** Preview of the id the hub will make from a name (contract: Agents). The hub may add -2, -3. */
export function previewAgentId(name: string, provider: Provider): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base || provider;
}

export type AgentFormProps =
  | {
      mode: 'create';
      /** Start with this provider chosen. */
      initialProvider?: Provider;
      /** Show the webhook fields at once (no Set up by hand link). */
      webhookOpen?: boolean;
      onSubmit: (body: AgentCreate) => Promise<unknown>;
      onCancel?: () => void;
      onSaved?: () => void;
    }
  | {
      mode: 'edit';
      agent: Agent;
      onSubmit: (patch: AgentPatch) => Promise<unknown>;
      onCancel?: () => void;
      onSaved?: () => void;
    };

type Errors = Partial<Record<'name' | 'provider' | 'webhookUrl' | 'webhookKey' | 'form', string>>;

/**
 * Add or edit one agent. The webhook address and key are write-only: they live only in
 * the input elements (never in React state, storage or logs) and are cleared after saving.
 */
export function AgentForm(props: AgentFormProps) {
  const uid = useId();
  const editing = props.mode === 'edit' ? props.agent : null;
  const [name, setName] = useState(editing?.name ?? '');
  const [provider, setProvider] = useState<Provider>(editing?.provider ?? (props.mode === 'create' ? props.initialProvider : undefined) ?? 'claude');
  const [model, setModel] = useState(editing?.model ?? '');
  const [instructions, setInstructions] = useState(editing?.instructions ?? '');
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  /** The webhook fields sit under "Set up by hand"; they stay mounted (only hidden) so typed values are kept. */
  const webhookOpen = props.mode === 'create' && props.webhookOpen === true;
  const [byHand, setByHand] = useState(webhookOpen);
  const urlRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const isBot = provider === 'grokbot';

  function clearSecrets() {
    if (urlRef.current) urlRef.current.value = '';
    if (keyRef.current) keyRef.current.value = '';
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setSaved(false);
    const trimmedName = name.trim();
    const url = urlRef.current?.value.trim() ?? '';
    const key = keyRef.current?.value ?? '';
    const next: Errors = {};
    if (!trimmedName || trimmedName.length > 80) next.name = 'Enter a name of 1 to 80 characters.';
    if (isBot && !editing) {
      if (!url) next.webhookUrl = 'Enter the routine’s webhook address from Grok.';
      else if (!/^https:\/\//i.test(url)) next.webhookUrl = 'The webhook address must start with https://.';
      if (!key) next.webhookKey = 'Enter the webhook key from Grok.';
    } else if (isBot && url && !/^https:\/\//i.test(url)) {
      next.webhookUrl = 'The webhook address must start with https://.';
    }
    if (Object.keys(next).length) {
      setErrors(next);
      if (next.webhookUrl || next.webhookKey) setByHand(true);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      if (props.mode === 'create') {
        const body: AgentCreate = { name: trimmedName, provider };
        if (model.trim()) body.model = model.trim();
        if (instructions.trim()) body.instructions = instructions;
        if (isBot) {
          body.webhookUrl = url;
          body.webhookKey = key;
        }
        await props.onSubmit(body);
      } else {
        const a = props.agent;
        const patch: AgentPatch = {};
        if (trimmedName !== a.name) patch.name = trimmedName;
        // null means the provider's default; leaving model out keeps the current one.
        if (model.trim() !== (a.model ?? '')) patch.model = model.trim() || null;
        if (instructions !== a.instructions) patch.instructions = instructions;
        if (isBot && url) patch.webhookUrl = url;
        if (isBot && key) patch.webhookKey = key;
        await props.onSubmit(patch);
      }
      clearSecrets();
      setSaved(true);
      if (props.mode === 'create') {
        setName('');
        setModel('');
        setInstructions('');
      }
      props.onSaved?.();
    } catch (err) {
      const fe = toFieldError(err);
      if (fe.field === 'webhookUrl' || fe.field === 'webhookKey') setByHand(true);
      setErrors({ [fe.field && fe.field in fieldIds ? fe.field : 'form']: fe.message });
    } finally {
      setBusy(false);
    }
  }

  const fieldIds = {
    name: `${uid}-name`,
    provider: `${uid}-provider`,
    model: `${uid}-model`,
    instructions: `${uid}-instructions`,
    webhookUrl: `${uid}-url`,
    webhookKey: `${uid}-key`,
  };
  const idPreview = previewAgentId(name, provider);

  return (
    <form className="tf-form ag-form" onSubmit={submit} noValidate aria-label={editing ? `Edit ${isolateName(editing.name)}` : 'Add an agent'}>
      {editing ? (
        <p className="tf-note">
          Mentioned as <code className="tf-mono">@{editing.id}</code>. The id stays the same if you rename the agent.
        </p>
      ) : null}

      <Field
        id={fieldIds.name}
        label="Name"
        required
        error={errors.name}
        hint={
          editing ? undefined : (
            <>
              People will mention it as <code className="tf-mono">@{idPreview}</code> (the hub adds -2, -3 if that is taken). The
              id never changes after this.
            </>
          )
        }
      >
        {(a) => (
          <input
            {...a}
            className="tf-input"
            value={name}
            maxLength={200}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>

      {editing ? (
        <div className="tf-field">
          <span className="tf-label">Provider</span>
          <span>{providerLabel(editing.provider)}</span>
          <p className="tf-hint">The provider cannot be changed. Add a new agent to use a different one.</p>
        </div>
      ) : (
        <Field id={fieldIds.provider} label="Provider" required error={errors.provider}>
          {(a) => (
            <select {...a} className="tf-select" value={provider} onChange={(e) => setProvider(e.target.value as Provider)}>
              {PROVIDER_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}

      <Field
        id={fieldIds.model}
        label={
          <>
            Model <span className="tf-optional">(optional)</span>
          </>
        }
        hint="Leave blank to use the provider’s default model."
      >
        {(a) => (
          <input
            {...a}
            className="tf-input tf-mono"
            value={model}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setModel(e.target.value)}
          />
        )}
      </Field>

      <Field
        id={fieldIds.instructions}
        label={
          <>
            Instructions <span className="tf-optional">(optional)</span>
          </>
        }
        hint="The agent’s role, sent with every turn. For example: “You review code for security problems.”"
      >
        {(a) => (
          <textarea {...a} className="tf-textarea" value={instructions} onChange={(e) => setInstructions(e.target.value)} />
        )}
      </Field>

      {isBot && !webhookOpen ? (
        <div className="tf-field">
          <p className="tf-hint">
            Grok Bots also need the Grok Bot connection turned on. Use the Connect Grok Bot button on the Agents screen.
          </p>
          <button
            type="button"
            className="tf-linkbtn"
            aria-expanded={byHand}
            aria-controls={`${uid}-byhand`}
            onClick={() => setByHand((v) => !v)}
          >
            {byHand ? 'Hide set up by hand' : 'Set up by hand'}
          </button>
        </div>
      ) : null}
      {isBot ? (
        <fieldset className="tf-fieldset" id={`${uid}-byhand`} hidden={!byHand}>
          <legend className="tf-legend">Set up by hand: the bot’s webhook</legend>
          <p className="tf-hint">
            Create a webhook routine for the bot in Grok first, then paste its address and key here. Both are write-only: once
            saved they are never shown again.
          </p>
          <Field
            id={fieldIds.webhookUrl}
            label="Webhook address"
            required={!editing}
            error={errors.webhookUrl}
            hint={
              editing
                ? editing.webhookHost
                  ? `Currently set, on ${editing.webhookHost}. Leave blank to keep the current address.`
                  : 'No address is stored. Enter one to connect the bot.'
                : 'Starts with https://.'
            }
          >
            {(a) => (
              <input
                {...a}
                ref={urlRef}
                className="tf-input tf-mono"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                defaultValue=""
              />
            )}
          </Field>
          <Field
            id={fieldIds.webhookKey}
            label="Webhook key"
            required={!editing}
            error={errors.webhookKey}
            hint={
              editing
                ? editing.hasWebhookKey
                  ? 'A key is stored. Leave blank to keep the current key.'
                  : 'No key is stored, so the bot is unavailable. Enter one to connect it.'
                : 'Kept in Windows Credential Manager, never in a file.'
            }
          >
            {(a) => (
              <input
                {...a}
                ref={keyRef}
                className="tf-input tf-mono"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                defaultValue=""
              />
            )}
          </Field>
        </fieldset>
      ) : null}

      <FormError message={errors.form ?? null} />
      <div role="status" className={saved ? 'tf-note' : 'tf-sr-only'}>
        {saved ? (editing ? 'Saved.' : 'Agent added.') : ''}
      </div>

      <div className="tf-actions">
        {props.onCancel ? (
          <button type="button" className="tf-btn" onClick={props.onCancel} disabled={busy}>
            Cancel
          </button>
        ) : null}
        <button type="submit" className="tf-btn tf-btn-primary" disabled={busy}>
          {busy ? 'Saving…' : editing ? 'Save changes' : 'Add agent'}
        </button>
      </div>
    </form>
  );
}
