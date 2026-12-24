import { useEffect, useState } from 'react';
import { LogoMark } from '../../components/Logo';
import type { AppState } from '../../state/appController';
import './signin.css';

export function signInFailedText(failed: AppState['signInFailed']): string | null {
  switch (failed) {
    case 'invalid_code':
      return 'That sign-in link did not work. Each link works once and only for 5 minutes, so it may have been used already or be too old.';
    case 'network':
      return 'Could not reach the hub to sign in. Check that it is running, then open a new link.';
    case 'error':
      return 'Signing in failed. Open a new link and try again.';
    default:
      return null;
  }
}

/** Full-page screen while the browser has no session. Explains how to open a new link. */
export function SignedOutScreen({ failed, onCheckAgain }: { failed: AppState['signInFailed']; onCheckAgain: () => Promise<void> }) {
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const failure = signInFailedText(failed);

  // Signing in from another tab stores the token for this tab too (the storage event also reports it), so check again when the tab is shown.
  useEffect(() => {
    const on = () => {
      if (document.visibilityState === 'visible') void onCheckAgain();
    };
    window.addEventListener('focus', on);
    document.addEventListener('visibilitychange', on);
    return () => {
      window.removeEventListener('focus', on);
      document.removeEventListener('visibilitychange', on);
    };
  }, [onCheckAgain]);

  const check = async () => {
    setChecking(true);
    try {
      await onCheckAgain();
    } finally {
      setChecking(false);
      setChecked(true);
    }
  };

  return (
    <main className="signin-page" aria-labelledby="signin-title">
      <div className="signin-card">
        <LogoMark size={48} />
        <h1 id="signin-title">You are signed out</h1>
        {failure && (
          <div className="banner banner-warn signin-failed" role="alert">
            {failure}
          </div>
        )}
        <p>
          Tessera opens only from a sign-in link made on this computer, so other programs cannot act as you. Closing or
          restarting the app signs every browser out.
        </p>
        <p>
          If you just started the app again, it has already opened a new sign-in link in your browser. Once that link is used,
          this page signs in by itself.
        </p>
        <h2>To open a new link</h2>
        <ol className="signin-steps">
          <li>
            In the app&rsquo;s folder, double-click <strong>Start app.cmd</strong>.
          </li>
          <li>
            If the app is not running, it starts and your browser opens a new sign-in link.
          </li>
          <li>
            If the app is already running, it keeps running and opens this page again. The window that opens offers a new
            sign-in link: type the word it shows there and press Enter. Your browser then opens the new link.
          </li>
        </ol>
        <p className="muted">A link works once, for 5 minutes.</p>
        <p className="muted">If you sign in in another tab, this page follows.</p>
        <button type="button" className="btn" onClick={() => void check()} disabled={checking}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
        {checked && !checking && (
          <p className="muted" role="status">
            Still signed out.
          </p>
        )}
      </div>
    </main>
  );
}

export function SigningInScreen() {
  return (
    <main className="signin-page" aria-busy="true">
      <div className="signin-card" role="status">
        <span className="spinner" aria-hidden="true" />
        <p>Signing in…</p>
      </div>
    </main>
  );
}
