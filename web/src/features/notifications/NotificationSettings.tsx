import { useState, useSyncExternalStore } from 'react';
import { notificationState, subscribeSetting, turnOff, turnOn, type NotificationState } from './setting';
import './notifications.css';

const WORDS: Record<NotificationState, string> = {
  on: 'Desktop notifications are on. When this tab is hidden, you get a notice when something needs you or has ended.',
  off: 'Desktop notifications are off. Turn them on to get a notice when something needs you or has ended and this tab is hidden.',
  blocked:
    'Desktop notifications are blocked by the browser. To allow them again, click the icon at the left end of the address bar, set Notifications to Allow, then come back here.',
  unsupported: 'This browser does not support desktop notifications.',
};

export function NotificationSettings() {
  const state = useSyncExternalStore(subscribeSetting, notificationState);
  const [unanswered, setUnanswered] = useState(false);

  const enable = async () => {
    setUnanswered(false);
    setUnanswered((await turnOn()) === 'off');
  };

  return (
    <section className="notify-settings" aria-label="Desktop notifications">
      <p role="status">
        {WORDS[state]}
        {unanswered && state === 'off' && ' The browser did not give permission. Try again and choose Allow.'}
      </p>
      {state === 'off' && (
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void enable()}>
          Turn on notifications
        </button>
      )}
      {state === 'on' && (
        <button type="button" className="btn btn-sm" onClick={turnOff}>
          Turn off notifications
        </button>
      )}
    </section>
  );
}
