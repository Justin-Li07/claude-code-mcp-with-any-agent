import { useEffect, useRef, useState } from 'react';
import type { Notice } from '../../api/types';
import { Modal } from '../../components/Modal';
import { SystemText } from '../../components/SystemText';
import { NotificationSettings } from '../notifications';
import './notices.css';

const SEEN_KEY = 'tessera.noticesSeenAt';

export const NOTICE_LABEL: Record<Notice['kind'], string> = {
  sign_in: 'New sign-in',
  owner_key_shown: 'Owner key shown',
  sign_in_link_created: 'Sign-in link made',
  recall_used: 'Recall used',
  grokbot_connection: 'Grok Bot connection',
};

/** Why a notice matters, in the app's own words. The notice text itself comes from the hub. */
const NOTICE_HINT: Record<Notice['kind'], string> = {
  sign_in: 'If this was not you, a program on this computer may have opened a sign-in link.',
  owner_key_shown: 'The owner key lets a program use the hub’s MCP tools as you. If you did not do this, find out what did.',
  sign_in_link_created: 'If you did not run the command, a program on this computer may be trying to sign in.',
  recall_used: 'A Grok Bot read this room from outside a turn.',
  grokbot_connection: 'The Grok Bot connection was turned on from outside this page. You can turn it off on the Agents screen.',
};

function readSeen(): string {
  try {
    return localStorage.getItem(SEEN_KEY) ?? '';
  } catch {
    return '';
  }
}
function writeSeen(v: string) {
  try {
    localStorage.setItem(SEEN_KEY, v);
  } catch {
    /* private mode: the count just resets */
  }
}

function when(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Sidebar button with the number of unseen notices, opening the list. */
export function NoticesButton({ notices }: { notices: Notice[] }) {
  const [seen, setSeen] = useState(readSeen);
  const [open, setOpen] = useState(false);
  const unseen = notices.filter((n) => n.createdAt > seen).length;

  const show = () => {
    setOpen(true);
    const newest = notices[0]?.createdAt;
    if (newest && newest > seen) {
      writeSeen(newest);
      setSeen(newest);
    }
  };

  return (
    <>
      <button type="button" className="nav-link notices-btn" onClick={show} aria-haspopup="dialog">
        Notices
        {unseen > 0 && (
          <span className="count-badge" aria-label={`${unseen} new`}>
            {unseen}
          </span>
        )}
      </button>
      {open && (
        <Modal title="Notices" onClose={() => setOpen(false)}>
          <NotificationSettings />
          <NoticeList notices={notices} />
        </Modal>
      )}
    </>
  );
}

export function NoticeList({ notices }: { notices: Notice[] }) {
  if (notices.length === 0) return <p className="muted">No notices yet.</p>;
  return (
    <>
      <p className="muted notices-intro">Each sign-in and each use of the hub&rsquo;s owner commands is recorded here. The last 50 are kept.</p>
      <ul className="notice-list">
        {notices.map((n) => (
          <li key={n.id} className={`notice notice-${n.kind}`}>
            <div className="notice-head">
              <strong>{NOTICE_LABEL[n.kind] ?? n.kind}</strong>
              <time className="muted" dateTime={n.createdAt}>
                {when(n.createdAt)}
              </time>
            </div>
            <SystemText text={n.text} />
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * Pops up notices that arrive while the app is open, until dismissed. Notices already there when
 * the app loads are only counted on the button.
 */
export function NoticeToasts({ notices, ready }: { notices: Notice[]; ready: boolean }) {
  const known = useRef<Set<string> | null>(null);
  const [toasts, setToasts] = useState<Notice[]>([]);

  useEffect(() => {
    if (!ready) return;
    if (known.current === null) {
      known.current = new Set(notices.map((n) => n.id));
      return;
    }
    const fresh = notices.filter((n) => !known.current!.has(n.id));
    if (fresh.length === 0) return;
    for (const n of fresh) known.current.add(n.id);
    setToasts((t) => [...fresh.reverse(), ...t].slice(0, 3));
  }, [notices, ready]);

  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="region" aria-label="New notices">
      {toasts.map((n) => (
        <div key={n.id} className="toast" role="alert">
          <div className="toast-body">
            <strong>{NOTICE_LABEL[n.kind] ?? 'Notice'}</strong>
            <SystemText text={n.text} />
            {NOTICE_HINT[n.kind] && <p className="muted">{NOTICE_HINT[n.kind]}</p>}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" aria-label="Dismiss notice" onClick={() => setToasts((t) => t.filter((x) => x.id !== n.id))}>
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
