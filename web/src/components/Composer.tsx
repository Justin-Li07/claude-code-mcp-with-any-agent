import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../api/types';
import { findMentionQuery, insertMention, mentionOptions, type MentionQuery } from '../lib/mentions';
import { parseAfkCommand } from '../state/afk';
import { Avatar, StatusDot } from './AgentAvatar';
import type { MessageExtras } from '../features/feature';
import { useComposerExtras } from '../features/slots';
import { SafeName } from '../lib/safeText';

interface Props {
  agents: Agent[];
  disabled?: boolean;
  disabledReason?: string;
  placeholder?: string;
  running: boolean;
  /** Grok Bots whose reply is pending; stopping cannot cancel their cloud work. */
  waitingGrokBots: Agent[];
  /** extras: what a feature added, such as files. The text may then be empty. */
  onSend: (text: string, extras?: MessageExtras) => void;
  onStop: () => Promise<void> | void;
  /**
   * `/afk <goal>` opens the away mode dialog instead of sending. Resolves true if a session started,
   * and the text is then cleared. Without it, /afk is still never sent.
   */
  onAfkCommand?: (goal: string) => Promise<boolean> | boolean;
  /** Buttons that features add before Send. */
  buttons?: ReactNode;
}

export function Composer({ agents, disabled, disabledReason, placeholder, running, waitingGrokBots, onSend, onStop, onAfkCommand, buttons }: Props) {
  const [text, setText] = useState('');
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const [cmdNote, setCmdNote] = useState<string | null>(null);
  const listId = useId();
  const noteId = useId();
  const cmdId = useId();
  const command = parseAfkCommand(text);
  const extras = useComposerExtras();
  const addFiles = extras.part?.addFiles?.bind(extras.part);
  const canSend = !disabled && !extras.wait && (text.trim() !== '' || extras.count > 0);

  const options = useMemo(() => (query ? mentionOptions(agents, query.query) : []), [agents, query]);
  const open = query !== null && options.length > 0;

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 240) + 'px';
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text]);

  const refreshQuery = (value: string, caret: number) => {
    const q = findMentionQuery(value, caret);
    setQuery(q);
    if (!q || q.query !== query?.query) setActive(0);
  };

  const pick = (id: string) => {
    const el = ta.current;
    if (!query || !el) return;
    const caret = el.selectionStart ?? text.length;
    const next = insertMention(text, query, caret, id);
    pendingCaret.current = next.caret;
    setText(next.text);
    setQuery(null);
    el.focus();
  };

  const submit = () => {
    const t = text.trim();
    if (!canSend) return;
    const cmd = parseAfkCommand(t);
    if (cmd.kind !== 'none') {
      // Never posted as a message: /afk only opens the dialog.
      setQuery(null);
      if (cmd.kind === 'unknown') return setCmdNote('Unknown command, so nothing was sent. To start away mode, type /afk and a goal.');
      if (!onAfkCommand) return setCmdNote('Away mode cannot be started here, so nothing was sent.');
      setCmdNote(null);
      void Promise.resolve(onAfkCommand(cmd.goal)).then((started) => {
        if (started) setText('');
      });
      return;
    }
    setCmdNote(null);
    if (extras.part && extras.count > 0) onSend(t, extras.part.take());
    else onSend(t);
    setText('');
    setQuery(null);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((a) => (a + 1) % options.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((a) => (a - 1 + options.length) % options.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(options[Math.min(active, options.length - 1)].id);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setQuery(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const stop = async () => {
    setStopping(true);
    setStopError(null);
    try {
      await onStop();
    } catch (err) {
      setStopError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  const activeId = open ? `${listId}-${Math.min(active, options.length - 1)}` : undefined;

  return (
    <div className="composer-wrap">
      {running && waitingGrokBots.length > 0 && (
        <p className="composer-note" id={noteId}>
          Stop discards the reply from{' '}
          {waitingGrokBots.map((a, i) => (
            <span key={a.id}>
              {i > 0 && ', '}
              <SafeName text={a.name} />
            </span>
          ))}
          , but cannot cancel work already
          running in Grok&rsquo;s cloud.
        </p>
      )}
      {command.kind !== 'none' && !cmdNote && (
        <p className="composer-note composer-note-cmd" id={cmdId} aria-live="polite">
          {command.kind === 'afk'
            ? 'Enter opens the away mode dialog. Nothing is sent or started until you confirm there.'
            : 'This looks like a command. It will not be sent; did you mean /afk followed by a goal?'}
        </p>
      )}
      {cmdNote && (
        <p className="composer-note composer-note-error" role="alert">
          {cmdNote}
        </p>
      )}
      {stopError && (
        <p className="composer-note composer-note-error" role="alert">
          Could not stop: {stopError}
        </p>
      )}
      {extras.wait && (
        <p className="composer-note" role="status">
          {extras.wait}
        </p>
      )}
      <form
        className="composer"
        onDragOver={(e) => {
          if (addFiles && e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!addFiles || e.dataTransfer.files.length === 0) return;
          e.preventDefault();
          if (!disabled) addFiles([...e.dataTransfer.files]);
        }}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {open && (
          <ul className="mention-menu" role="listbox" id={listId} aria-label="Mention an agent">
            {options.map((o, i) => (
              <li
                key={o.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? 'active' : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o.id);
                }}
                onMouseEnter={() => setActive(i)}
              >
                {o.agent ? <Avatar name={o.agent.name} provider={o.agent.provider} size={22} /> : <span className="avatar avatar-all" aria-hidden="true">∗</span>}
                <span className="mention-label">
                  <SafeName text={o.label} />
                </span>
                <code className="mention-id">@{o.id}</code>
                {o.agent && <StatusDot agent={o.agent} />}
                <span className="mention-hint">{o.hint}</span>
              </li>
            ))}
          </ul>
        )}
        <label className="sr-only" htmlFor={`${listId}-input`}>
          Message
        </label>
        <textarea
          id={`${listId}-input`}
          ref={ta}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={disabled ? disabledReason : placeholder ?? 'Message the room. Type @ to mention an agent.'}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={activeId}
          aria-describedby={[running && waitingGrokBots.length > 0 ? noteId : '', command.kind !== 'none' && !cmdNote ? cmdId : ''].filter(Boolean).join(' ') || undefined}
          onChange={(e) => {
            setText(e.target.value);
            if (cmdNote) setCmdNote(null);
            refreshQuery(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onPaste={(e) => {
            if (!addFiles || e.clipboardData.files.length === 0) return;
            e.preventDefault();
            addFiles([...e.clipboardData.files]);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
              const el = e.currentTarget;
              refreshQuery(el.value, el.selectionStart ?? el.value.length);
            }
          }}
          onClick={(e) => refreshQuery(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
          onBlur={() => setQuery(null)}
        />
        <div className="composer-actions">
          {buttons}
          {running && (
            <button type="button" className="btn btn-stop" onClick={stop} disabled={stopping} aria-describedby={waitingGrokBots.length > 0 ? noteId : undefined}>
              <span className="stop-square" aria-hidden="true" />
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
          <button
            type="submit"
            className="btn btn-primary btn-send"
            disabled={!canSend}
            aria-label={command.kind === 'afk' ? 'Open the away mode dialog' : command.kind === 'unknown' ? 'Not sent: unknown command' : 'Send message'}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 12h13M12 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </form>
      <p className="composer-hint">
        <kbd>Enter</kbd> to send · <kbd>Shift</kbd>+<kbd>Enter</kbd> for a new line · <kbd>@</kbd> to mention
        {onAfkCommand && (
          <>
            {' '}
            · <kbd>/afk</kbd> goal to work while you are away
          </>
        )}
      </p>
    </div>
  );
}
