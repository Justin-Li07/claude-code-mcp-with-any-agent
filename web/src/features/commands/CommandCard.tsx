import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { Agent } from '../../api/types';
import { isolateName, Safe, SafeName } from '../../lib/safeText';
import { useNow } from '../afk/parts';
import { NOTE_MAX, signature, timeIsUp, type CommandHub, type Entry } from './commandHub';
import { commandFacts, CommandText } from './CommandText';
import type { Decision } from './types';
import { useGuard } from './useGuard';
import { useOutOfView } from './useOutOfView';
import { timeLeft, warningText } from './words';

/** An Allow is sent only after this long without a second click, so a double click allows nothing. */
export const DOUBLE_CLICK_MS = 500;

type Allow = Exclude<Decision, 'deny'>;
type Hint = 'early' | 'double' | 'enter' | 'back' | null;

const HINT: Record<Exclude<Hint, null>, string> = {
  early: 'That press did not count, because this card had just appeared, changed or moved, or this window had just come to the front. Check the command, then press again.',
  double: 'A double click does not count, so nothing was sent. Press once.',
  back: 'Taken back. Nothing was sent.',
  enter: 'Enter never allows a command. To press this button from the keyboard, use the space bar.',
};

/** One waiting command. Everything in it that an agent wrote stands in a marked box, apart from the app's own words. */
export function CommandCard({ entry, agent, hub }: { entry: Entry; agent: Agent | undefined; hub: CommandHub }) {
  const r = entry.request;
  const shown = signature(r);
  const name = agent?.name || r.agentId || 'An agent';
  const now = useNow(1000);
  const left = Date.parse(r.expiresAt) - now;
  const over = timeIsUp(r, now);
  const facts = commandFacts(r.command);
  const app = r.kind === 'app';
  const runsFiles = r.warnings.includes('runs_project_file');

  const uid = useId();
  const root = useRef<HTMLElement>(null);
  const box = useRef<HTMLPreElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const guard = useGuard(buttons, `${shown}|${entry.sending ?? ''}|${entry.error ?? ''}`);
  const view = useOutOfView(box, footer, shown);
  const [note, setNote] = useState(() => hub.drafts.get(r.id) ?? '');
  const [hint, setHint] = useState<Hint>(null);
  /** An Allow that waits for a possible second click. */
  const [held, setHeld] = useState<{ decision: Allow; shown: string } | null>(null);
  /** The button the pointer went down on, if that press could count. */
  const pressed = useRef<{ decision: Decision; shown: string } | null>(null);
  const latest = useRef({ note, shown });
  latest.current = { note, shown };

  const busy = entry.sending !== null || held !== null;
  const off = over || busy;

  const cancelHeld = useCallback(
    (why: Hint) => {
      setHeld(null);
      setHint(why);
      guard.restart();
    },
    [guard.restart],
  );

  useEffect(() => {
    if (!held) return;
    const t = setTimeout(() => {
      setHeld(null);
      // Checked again inside: still waiting, still the same text, still in time.
      void hub.decide(r.id, held.decision, latest.current.note, held.shown);
    }, DOUBLE_CLICK_MS);
    // The second click may land anywhere, and Escape takes an answer back.
    const second = (e: Event) => {
      if ((e as globalThis.MouseEvent).detail > 1) cancelHeld('double');
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') cancelHeld('back');
    };
    document.addEventListener('mousedown', second, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', second, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [held, hub, r.id, cancelHeld]);

  // The card changed while an Allow waited: that Allow was for something else.
  useEffect(() => {
    if (held && held.shown !== shown) cancelHeld('early');
  }, [held, shown, cancelHeld]);

  // Past its time with no word from the hub: ask, in case the event was missed.
  useEffect(() => {
    if (!over) return;
    const t = setTimeout(() => void hub.refresh(), 3000);
    return () => clearTimeout(t);
  }, [over, hub]);

  // The card goes when the request is settled. If the owner was in it, its result takes the focus over.
  useLayoutEffect(() => {
    const el = root.current;
    return () => {
      if (!el?.contains(document.activeElement)) return;
      hub.focusResult = r.id;
      queueMicrotask(() => (hub.focusResult = null));
    };
  }, [hub, r.id]);

  const press = (decision: Decision, e: MouseEvent<HTMLButtonElement>) => {
    const by = e.detail === 0 ? 'keyboard' : 'pointer';
    const down = pressed.current;
    pressed.current = null;
    if (over || entry.sending) return;
    if (held) {
      // A second press while the first one waits, by any means.
      if (decision !== 'deny') return cancelHeld('double');
      setHeld(null);
      setHint(null);
      void hub.decide(r.id, 'deny', note, shown);
      return;
    }
    if (decision !== 'deny' && e.detail > 1) return setHint('double');
    if (!guard.open(by) || (by === 'pointer' && (down?.decision !== decision || down.shown !== shown))) return setHint('early');
    setHint(null);
    if (decision === 'deny') void hub.decide(r.id, 'deny', note, shown);
    else setHeld({ decision, shown });
  };

  const button = (decision: Decision, label: string, describedBy: string) => (
    <button
      type="button"
      className="btn cmd-btn"
      // Not `disabled`: a button that is off must still catch the second click of a double click.
      aria-disabled={off || !guard.ready || undefined}
      aria-describedby={describedBy}
      onPointerDown={() => {
        pressed.current = guard.open('pointer') ? { decision, shown } : null;
      }}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key !== 'Enter' || decision === 'deny') return;
        e.preventDefault();
        setHint('enter');
      }}
      onClick={(e) => press(decision, e)}
    >
      {label}
    </button>
  );

  /** The buttons lie over the bottom of the card, and the browser takes a field behind them for visible: scroll the note clear of them. */
  const uncover = useCallback(() => {
    requestAnimationFrame(() => {
      const el = noteBox.current;
      const slot = el?.closest('.slot-above');
      if (!el || !slot || !footer.current || document.activeElement !== el) return;
      const covered = el.getBoundingClientRect().bottom - footer.current.getBoundingClientRect().top;
      if (covered > -4) slot.scrollTop += covered + 4;
    });
  }, []);
  // The line about the rest of the command makes the buttons' part taller.
  useEffect(uncover, [uncover, view]);

  const showMore = () => {
    const el = box.current;
    if (!el) return;
    const slot = el.closest('.slot-above');
    if (slot) slot.scrollTop += el.getBoundingClientRect().top - slot.getBoundingClientRect().top;
    if (view.below) el.scrollTop += el.clientHeight * 0.8;
    else el.scrollTop = 0;
  };

  const moreId = `${uid}-more`;
  const reachId = `${uid}-reach`;
  const roomId = `${uid}-room`;
  const filesId = `${uid}-files`;
  const status = over
    ? 'The time is up. Waiting for Tessera to confirm that it ended.'
    : held || (entry.sending && entry.sending !== 'deny')
      ? 'Sending your answer… The command is not allowed yet.'
      : entry.sending
        ? 'Sending your answer…'
        : hint
          ? HINT[hint]
          : '';

  return (
    <section ref={root} className="cmd-card" aria-labelledby={`${uid}-title`} data-testid="command-card">
      <header className="cmd-head">
        <h3 id={`${uid}-title`} className="cmd-title">
          <SafeName text={name} /> wants to {app ? 'use one of your connected apps' : 'run a command'}
        </h3>
        {!Number.isNaN(left) && !over && (
          <span className={`cmd-left ${left < 60_000 ? 'cmd-left-soon' : ''}`} role="timer" aria-live="off">
            {timeLeft(left)} left
          </span>
        )}
      </header>

      <p className="cmd-note">
        <SafeName text={name} /> waits, and this room stays busy, until you answer or press Stop.
      </p>
      <p className="cmd-label" id={`${uid}-cmd`}>
        {app ? 'Exactly what it wants to do' : 'The exact command'}
        <span className="muted">
          {' '}
          · {facts.characters.toLocaleString()} {facts.characters === 1 ? 'character' : 'characters'}
          {facts.lines > 1 && `, ${facts.lines.toLocaleString()} lines`}
        </span>
      </p>
      <CommandText boxRef={box} command={r.command} label={`${app ? 'The exact request' : 'The exact command'}, written by ${isolateName(name)}`} />
      {facts.lines > 1 && <p className="cmd-note">It has {facts.lines.toLocaleString()} lines. Each line can be a command of its own. ↵ marks where a line ends.</p>}
      {facts.hidden > 0 && (
        <p className="cmd-note cmd-note-warn">
          It contains {facts.hidden.toLocaleString()} hidden or unusual {facts.hidden === 1 ? 'character' : 'characters'}, shown as [U+…]. They can make a command look like something else.
        </p>
      )}
      {facts.gap && <p className="cmd-note cmd-note-warn">It contains a long run of spaces. There may be more after them.</p>}

      <dl className="cmd-facts">
        <div>
          <dt>Asked by</dt>
          <dd>
            <SafeName text={name} />{' '}
            <code>
              @<Safe text={r.agentId} />
            </code>
          </dd>
        </div>
        <div>
          <dt>In folder</dt>
          <dd>
            <code>{r.cwd ? <Safe text={r.cwd} /> : 'not given'}</code>
          </dd>
        </div>
      </dl>

      {r.warnings.length > 0 && (
        <ul className="cmd-warnings" aria-label="Warnings from Tessera">
          {r.warnings.map((w, i) => (
            <li key={i}>{warningText(w)}</li>
          ))}
        </ul>
      )}
      <p className="cmd-reach" id={reachId}>
        If you allow it, it runs with your own account and can reach your whole computer, not only this folder. Warnings come from simple checks:{' '}
        <strong>no warning does not mean it is safe.</strong>
      </p>

      {r.why && (
        <div className="cmd-why" role="group" aria-label={`Written by ${isolateName(name)}`}>
          <p className="cmd-why-label">
            Why, in the words of <SafeName text={name} />. Not checked by Tessera.
          </p>
          <p className="cmd-why-text">
            <Safe text={r.why} multiline />
          </p>
        </div>
      )}

      <p className="cmd-note" id={roomId}>
        <strong>Allow this exact command in this room</strong> covers only this exact text, in this folder, from <SafeName text={name} />. It ends when Tessera
        restarts, and never applies in away mode.
        {runsFiles && ' The text stays the same, but the files it runs may not: it may then run whatever is written in them later, without asking you.'}
      </p>

      <label className="cmd-label" htmlFor={`${uid}-note`}>
        Note to the agent <span className="muted">(optional, sent with your answer)</span>
      </label>
      <textarea
        ref={noteBox}
        id={`${uid}-note`}
        onFocus={uncover}
        className="textarea cmd-note-box"
        rows={1}
        maxLength={NOTE_MAX}
        aria-describedby={`${uid}-note-left`}
        value={note}
        readOnly={busy}
        onChange={(e) => {
          setNote(e.target.value);
          hub.drafts.set(r.id, e.target.value);
          uncover();
        }}
      />

      <p className="cmd-note" id={`${uid}-note-left`}>
        {note.length > NOTE_MAX - 150 && `${NOTE_MAX - note.length} of ${NOTE_MAX.toLocaleString('en')} characters left`}
      </p>

      <div className="cmd-footer" ref={footer}>
        <div id={moreId}>
          {(view.above || view.below) && (
            <p className="cmd-more">
              <span>
                <strong>Not the whole command.</strong> There is more {view.above && view.below ? 'above and below' : view.above ? 'above' : 'below'}.
              </span>
              <button type="button" className="btn btn-sm" onClick={showMore}>
                {view.below ? 'Show more' : 'To the start'}
              </button>
            </p>
          )}
        </div>
        {runsFiles && (
          <p className="cmd-note cmd-note-warn" id={filesId}>
            It may run files that <SafeName text={name} /> can change later.
          </p>
        )}
        {entry.error && (
          <p className="error-text cmd-error" role="alert">
            {entry.error}
          </p>
        )}
        <p className="cmd-status" role="status">
          {status}
        </p>
        <div className="cmd-actions" ref={buttons}>
          {button('allow_once', 'Allow once', `${moreId} ${reachId}${runsFiles ? ` ${filesId}` : ''}`)}
          {button('deny', 'No', moreId)}
          {button('allow_room', 'Allow this exact command in this room', `${moreId} ${reachId} ${roomId}${runsFiles ? ` ${filesId}` : ''}`)}
        </div>
      </div>
    </section>
  );
}
