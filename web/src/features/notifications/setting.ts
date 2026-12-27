// The owner's choice and the browser's permission. The choice is kept in localStorage.

export const SETTING_KEY = 'tessera.notifications';

export type NotificationState = 'unsupported' | 'blocked' | 'on' | 'off';

const listeners = new Set<() => void>();
/** Used when localStorage cannot be written (private mode): the choice lasts as long as the page. */
let fallback: string | null = null;

export function supported(): boolean {
  return typeof window !== 'undefined' && typeof window.Notification === 'function';
}

function chosen(): boolean {
  try {
    return (localStorage.getItem(SETTING_KEY) ?? fallback) === 'on';
  } catch {
    return fallback === 'on';
  }
}

export function notificationState(): NotificationState {
  if (!supported()) return 'unsupported';
  if (window.Notification.permission === 'denied') return 'blocked';
  return window.Notification.permission === 'granted' && chosen() ? 'on' : 'off';
}

function choose(value: 'on' | 'off') {
  try {
    localStorage.setItem(SETTING_KEY, value);
    fallback = null;
  } catch {
    fallback = value;
  }
  changed();
}

function changed() {
  for (const l of listeners) l();
}

/** Call only from a click: the browser's permission question is asked here and nowhere else. */
export async function turnOn(): Promise<NotificationState> {
  if (!supported()) return 'unsupported';
  let permission = window.Notification.permission;
  if (permission === 'default') {
    try {
      permission = await window.Notification.requestPermission();
    } catch {
      permission = window.Notification.permission;
    }
  }
  if (permission === 'granted') choose('on');
  else changed();
  return notificationState();
}

export function turnOff() {
  choose('off');
}

/** Changes made here, in another tab, or in the browser's own settings (seen on return to the tab). */
export function subscribeSetting(l: () => void): () => void {
  listeners.add(l);
  window.addEventListener('storage', l);
  window.addEventListener('focus', l);
  document.addEventListener('visibilitychange', l);
  return () => {
    listeners.delete(l);
    window.removeEventListener('storage', l);
    window.removeEventListener('focus', l);
    document.removeEventListener('visibilitychange', l);
  };
}
