import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Agent, Message } from '../api/types';
import type { PendingSend } from '../state/roomState';
import { MessageItem } from './MessageItem';
import { Markdown } from './Markdown';

interface Props {
  messages: Message[];
  pending: PendingSend[];
  agents: Record<string, Agent>;
  hasMore: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onRetry: (tempId: string) => void;
  onDiscard: (tempId: string) => void;
  empty: React.ReactNode;
}

function isNearEnd(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

export function MessageList({ messages, pending, agents, hasMore, loadingOlder, onLoadOlder, onRetry, onDiscard, empty }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  /** Stay at the newest message as things grow. */
  const stick = useRef(true);
  /** The last scrollTop seen or set, to tell the owner scrolling up from the list growing. */
  const lastScroll = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const prevFirst = useRef<string | undefined>(undefined);
  const prevHeight = useRef(0);
  const prevTop = useRef<number | null>(null);
  const list = useRef<HTMLOListElement>(null);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const near = isNearEnd(el);
    // Scroll events come a moment late. If the list grew meanwhile it is no longer near the end, but
    // only the owner moves it up.
    if (near) stick.current = true;
    else if (el.scrollTop < lastScroll.current) stick.current = false;
    lastScroll.current = el.scrollTop;
    setShowJump(!near && !stick.current);
  };

  // Keep the view pinned to the newest message while streaming, unless the user scrolled up.
  // When older messages are prepended, keep the reading position.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const first = messages[0]?.id;
    if (prevFirst.current && first !== prevFirst.current && prevHeight.current) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    prevFirst.current = first;
    prevHeight.current = el.scrollHeight;
    lastScroll.current = el.scrollTop;
  });

  useEffect(() => {
    stick.current = true;
  }, []);

  const isEmpty = messages.length === 0 && pending.length === 0;

  // Things inside a message (such as an agent's steps) and around the list (such as the header)
  // change size without this component rendering. Stay at the newest message, or, when the owner is
  // reading older ones, keep those lines where they are on the screen.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const settle = () => {
      const top = el.getBoundingClientRect().top;
      if (stick.current) el.scrollTop = el.scrollHeight;
      else if (prevTop.current !== null && top !== prevTop.current) el.scrollTop += top - prevTop.current;
      prevTop.current = top;
      prevHeight.current = el.scrollHeight;
      lastScroll.current = el.scrollTop;
      // Something opened or folded: we may have left the end, or be back at it.
      const near = isNearEnd(el);
      if (near) stick.current = true;
      setShowJump(!near);
    };
    const ro = new ResizeObserver(settle);
    ro.observe(el);
    if (list.current) ro.observe(list.current);
    return () => ro.disconnect();
  }, [isEmpty]);

  const jump = () => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScroll.current = el.scrollTop;
    stick.current = true;
    setShowJump(false);
  };

  return (
    <div
      className="msg-scroll"
      ref={ref}
      onScroll={onScroll}
      onClick={(e) => {
        // The owner opened something in a message, such as an agent's steps: it opens where it is.
        if ((e.target as Element).closest('[aria-expanded]')) stick.current = false;
      }}
    >
      {hasMore && (
        <div className="load-older">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onLoadOlder} disabled={loadingOlder}>
            {loadingOlder ? 'Loading…' : 'Load earlier messages'}
          </button>
        </div>
      )}
      {isEmpty ? (
        <div className="msg-empty">{empty}</div>
      ) : (
        <ol className="msg-list" ref={list} aria-label="Messages" aria-live="polite" aria-relevant="additions">
          {messages.map((m) => (
            <MessageItem key={m.id} message={m} agent={m.author.id ? agents[m.author.id] : undefined} />
          ))}
          {pending.map((p) => (
            <li key={p.tempId} className="msg msg-user msg-pending" data-state={p.state}>
              <div className="msg-main">
                <div className="msg-head">
                  <span className="msg-author">You</span>
                  <span className="msg-time">{p.state === 'sending' ? 'Sending…' : 'Not sent'}</span>
                </div>
                <div className="msg-body">
                  <Markdown text={p.text} />
                  {!!p.extras?.fileIds?.length && (
                    <p className="msg-note">{p.extras.fileIds.length === 1 ? 'With 1 file' : `With ${p.extras.fileIds.length} files`}</p>
                  )}
                  {p.state === 'error' && (
                    <div className="msg-error" role="alert">
                      <span>{p.error}</span>
                      <span className="msg-error-actions">
                        <button type="button" className="btn btn-sm" onClick={() => onRetry(p.tempId)}>
                          Retry
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onDiscard(p.tempId)}>
                          Discard
                        </button>
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
      {showJump && (
        <button type="button" className="jump-latest btn btn-sm" onClick={jump}>
          ↓ Latest
        </button>
      )}
    </div>
  );
}
