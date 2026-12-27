import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Agent, Message } from '../../api/types';
import { Safe, SafeName } from '../../lib/safeText';
import { useStore } from '../../state/hooks';
import type { ActivityPart, Steps } from './activityStore';
import { isEndNote, STEP_LIMIT, summary } from './summary';
import type { Activity } from './types';

/** Steps shown while the agent works; the rest are behind the button, so the chat grows by a few lines at most. */
const LATEST = 3;

export function ActivityStrip({ part, message, agent }: { part: ActivityPart; message: Message; agent?: Agent }) {
  if (message.author.kind !== 'agent') return null;
  return <Strip part={part} message={message} agent={agent} />;
}

function Strip({ part, message, agent }: { part: ActivityPart; message: Message; agent?: Agent }) {
  const steps = useStore(part.steps(message.id));
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const near = useNearScreen(box);
  const id = useId();
  const live = message.status === 'streaming';

  useEffect(() => (near ? part.watch(message.id) : undefined), [near, part, message.id]);

  // A reply that has ended has no running steps. If one says so, its last event was missed: ask once.
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live && part.steps(message.id).get().some((a) => a.status === 'running')) part.refresh(message.id);
    wasLive.current = live;
  }, [live, part, message.id]);

  return (
    // The box is always there, with no height of its own, so the app can tell when it comes near the screen.
    // aria-live: the message list announces what is added to it, and must not read out every step.
    <div className="activity" ref={box} aria-live="off">
      {steps.length > 0 && (
        <>
          <button type="button" className="activity-toggle" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)}>
            <span className="chev" aria-hidden="true">
              {open ? '▾' : '▸'}
            </span>
            {live ? `Working: ${summary(steps)} so far` : summary(steps)}
          </button>
          {open ? (
            <AllSteps id={id} steps={steps} live={live} message={message} agent={agent} />
          ) : (
            live && (
              <ul className="activity-steps activity-latest" aria-label="Latest steps">
                {steps.slice(-LATEST).map((a, i, last) => (
                  <Step key={a.id} step={a} live note={isEndNote(steps.length - last.length + i)} />
                ))}
              </ul>
            )
          )}
        </>
      )}
    </div>
  );
}

function AllSteps({ id, steps, live, message, agent }: { id: string; steps: Steps; live: boolean; message: Message; agent?: Agent }) {
  const list = useRef<HTMLDivElement>(null);
  const atEnd = useRef(live);
  // Follow the newest step while the agent works, unless the owner scrolled up in this list.
  useLayoutEffect(() => {
    if (live && atEnd.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [steps, live]);
  return (
    <div className="activity-all" id={id}>
      <p className="activity-about">
        {agent?.provider === 'grokbot' ? (
          <>These are the steps this app saw. The bot&rsquo;s other steps happen in Grok&rsquo;s cloud, where this app cannot see them.</>
        ) : (
          <>
            This is <SafeName text={message.author.name} />&rsquo;s own report of what it did, not proof.
          </>
        )}
      </p>
      <div
        className="activity-scroll"
        ref={list}
        role="group"
        aria-label="All steps"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        <ol className="activity-steps">
          {steps.map((a, i) => (
            <Step key={a.id} step={a} live={live} full note={isEndNote(i)} />
          ))}
        </ol>
      </div>
    </div>
  );
}

const MARK: Record<Activity['status'], string> = { running: '•', done: '✓', failed: '✕', refused: '–' };

/** One step: the hub's words, then the agent's, always apart. `full` shows everything; otherwise it keeps to one line. */
const Step = memo(function Step({ step: a, live, full, note }: { step: Activity; live: boolean; full?: boolean; note?: boolean }) {
  // Still "running" after the reply ended: nobody reported how it went.
  const status = a.status === 'running' && !live ? 'unknown' : a.status;
  if (note)
    return (
      <li className="activity-step activity-end">
        <Safe text={a.label} />
      </li>
    );
  // A change names its files, so its detail would only repeat them.
  const showFiles = a.files.length > 0 && (full || a.detail === null || a.files.some((f) => f.path === a.detail));
  const showDetail = a.detail !== null && !(showFiles && a.files.some((f) => f.path === a.detail));
  const files = full ? a.files : a.files.slice(0, 1);
  return (
    <li className={`activity-step ${full ? '' : 'activity-line'}`} data-status={status}>
      <span className="activity-mark" aria-hidden="true">
        {status === 'unknown' ? '?' : MARK[status]}
      </span>
      <span className="activity-text">
        <span className="activity-label">
          <Safe text={a.label} />
        </span>
        {showDetail && (
          <>
            {' '}
            <code className="activity-detail">
              <Safe text={a.detail!} />
            </code>
          </>
        )}
        {showFiles &&
          files.map((f, i) => (
            <span key={i} className={full && a.files.length > 1 ? 'activity-file' : undefined}>
              {' '}
              <code className="activity-detail">
                <Safe text={f.path} />
              </code>
              {full && <span className="activity-change"> {f.change}</span>}
            </span>
          ))}
        {showFiles && !full && a.files.length > 1 && <span className="activity-change"> and {a.files.length - 1} more</span>}
      </span>
      {status === 'running' && <span className="sr-only">, running</span>}
      {status === 'failed' && <span className="badge badge-danger">Failed</span>}
      {status === 'refused' && <span className="badge badge-warn">Refused</span>}
      {status === 'unknown' && full && <span className="badge badge-muted">Not finished</span>}
    </li>
  );
});

/** What the agent is doing now, in its chip at the top of the room. */
export function WorkingOn({ part, message }: { part: ActivityPart; message: Message | null }) {
  return message ? <WorkingOnNow key={message.id} part={part} messageId={message.id} /> : null;
}

function WorkingOnNow({ part, messageId }: { part: ActivityPart; messageId: string }) {
  const steps = useStore(part.steps(messageId));
  useEffect(() => part.watch(messageId), [part, messageId]);
  const shown = steps.slice(0, STEP_LIMIT);
  // The newest step still running; between steps, the last one, so the line does not blink.
  let now: Activity | undefined = shown[shown.length - 1];
  for (let i = shown.length - 1; i >= 0; i--)
    if (shown[i].status === 'running') {
      now = shown[i];
      break;
    }
  if (!now) return null;
  const about = now.files[0]?.path ?? now.detail;
  return (
    <span className="activity-now">
      <Safe text={now.label} />
      {about && (
        <>
          {' '}
          <code>
            <Safe text={about} />
          </code>
        </>
      )}
      {now.files.length > 1 && ` and ${now.files.length - 1} more`}
    </span>
  );
}

/** True while the element is on the screen or a little way off it. */
function useNearScreen(ref: RefObject<HTMLElement>): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((seen) => setNear(seen[seen.length - 1].isIntersecting), { root: el.closest('.msg-scroll'), rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return near;
}
