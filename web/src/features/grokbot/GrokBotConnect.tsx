import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { GrokBotConnection } from '../../api/types';
import { formatElapsed } from '../../lib/time';
import {
  copyAuthorization,
  copyText,
  type ClipboardLike,
  type ConnectionViewState,
  type CopyResult,
  type GrokConnectionController,
} from './connectionController';
import { errorHelp, looksLikeServerUrl, NGROK_LINKS, asksForTokenAgain, offerNgrokInstall, plainText } from './help';
import './grokbot.css';

/** The id of the part's heading, so other buttons (such as on a Grok Bot card) can bring it into view. */
export const GROKBOT_CONNECT_ID = 'grokbot-connect';

export interface GrokBotConnectProps {
  controller: GrokConnectionController;
  /** For tests: the clipboard and the clock. */
  clipboard?: ClipboardLike | null;
  now?: () => number;
}

const STATE_LABEL: Record<GrokBotConnection['state'], string> = {
  off: 'Off',
  starting: 'Turning on…',
  waiting: 'Waiting for Grok',
  connected: 'Connected',
  failed: 'Not working',
};

function useControllerState(c: GrokConnectionController): ConnectionViewState {
  return useSyncExternalStore(c.store.subscribe, c.store.get, c.store.get);
}

/** A clock that ticks every second while `on`. */
function useNow(on: boolean, now: () => number): number {
  const [t, setT] = useState(now);
  useEffect(() => {
    if (!on) return;
    setT(now());
    const id = setInterval(() => setT(now()), 1000);
    return () => clearInterval(id);
  }, [on, now]);
  return t;
}

export function whenText(iso: string, nowMs: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'at an unknown time';
  const mins = Math.floor((nowMs - d.getTime()) / 60_000);
  const at = d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (mins < 1) return `just now (${at})`;
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago (${at})`;
  return at;
}

/**
 * Connect Grok Bot: one button turns on the gateway and its ngrok tunnel, then the owner pastes
 * a few values into Grok. Self-contained: all state comes from its controller.
 */
export function GrokBotConnect(props: GrokBotConnectProps) {
  const { controller } = props;
  const now = props.now ?? Date.now;
  const s = useControllerState(controller);
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);

  const c = s.conn;
  const starting = c?.state === 'starting' || s.busy === 'on';
  const t = useNow(starting || c?.state === 'waiting' || c?.state === 'connected', now);
  const env = c?.setBy === 'environment';

  return (
    <section className="gc" aria-labelledby={GROKBOT_CONNECT_ID}>
      <header className="gc-head">
        <h3 className="gc-title" id={GROKBOT_CONNECT_ID} tabIndex={-1}>
          Grok Bot connection
        </h3>
        {c ? (
          <span className={`gc-pill gc-pill-${starting ? 'starting' : c.state}`}>
            <span className="gc-dot" aria-hidden="true" />
            {starting ? STATE_LABEL.starting : STATE_LABEL[c.state]}
          </span>
        ) : null}
      </header>

      {/* Live: announces each change of state to screen readers. */}
      <p className="tf-sr-only" role="status">
        {c ? `Grok Bot connection: ${starting ? STATE_LABEL.starting : STATE_LABEL[c.state]}` : ''}
      </p>

      {!c ? (
        s.loadError ? (
          <div className="gc-box gc-box-error" role="alert">
            <p className="gc-strong">The Grok Bot connection could not be checked.</p>
            <p>{s.loadError}</p>
            <div className="tf-actions gc-actions-start">
              <button type="button" className="tf-btn" onClick={() => void controller.refresh()}>
                Check again
              </button>
            </div>
          </div>
        ) : (
          <p className="gc-muted">Checking…</p>
        )
      ) : (
        <>
          {env ? <EnvironmentNote /> : null}
          {c.serverUrlChanged && c.serverUrl ? <UrlChanged conn={c} clipboard={props.clipboard} /> : null}
          {c.notice ? (
            <div className="gc-box gc-box-info">
              <p className="gc-strong">Note from the app</p>
              <p className="gc-wrap">{plainText(c.notice, 500)}</p>
            </div>
          ) : null}

          {starting ? (
            <Starting since={s.startingSince ?? t} nowMs={t} />
          ) : c.state === 'off' ? (
            <TurnOn s={s} controller={controller} />
          ) : c.state === 'failed' ? (
            <Failed conn={c} s={s} controller={controller} />
          ) : (
            <Live conn={c} nowMs={t} clipboard={props.clipboard} controller={controller} />
          )}

          {s.actionError && s.actionError.action !== 'on' && s.actionError.action !== 'ngrok-token' && s.actionError.action !== 'remove-ngrok-token' ? (
            <div className="gc-box gc-box-error" role="alert">
              <p>{s.actionError.message}</p>
              <div className="tf-actions gc-actions-start">
                <button
                  type="button"
                  className="tf-btn tf-btn-small"
                  onClick={() => {
                    controller.clearActionError();
                    void controller.refresh();
                  }}
                >
                  Try again
                </button>
              </div>
            </div>
          ) : null}

          {(c.state === 'waiting' || c.state === 'connected') && !starting ? <AutoStart s={s} controller={controller} /> : null}
          {(c.state === 'waiting' || c.state === 'connected') && !env ? <Manage s={s} controller={controller} /> : null}
          {!env && (c.hasNgrokToken || s.actionError?.action === 'remove-ngrok-token') ? <NgrokTokenSaved s={s} controller={controller} /> : null}
        </>
      )}
    </section>
  );
}

/** What turning it on opens, from the contract's "What the tunnel opens to the internet". */
export function WhatItOpens() {
  return (
    <div className="gc-opens">
      <p className="gc-strong">What this opens to the internet</p>
      <ul className="gc-list">
        <li>
          One web address, made with a free program called ngrok. It leads only to a small door for Grok Bots, never to the rest of
          this app.
        </li>
        <li>Every visit without the password is turned away. Only you can copy the password, from this page.</li>
        <li>
          A Grok Bot with the password can read the latest messages of the room it was asked to answer, and send one reply.
        </li>
        <li>
          Any of your Grok Bots can also look up rooms that have <strong>Recall</strong> on and a Grok Bot in them: the room names,
          their latest messages and notes.
        </li>
        <li>
          Grok Bots cannot see your files, project folders, settings, keys, approvals, tasks or anything else, and cannot use the
          rest of the app.
        </li>
      </ul>
    </div>
  );
}

function TurnOn({ s, controller }: { s: ConnectionViewState; controller: GrokConnectionController }) {
  const env = s.conn?.setBy === 'environment';
  return (
    <div className="gc-body">
      <p>
        Your Grok Bots run in xAI’s cloud. To read and answer your chats, they need a way to reach this app. This button makes one,
        and turns it on.
      </p>
      <WhatItOpens />
      <p className="gc-muted">
        It comes back by itself each time the app starts, unless you untick the box below. You can turn it off here at any time.
      </p>
      <AutoStart s={s} controller={controller} />
      <ConnectButton controller={controller} disabled={env || s.busy !== null} />
      {s.actionError?.action === 'on' ? <OnRequestError message={s.actionError.message} controller={controller} /> : null}
    </div>
  );
}

function ConnectButton({ controller, disabled, label = 'Connect Grok Bot' }: { controller: GrokConnectionController; disabled: boolean; label?: string }) {
  return (
    <div className="tf-actions gc-actions-start">
      <button type="button" className="tf-btn tf-btn-primary gc-big" disabled={disabled} onClick={() => void controller.turnOn()}>
        {label}
      </button>
    </div>
  );
}

function OnRequestError({ message, controller }: { message: string; controller: GrokConnectionController }) {
  return (
    <div className="gc-box gc-box-error" role="alert">
      <p>{message}</p>
      <div className="tf-actions gc-actions-start">
        <button type="button" className="tf-btn tf-btn-small" onClick={() => void controller.turnOn()}>
          Try again
        </button>
      </div>
    </div>
  );
}

function Starting({ since, nowMs }: { since: number; nowMs: number }) {
  const elapsed = Math.max(0, nowMs - since);
  const long = elapsed > 90_000;
  return (
    <div className="gc-body gc-starting">
      <div className="gc-progress-row">
        <span className="pulse-tiles" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <p className="gc-strong">Turning on the Grok Bot connection…</p>
      </div>
      <progress className="gc-progress" aria-label="Turning on" />
      <p>
        This can take about a minute. You can leave this page open and wait. <span className="gc-muted">({formatElapsed(elapsed)} so far)</span>
      </p>
      {long ? <p className="gc-muted">It is taking longer than usual. The app is still working on it; there is no need to press anything.</p> : null}
    </div>
  );
}

function Failed({ conn, s, controller }: { conn: GrokBotConnection; s: ConnectionViewState; controller: GrokConnectionController }) {
  const code = conn.error?.code ?? '';
  const help = errorHelp(code, conn.error?.message, { hasNgrokToken: conn.hasNgrokToken });
  const env = conn.setBy === 'environment';
  const details = plainText(conn.error?.message, help.hubWords ? 700 : 300);
  return (
    <div className="gc-body">
      <div className="gc-box gc-box-error" role="alert">
        <p className="gc-strong">{help.title}</p>
        {help.hubWords && details ? <p className="gc-wrap">{details}</p> : <p>{help.what}</p>}
        {help.showDetails && details ? (
          <p className="gc-details">
            <span className="gc-muted">Details: </span>
            <span className="gc-wrap">{details}</span>
          </p>
        ) : null}
        <p>
          <strong>What to do:</strong> {help.next}
        </p>
        {offerNgrokInstall(code, conn.error?.message) && !env ? <NgrokInstall /> : null}
        {code === 'ngrok_signed_out' && !env ? <NgrokTokenBox s={s} controller={controller} refused={help.hubWords === true && s.busy === null} /> : null}
        {asksForTokenAgain(code, conn.error?.message) && !env ? <NgrokTokenBox s={s} controller={controller} refused /> : null}
        {!env ? <AutoStart s={s} controller={controller} /> : null}
        <div className="tf-actions gc-actions-start">
          <button
            type="button"
            className="tf-btn tf-btn-primary"
            disabled={s.busy !== null}
            onClick={() => void (env ? controller.refresh() : controller.turnOn())}
          >
            {help.retry}
          </button>
        </div>
      </div>
      {s.actionError?.action === 'on' ? <OnRequestError message={s.actionError.message} controller={controller} /> : null}
      {!env ? (
        <details className="gc-more">
          <summary>What turning it on opens to the internet</summary>
          <WhatItOpens />
        </details>
      ) : null}
    </div>
  );
}

/** A link that looks like a button, opened in a new tab without telling the page where it came from. */
function OutLink({ href, children, primary }: { href: string; children: ReactNode; primary?: boolean }) {
  return (
    <a className={`tf-btn ${primary ? 'tf-btn-primary' : ''} gc-outlink`} href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="tf-sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** ngrok is missing: the install link from the contract. */
function NgrokInstall() {
  return (
    <div className="gc-ngrok">
      <div className="tf-actions gc-actions-start">
        <OutLink href={NGROK_LINKS.store} primary>
          Get ngrok from the Microsoft Store
        </OutLink>
      </div>
      <p className="gc-muted">
        It is free. Press <strong>Get</strong> or <strong>Install</strong> there, then come back and press Try again. You can also use{' '}
        <a href={NGROK_LINKS.download} target="_blank" rel="noopener noreferrer">
          ngrok’s own download page
          <span className="tf-sr-only"> (opens in a new tab)</span>
        </a>
        .
      </p>
    </div>
  );
}

/**
 * ngrok is signed out: one box for the owner's ngrok token. The token is treated like a password:
 * the box hides it, it is read only when Save is pressed, the box is cleared at once whether or not
 * saving works, and it is never put in React state, storage, the page, a log or an error.
 */
function NgrokTokenBox({ s, controller, refused }: { s: ConnectionViewState; controller: GrokConnectionController; refused: boolean }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [empty, setEmpty] = useState(false);
  const busy = s.busy !== null;
  const err = s.actionError?.action === 'ngrok-token' ? s.actionError.message : null;

  function save() {
    const el = input.current;
    if (!el || busy) return;
    let text: string | null = el.value;
    el.value = '';
    if (!text.trim()) {
      text = null;
      setEmpty(true);
      el.focus();
      return;
    }
    setEmpty(false);
    void controller.saveNgrokToken(text, true);
    text = null;
  }

  return (
    <form
      className="gc-token"
      aria-labelledby={`${id}-t`}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <p className="gc-strong" id={`${id}-t`}>
        {refused ? 'Paste your ngrok token again' : 'Sign in ngrok with your token'}
      </p>
      <ol className="gc-steps">
        <li>
          <div className="tf-actions gc-actions-start">
            <OutLink href={NGROK_LINKS.token}>Open the ngrok token page</OutLink>
          </div>
          <p className="gc-muted">The page may ask you to sign in to ngrok first. A free account is enough.</p>
        </li>
        <li>
          <label htmlFor={`${id}-in`}>Copy your token there (or the whole line it shows), then paste it here:</label>
          <div className="gc-token-row">
            <input
              ref={input}
              id={`${id}-in`}
              className="tf-input gc-token-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-describedby={`${id}-h ${id}-e`}
              aria-invalid={err || empty ? true : undefined}
              disabled={busy}
            />
            <button type="submit" className="tf-btn tf-btn-primary" disabled={busy}>
              {s.busy === 'ngrok-token' ? 'Saving…' : 'Save and try again'}
            </button>
          </div>
          <p className="gc-muted" id={`${id}-h`}>
            It stays hidden, and the box is emptied once you press Save. The app keeps the token in Windows Credential Manager and gives it
            only to ngrok.
          </p>
          <div id={`${id}-e`}>
            {err || empty ? (
              <p role="alert" className="gc-copy-failed">
                {err ?? 'Paste your token into the box first.'}
              </p>
            ) : null}
          </div>
        </li>
      </ol>
    </form>
  );
}

/** A token is saved: say so, with a confirmed way to remove it. */
function NgrokTokenSaved({ s, controller }: { s: ConnectionViewState; controller: GrokConnectionController }) {
  const [confirm, setConfirm] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const err = s.actionError?.action === 'remove-ngrok-token' ? s.actionError.message : null;
  const has = s.conn?.hasNgrokToken ?? false;
  return (
    <div className="gc-manage gc-token-saved">
      <p className="gc-strong">ngrok token</p>
      {has ? (
        <p>An ngrok token is saved in this app. The app uses it each time it starts ngrok.</p>
      ) : (
        <p>No ngrok token is saved in this app.</p>
      )}
      {confirm ? (
        <Confirm
          title="Remove the saved ngrok token?"
          confirmLabel="Remove token"
          busyLabel="Removing…"
          busy={s.busy === 'remove-ngrok-token'}
          onCancel={() => {
            setConfirm(false);
            setTimeout(() => btn.current?.focus(), 0);
          }}
          onConfirm={async () => {
            await controller.removeNgrokToken();
            setConfirm(false);
            setTimeout(() => btn.current?.focus() ?? document.getElementById(GROKBOT_CONNECT_ID)?.focus(), 0);
          }}
        >
          <p>
            The app deletes it from Windows Credential Manager. A connection that is on now keeps working. The next time the app starts
            ngrok, ngrok uses its own sign-in, and if it has none, this page asks for a token again.
          </p>
        </Confirm>
      ) : has ? (
        <div className="tf-actions gc-actions-start">
          <button ref={btn} type="button" className="tf-btn" disabled={s.busy !== null} onClick={() => setConfirm(true)}>
            Remove token
          </button>
        </div>
      ) : null}
      {err ? (
        <p role="alert" className="gc-copy-failed">
          {err}
        </p>
      ) : null}
    </div>
  );
}

function Live({
  conn,
  nowMs,
  clipboard,
  controller,
}: {
  conn: GrokBotConnection;
  nowMs: number;
  clipboard?: ClipboardLike | null;
  controller: GrokConnectionController;
}) {
  const connected = conn.state === 'connected';
  const steps = <Steps conn={conn} clipboard={clipboard} controller={controller} />;
  return (
    <div className="gc-body">
      {connected ? (
        <p className="gc-box gc-box-ok">
          <strong>Connected.</strong> A Grok Bot has reached this app. Your Grok Bots can now read and answer chats.
        </p>
      ) : (
        <p className="gc-box gc-box-info">
          <strong>Waiting for Grok.</strong> The connection is on. Now add it in Grok with the steps below. This changes to Connected
          once a Grok Bot first uses it.
        </p>
      )}
      <p className="gc-muted">
        {conn.lastConnectedAt ? `A Grok Bot last connected ${whenText(conn.lastConnectedAt, nowMs)}.` : 'No Grok Bot has connected yet.'}
      </p>
      {conn.tunnel === 'owner' ? (
        <p className="gc-muted">This uses an ngrok window you started yourself. Keep it open while you use Grok Bots.</p>
      ) : null}
      {connected ? (
        <details className="gc-more">
          <summary>Show the steps for Grok again</summary>
          {steps}
        </details>
      ) : (
        steps
      )}
      <details className="gc-more">
        <summary>What this opens to the internet</summary>
        <WhatItOpens />
      </details>
    </div>
  );
}

function Steps({ conn, clipboard, controller }: { conn: GrokBotConnection; clipboard?: ClipboardLike | null; controller: GrokConnectionController }) {
  const url = conn.serverUrl ?? '';
  const urlOk = looksLikeServerUrl(url);
  return (
    <div className="gc-steps-wrap">
      <p className="gc-strong">Add it in Grok, once</p>
      <ol className="gc-steps">
        <li>
          In Grok, open <Menu>Connect apps</Menu>.
        </li>
        <li>
          Choose <Menu>Add a custom connector</Menu>.
        </li>
        <li>
          <ValueRow label="Name" value="Agent hub" clipboard={clipboard} />
        </li>
        <li>
          For Type, choose <Menu>Remote HTTPS</Menu>.
        </li>
        <li>
          {urlOk ? (
            <ValueRow label="Server URL" value={url} clipboard={clipboard} mono />
          ) : (
            <p className="gc-box gc-box-error">
              The app did not report a usable Server URL. Turn the connection off and on again.
            </p>
          )}
        </li>
        <li>
          Add a header.
          <div className="gc-sub">
            <ValueRow label="Header name" value="Authorization" clipboard={clipboard} mono />
            <PasswordRow hasPassword={conn.hasPassword} clipboard={clipboard} controller={controller} />
          </div>
        </li>
        <li>
          Press <Menu>Add plugin</Menu>.
        </li>
      </ol>
      <p className="gc-muted">All your Grok Bots share this one connector, so you only add it once.</p>
    </div>
  );
}

function Menu({ children }: { children: ReactNode }) {
  return <strong className="gc-menu">{children}</strong>;
}

const COPY_TEXT: Record<'copied' | 'failed', string> = {
  copied: 'Copied.',
  failed: 'Copying did not work. Click on this page, then press Copy again.',
};

/** A value to paste into Grok, with a Copy button. Not for secrets. */
function ValueRow({
  label,
  value,
  clipboard,
  mono,
  hideLabel,
}: {
  label: string;
  value: string;
  clipboard?: ClipboardLike | null;
  mono?: boolean;
  hideLabel?: boolean;
}) {
  const id = useId();
  const [res, setRes] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => setRes(null), [value]);
  async function copy() {
    const ok = await copyText(value, clipboard === undefined ? undefined : clipboard);
    setRes(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    if (ok) timer.current = setTimeout(() => setRes(null), 4000);
  }
  return (
    <div className="gc-value">
      <span className={hideLabel ? 'tf-sr-only' : 'gc-value-label'} id={`${id}-l`}>
        {label}:
      </span>
      <code className={`gc-value-text ${mono ? '' : 'gc-plain'}`} aria-labelledby={`${id}-l`}>
        {value}
      </code>
      <button type="button" className="tf-btn tf-btn-small" onClick={() => void copy()} aria-label={`Copy ${label}`} aria-describedby={`${id}-r`}>
        {res === 'failed' ? 'Copy again' : 'Copy'}
      </button>
      <span id={`${id}-r`} role="status" className={res === 'failed' ? 'gc-copy-failed' : 'gc-copy-ok'}>
        {res ? COPY_TEXT[res] : ''}
      </span>
    </div>
  );
}

const PASSWORD_TEXT: Record<CopyResult, string> = {
  copied: 'Copied. Paste it as the header value in Grok. It is never shown here.',
  clipboard_failed: 'Copying did not work: the browser did not allow it. Click on this page, then press Copy again.',
  no_password: 'There is no password yet. Turn the connection on first.',
  fetch_failed: 'The password could not be fetched. Press Copy again. If it keeps failing, restart the app.',
};

/**
 * The Authorization value, always hidden. It is fetched only when Copy is pressed and goes straight
 * to the clipboard; only whether that worked is kept.
 */
function PasswordRow({
  hasPassword,
  clipboard,
  controller,
}: {
  hasPassword: boolean;
  clipboard?: ClipboardLike | null;
  controller: GrokConnectionController;
}) {
  const id = useId();
  const [res, setRes] = useState<CopyResult | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    if (busy) return;
    setBusy(true);
    const r = await copyAuthorization(controller.authorizationSource, clipboard === undefined ? undefined : clipboard);
    setBusy(false);
    setRes(r);
    clearTimeout(timer.current);
    if (r === 'copied') timer.current = setTimeout(() => setRes(null), 8000);
  }
  return (
    <div className="gc-value">
      <span className="gc-value-label" id={`${id}-l`}>
        Header value:
      </span>
      <span className="gc-value-text gc-hidden-value" aria-labelledby={`${id}-l`}>
        <span aria-hidden="true">••••••••••••</span>
        <span className="tf-sr-only">hidden</span>
      </span>
      <button
        type="button"
        className="tf-btn tf-btn-small"
        onClick={() => void copy()}
        disabled={busy || !hasPassword}
        aria-label="Copy header value"
        aria-describedby={`${id}-r ${id}-h`}
      >
        {busy ? 'Copying…' : res && res !== 'copied' ? 'Copy again' : 'Copy'}
      </button>
      <span id={`${id}-r`} role="status" className={res && res !== 'copied' ? 'gc-copy-failed' : 'gc-copy-ok'}>
        {res ? PASSWORD_TEXT[res] : ''}
      </span>
      <span id={`${id}-h`} className="gc-muted gc-full">
        This is the password. It stays hidden. Copy puts it on your clipboard, ready to paste.
      </span>
    </div>
  );
}

function UrlChanged({ conn, clipboard }: { conn: GrokBotConnection; clipboard?: ClipboardLike | null }) {
  return (
    <div className="gc-box gc-box-warn gc-changed" role="alert">
      <p className="gc-strong">The Server URL changed. Update it in Grok.</p>
      <p>Your Grok Bots cannot reach this app until you do.</p>
      <dl className="gc-urls">
        <div>
          <dt>Old address</dt>
          <dd>
            <code className="gc-wrap gc-old">{plainText(conn.previousServerUrl, 300) || 'Not known'}</code>
          </dd>
        </div>
        <div>
          <dt>New address</dt>
          <dd>
            {conn.serverUrl && looksLikeServerUrl(conn.serverUrl) ? (
              <ValueRow label="New Server URL" value={conn.serverUrl} clipboard={clipboard} mono hideLabel />
            ) : (
              <code className="gc-wrap">{plainText(conn.serverUrl, 300)}</code>
            )}
          </dd>
        </div>
      </dl>
      <p>
        In Grok, open <Menu>Connect apps</Menu>, open your <Menu>Agent hub</Menu> connector, and replace its Server URL with the new
        address. The password stays the same. This message goes away once a Grok Bot uses the new address.
      </p>
    </div>
  );
}

function EnvironmentNote() {
  return (
    <div className="gc-box gc-box-info">
      <p className="gc-strong">Managed outside the app</p>
      <p>
        This connection was set up outside the app, so it cannot be turned on or off, or given a new password, from here. Ask the person
        who set it up to change it.
      </p>
    </div>
  );
}

function AutoStart({ s, controller }: { s: ConnectionViewState; controller: GrokConnectionController }) {
  const id = useId();
  const c = s.conn!;
  const env = c.setBy === 'environment';
  const on = c.state === 'waiting' || c.state === 'connected';
  const checked = env ? false : on ? c.autoStart : s.autoStartChoice;
  return (
    <div className="gc-setting">
      <label className="tf-choice" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={env || s.busy !== null}
          aria-describedby={`${id}-h`}
          onChange={(e) => void controller.setAutoStart(e.target.checked)}
        />
        <span className="tf-choice-text">
          <span>Turn on by itself when the app starts</span>
          <span className="tf-hint" id={`${id}-h`}>
            {env
              ? 'Managed outside the app.'
              : 'Grok Bots can then reach the app again after a restart without you pressing anything. Turning the connection off also turns this off.'}
          </span>
        </span>
      </label>
    </div>
  );
}

function Manage({ s, controller }: { s: ConnectionViewState; controller: GrokConnectionController }) {
  const [confirm, setConfirm] = useState<'off' | 'new-password' | null>(null);
  const offRef = useRef<HTMLButtonElement>(null);
  const pwRef = useRef<HTMLButtonElement>(null);

  function close(which: 'off' | 'new-password') {
    setConfirm(null);
    setTimeout(() => (which === 'off' ? offRef : pwRef).current?.focus(), 0);
  }

  return (
    <div className="gc-manage">
      <p className="gc-strong">Turn off, or make a new password</p>
      {confirm === 'off' ? (
        <Confirm
          title="Turn off the Grok Bot connection?"
          confirmLabel="Turn off"
          busyLabel="Turning off…"
          busy={s.busy === 'off'}
          onCancel={() => close('off')}
          onConfirm={async () => {
            await controller.turnOff();
            setConfirm(null);
            // This part of the page goes away once off: put focus somewhere sensible.
            setTimeout(() => document.getElementById(GROKBOT_CONNECT_ID)?.focus(), 0);
          }}
        >
          <p>
            All your Grok Bots stop being able to reach this app, at once. They cannot read chats or reply until you turn it on again.
            A Grok Bot that is answering right now cannot send its reply.
          </p>
          <p>It will also not come back by itself when the app starts. The password and your setup in Grok are kept.</p>
        </Confirm>
      ) : confirm === 'new-password' ? (
        <Confirm
          title="Make a new password?"
          confirmLabel="New password"
          busyLabel="Making a new password…"
          busy={s.busy === 'new-password'}
          onCancel={() => close('new-password')}
          onConfirm={async () => {
            await controller.newPassword();
            setConfirm(null);
          }}
        >
          <p>
            The old password stops working at once. Every connector in Grok that uses it must then be updated: in Grok, open{' '}
            <Menu>Connect apps</Menu>, open the <Menu>Agent hub</Menu> connector, and paste the new header value. Until then, your Grok
            Bots cannot reach this app.
          </p>
        </Confirm>
      ) : (
        <div className="tf-actions gc-actions-start">
          <button ref={pwRef} id="grokbot-new-password" type="button" className="tf-btn" disabled={s.busy !== null} onClick={() => setConfirm('new-password')}>
            New password
          </button>
          <button ref={offRef} type="button" className="tf-btn tf-btn-danger" disabled={s.busy !== null} onClick={() => setConfirm('off')}>
            Turn off
          </button>
        </div>
      )}
      <p className="gc-muted">Turning off stops every Grok Bot from reaching this app. A new password means updating Grok too.</p>
    </div>
  );
}

function Confirm(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      className="tf-confirm"
      role="alertdialog"
      aria-labelledby={`${id}-t`}
      aria-describedby={`${id}-b`}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !props.busy) {
          e.stopPropagation();
          props.onCancel();
        }
      }}
    >
      <h4 className="tf-confirm-title" id={`${id}-t`}>
        {props.title}
      </h4>
      <div className="tf-confirm-body" id={`${id}-b`}>
        {props.children}
      </div>
      <div className="tf-actions">
        <button type="button" className="tf-btn" ref={cancelRef} onClick={props.onCancel} disabled={props.busy}>
          Cancel
        </button>
        <button type="button" className="tf-btn tf-btn-danger" onClick={() => void props.onConfirm()} disabled={props.busy}>
          {props.busy ? props.busyLabel : props.confirmLabel}
        </button>
      </div>
    </div>
  );
}
