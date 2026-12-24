import { useEffect, useSyncExternalStore } from 'react';
import type { GrokConnectionController } from './connectionController';
import { GROKBOT_CONNECT_ID } from './GrokBotConnect';

function showPanel() {
  const h = document.getElementById(GROKBOT_CONNECT_ID);
  h?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  h?.focus({ preventScroll: true });
}

/** True when Grok Bots cannot reach the app because the owner can turn the connection on and has not. */
export function connectionIsOff(c: GrokConnectionController): boolean {
  const conn = c.store.get().conn;
  return !!conn && conn.setBy === 'app' && (conn.state === 'off' || conn.state === 'failed');
}

/**
 * On a Grok Bot card while the connection is off: the same one-click button, with what it opens
 * said beside it. Progress and the steps for Grok appear in the Grok Bot connection part.
 */
export function GrokBotCardConnect({ controller, botName }: { controller: GrokConnectionController; botName: string }) {
  const s = useSyncExternalStore(controller.store.subscribe, controller.store.get, controller.store.get);
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const c = s.conn;
  if (!c || c.setBy !== 'app') return null;
  if (c.state === 'starting' || s.busy === 'on') {
    return (
      <div className="gc-card" role="status">
        <p>
          Turning on the Grok Bot connection. This can take about a minute.{' '}
          <button type="button" className="gc-link" onClick={showPanel}>
            Show progress
          </button>
        </p>
      </div>
    );
  }
  if (c.state !== 'off' && c.state !== 'failed') return null;
  return (
    <div className="gc-card">
      <p>
        {c.state === 'failed'
          ? `The Grok Bot connection is not working, so ${botName} cannot read or answer chats.`
          : `The Grok Bot connection is off, so ${botName} cannot read or answer chats.`}
      </p>
      <p>
        Connecting opens one web address on the internet that leads only to a password-locked door for Grok Bots. With it, Grok
        Bots can read the room they are asked to answer, and rooms with Recall on. Not your files or settings. It comes back by
        itself when the app starts; you can change that in{' '}
        <button type="button" className="gc-link" onClick={showPanel}>
          Grok Bot connection
        </button>
        .
      </p>
      <div className="tf-actions gc-actions-start">
        <button
          type="button"
          className="tf-btn tf-btn-primary tf-btn-small"
          disabled={s.busy !== null}
          onClick={() => {
            void controller.turnOn();
            showPanel();
          }}
        >
          Connect Grok Bot
        </button>
      </div>
    </div>
  );
}
