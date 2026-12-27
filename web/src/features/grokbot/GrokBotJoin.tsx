import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { PendingGrokBot, Room } from '../../api/types';
import type { ClipboardLike } from './connectionController';
import { plainText } from './help';
import { SafeName, isolateName } from '../../lib/safeText';
import { missingText, type GrokPairingController, type PairingViewState } from './pairingController';
import './grokbot.css';

export interface GrokBotJoinProps {
  pairing: GrokPairingController;
  /** Ordinary rooms, to offer one after Allow. */
  rooms?: Room[];
  /** Adds the new bot to a room. Without it, no room is offered. */
  onAddToRoom?: (roomId: string, agentId: string) => Promise<unknown>;
  /** Only the bots asking to join and the ones just added (for the Agents screen when Add is closed). */
  pendingOnly?: boolean;
  clipboard?: ClipboardLike | null;
  now?: () => number;
}

function usePairing(c: GrokPairingController): PairingViewState {
  return useSyncExternalStore(c.store.subscribe, c.store.get, c.store.get);
}

function useTick(on: boolean, now: () => number): number {
  const [t, setT] = useState(now);
  useEffect(() => {
    if (!on) return;
    setT(now());
    const id = setInterval(() => setT(now()), 1000);
    return () => clearInterval(id);
  }, [on, now]);
  return t;
}

/** "9:05" */
export function timeLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const ENDED_TEXT: Record<NonNullable<PairingViewState['ended']>, string> = {
  used: 'A bot used that message and is asking to join, below. Each message adds one bot; for another bot, press Add Grok Bot again.',
  expired: 'That message has run out: it works only for 10 minutes. Press Get a new message, and send the new one to your bot.',
  closed:
    'That message no longer works. It was closed, or a wrong code was tried too many times. Press Get a new message, and send the new one to your bot.',
  restart: 'The app restarted, so that message no longer works. Press Get a new message, and send the new one to your bot.',
};

/**
 * Adding a Grok Bot by one message (contract v1.22): Add Grok Bot copies a message for the bot, the
 * bot asks to join, and the owner pastes its webhook from Grok into one box and presses Allow.
 */
export function GrokBotJoin(props: GrokBotJoinProps) {
  const { pairing } = props;
  const now = props.now ?? Date.now;
  const s = usePairing(pairing);
  useEffect(() => {
    pairing.start();
    return () => pairing.stop();
  }, [pairing]);

  const open = !!s.invite?.open;
  const t = useTick(open, now);
  const expiresMs = s.invite?.expiresAt ? new Date(s.invite.expiresAt).getTime() - t : 0;
  const busy = s.phase !== 'idle';
  const showWindow = !props.pendingOnly;
  const hasMessage = open && !!s.message;

  if (props.pendingOnly && s.pending.length === 0 && s.added.length === 0 && !s.dropped) return null;

  return (
    <div className="gj">
      {showWindow ? (
        <div className="gj-window">
          {!hasMessage ? (
            <p>
              Press <strong>Add Grok Bot</strong>. The app copies a short message. Paste it to your bot in a chat in Grok, and the bot
              asks to join here. Your bot needs the <strong>Agent hub</strong> connector in Grok first; the Grok Bot connection part
              shows how, once. Bots waiting to join are dropped if the app restarts.
            </p>
          ) : null}
          <div className="tf-actions gc-actions-start">
            <button type="button" className={`tf-btn ${hasMessage ? '' : 'tf-btn-primary'}`} disabled={busy} onClick={() => void pairing.addGrokBot(props.clipboard)}>
              {s.phase === 'connecting'
                ? 'Turning on the connection…'
                : s.phase === 'opening'
                  ? 'Getting a message…'
                  : hasMessage || s.ended === 'expired' || s.ended === 'closed' || s.ended === 'restart'
                    ? 'Get a new message'
                    : 'Add Grok Bot'}
            </button>
            {hasMessage ? (
              <button type="button" className="tf-linkbtn" onClick={() => void pairing.closeWindow()}>
                Stop waiting
              </button>
            ) : null}
          </div>
          {s.phase === 'connecting' ? (
            <p className="gc-muted" role="status">
              Turning on the Grok Bot connection first. This can take about a minute.
            </p>
          ) : null}
          {s.openError ? (
            <p className="gc-box gc-box-error" role="alert">
              {s.openError}
            </p>
          ) : null}
          {hasMessage ? <MessageBox s={s} pairing={pairing} clipboard={props.clipboard} left={expiresMs} /> : null}
          {!hasMessage && s.ended ? (
            <p className={`gc-box ${s.ended === 'used' ? 'gc-box-info' : 'gc-box-warn'}`} role="status">
              {ENDED_TEXT[s.ended]}
            </p>
          ) : null}
          {s.loadError ? (
            <p className="gc-box gc-box-error" role="alert">
              Bots asking to join could not be checked. {s.loadError}{' '}
              <button type="button" className="tf-linkbtn" onClick={() => void pairing.refresh()}>
                Check again
              </button>
            </p>
          ) : null}
        </div>
      ) : null}

      {s.dropped ? (
        <div className="gc-box gc-box-warn gj-note" role="status">
          <p>{s.dropped}</p>
          <button type="button" className="tf-linkbtn" onClick={() => pairing.dismissDropped()}>
            OK
          </button>
        </div>
      ) : null}

      {s.pending.length ? (
        <ul className="gj-list" aria-label="Grok Bots asking to join">
          {s.pending.map((p) => (
            <PendingRow key={p.id} p={p} s={s} pairing={pairing} />
          ))}
        </ul>
      ) : null}

      {s.added.map((a) => (
        <Added key={a.id} agent={a} rooms={props.rooms} onAddToRoom={props.onAddToRoom} onDone={() => pairing.dismissAdded(a.id)} />
      ))}
    </div>
  );
}

function MessageBox({ s, pairing, clipboard, left }: { s: PairingViewState; pairing: GrokPairingController; clipboard?: ClipboardLike | null; left: number }) {
  const id = useId();
  const [show, setShow] = useState(false);
  const failed = s.copied === 'failed';
  return (
    <div className="gc-box gc-box-info gj-message">
      {s.copied === 'copied' ? (
        <p className="gc-strong" role="status">
          Message copied. Paste it to your bot in a chat in Grok.
        </p>
      ) : failed ? (
        <p className="gc-strong" role="alert">
          The browser did not allow copying. Copy the message below yourself, then paste it to your bot in a chat in Grok.
        </p>
      ) : (
        <p className="gc-strong">Copying the message…</p>
      )}
      <p>
        It works once, for one bot, for <span className="gj-time">{timeLeft(left)}</span> more. It holds no password. When the bot has
        read it, it asks to join, and you will see it here.
      </p>
      {failed || show ? (
        <>
          <label className="tf-sr-only" htmlFor={`${id}-m`}>
            Message for your bot
          </label>
          <textarea id={`${id}-m`} className="gj-text" readOnly value={s.message ?? ''} rows={8} onFocus={(e) => e.currentTarget.select()} />
        </>
      ) : null}
      <div className="tf-actions gc-actions-start">
        <button type="button" className="tf-btn tf-btn-small" onClick={() => void pairing.copyAgain(clipboard)}>
          {failed ? 'Try copying again' : 'Copy again'}
        </button>
        {!failed ? (
          <button type="button" className="tf-linkbtn" aria-expanded={show} onClick={() => setShow(!show)}>
            {show ? 'Hide the message' : 'Show the message'}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function needText(p: PendingGrokBot): string {
  if (p.missing.length === 0) return 'Everything needed is here. Press Allow to add it as a Grok Bot.';
  const where = 'In Grok, open the routine this bot made, go to its Webhook section, and use the copy buttons there.';
  if (p.missing.length === 2)
    return `Still needed: ${missingText(p.missing)}. ${where} Paste the POST to address and the key (or the header) here: two pastes, one after the other, or both at once.`;
  if (p.missing[0] === 'url') return `Still needed: ${missingText(p.missing)}. ${where} Use the button beside POST to.`;
  return `Still needed: ${missingText(p.missing)}. ${where} Use the button beside key, or the one beside header.`;
}

/**
 * One bot asking to join. Its name is text the bot wrote, shown as plain text. The one box sends
 * what is pasted at once and is emptied whether or not it worked; the text is never kept or shown.
 */
function PendingRow({ p, s, pairing }: { p: PendingGrokBot; s: PairingViewState; pairing: GrokPairingController }) {
  const id = useId();
  const box = useRef<HTMLInputElement>(null);
  const busy = s.rowBusy[p.id];
  const name = p.name.trim() ? <SafeName text={p.name} /> : 'A Grok Bot';
  const ready = p.missing.length === 0;

  function send(text: string | null) {
    const el = box.current;
    if (el) el.value = '';
    if (!text || !text.trim()) {
      el?.focus();
      return;
    }
    void pairing.paste(p.id, text).then(() => box.current?.focus());
    text = null;
  }

  return (
    <li className="gj-row" aria-labelledby={`${id}-n`}>
      <p className="gj-title" id={`${id}-n`}>
        <span className="gj-name">{name}</span> <span className="gj-asks">asks to join</span>
      </p>
      <p className="gc-muted">
        The name was written by the bot.{p.webhookHost ? <> Its webhook is on <span className="gc-wrap">{plainText(p.webhookHost, 120)}</span>.</> : null}
      </p>
      <p id={`${id}-need`}>{needText(p)}</p>
      {!ready ? (
        <form
          className="gc-token"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            send(box.current?.value ?? null);
          }}
        >
          <label htmlFor={`${id}-in`}>Paste here</label>
          <div className="gc-token-row">
            <input
              ref={box}
              id={`${id}-in`}
              className="gc-token-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-describedby={`${id}-need ${id}-h ${id}-r`}
              disabled={!!busy}
              onPaste={(e) => {
                // Sent at once, never shown in the box.
                e.preventDefault();
                send(e.clipboardData.getData('text'));
              }}
            />
            <button type="submit" className="tf-btn" disabled={!!busy}>
              {busy === 'paste' ? 'Sending…' : 'Send'}
            </button>
          </div>
          <p className="gc-muted" id={`${id}-h`}>
            What you paste is sent at once and never shown again. The key is kept safe, and the bot is not called until you press Allow.
          </p>
        </form>
      ) : null}
      <div id={`${id}-r`}>
        {s.rowError[p.id] ? (
          <p className="gc-copy-failed" role="alert">
            {s.rowError[p.id]}
          </p>
        ) : s.rowDone[p.id] ? (
          <p className="gc-copy-ok" role="status">
            {s.rowDone[p.id]}
          </p>
        ) : null}
      </div>
      <div className="tf-actions gc-actions-start">
        <button
          type="button"
          className="tf-btn tf-btn-primary"
          disabled={!!busy || !ready}
          aria-describedby={`${id}-need`}
          onClick={() => void pairing.allow(p.id)}
        >
          {busy === 'allow' ? 'Allowing…' : 'Allow'}
        </button>
        <button type="button" className="tf-btn" disabled={!!busy} onClick={() => void pairing.refuse(p.id)}>
          {busy === 'refuse' ? 'Turning away…' : 'No thanks'}
        </button>
      </div>
    </li>
  );
}

/** After Allow: it is in no room yet; offer one. */
function Added({
  agent,
  rooms,
  onAddToRoom,
  onDone,
}: {
  agent: { id: string; name: string };
  rooms?: Room[];
  onAddToRoom?: (roomId: string, agentId: string) => Promise<unknown>;
  onDone: () => void;
}) {
  const id = useId();
  const ordinary = (rooms ?? []).filter((r) => r.team === null && !r.agentIds.includes(agent.id));
  const [roomId, setRoomId] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const name = <SafeName text={agent.name} />;

  async function add() {
    const room = ordinary.find((r) => r.id === roomId);
    if (!room || !onAddToRoom || busy) return;
    setBusy(true);
    setMsg(null);
    try {
      await onAddToRoom(room.id, agent.id);
      setMsg({ ok: true, text: `Added to “${isolateName(room.name)}”. It answers there when someone mentions @${agent.id}.` });
      setRoomId('');
    } catch {
      setMsg({ ok: false, text: 'It could not be added to that room. Try again, or add it from the room’s settings.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gc-box gc-box-ok gj-added" tabIndex={-1} ref={ref} aria-labelledby={`${id}-t`}>
      <p className="gc-strong" id={`${id}-t`} role="status">
        “{name}” was added as a Grok Bot (@{agent.id}). It is in no room yet.
      </p>
      {onAddToRoom && ordinary.length ? (
        <div className="gj-room">
          <label htmlFor={`${id}-r`}>Add it to a room:</label>
          <select id={`${id}-r`} className="gc-token-input gj-select" value={roomId} onChange={(e) => setRoomId(e.target.value)} disabled={busy}>
            <option value="">Choose a room</option>
            {ordinary.map((r) => (
              <option key={r.id} value={r.id}>
                {isolateName(r.name)}
              </option>
            ))}
          </select>
          <button type="button" className="tf-btn" disabled={!roomId || busy} onClick={() => void add()}>
            {busy ? 'Adding…' : 'Add to room'}
          </button>
        </div>
      ) : (
        <p>Add it to a room from that room’s settings.</p>
      )}
      {msg ? (
        <p className={msg.ok ? 'gc-copy-ok' : 'gc-copy-failed'} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </p>
      ) : null}
      <div className="tf-actions gc-actions-start">
        <button type="button" className="tf-linkbtn" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}
