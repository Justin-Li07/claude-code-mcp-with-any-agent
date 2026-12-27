import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Buttons ignore presses this long after their card appeared, changed or moved, and after the window came to the front. */
export const GUARD_MS = 700;
/** How often the buttons' place is checked. A press also checks it at that moment, so no move is missed. */
const WATCH_MS = 120;

const now = () => performance.now();

/**
 * Tells a deliberate press from one that was meant for whatever was there a moment ago.
 * `key` stands for everything the buttons are about: a new value starts the quiet time again.
 */
export function useGuard(buttons: RefObject<HTMLElement>, key: string) {
  const changedAt = useRef(now());
  const movedAt = useRef(-Infinity);
  const place = useRef('');
  const [ready, setReady] = useState(false);
  const [restarts, setRestarts] = useState(0);

  const look = useCallback(() => {
    const r = buttons.current?.getBoundingClientRect();
    const next = r ? [r.left, r.top, r.width, r.height].map(Math.round).join() : '';
    if (next === place.current) return;
    const first = place.current === '';
    place.current = next;
    if (first) return;
    movedAt.current = now();
    setRestarts((n) => n + 1);
  }, [buttons]);

  const restart = useCallback(() => {
    changedAt.current = now();
    setRestarts((n) => n + 1);
  }, []);

  useLayoutEffect(() => {
    changedAt.current = now();
    look();
  }, [key, look]);

  useEffect(() => {
    setReady(false);
    const t = setTimeout(() => setReady(true), GUARD_MS);
    return () => clearTimeout(t);
  }, [key, restarts]);

  useEffect(() => {
    const watch = setInterval(look, WATCH_MS);
    // The click that brings the window to the front was not aimed at a button.
    // Focus inside the page does not bubble, so `focus` arrives here only for the window itself.
    const front = () => {
      movedAt.current = now();
    };
    window.addEventListener('focus', front);
    document.addEventListener('visibilitychange', front);
    return () => {
      clearInterval(watch);
      window.removeEventListener('focus', front);
      document.removeEventListener('visibilitychange', front);
    };
  }, [look]);

  /** Whether a press may count now. The keyboard does not aim at a place, so for it only changes matter. */
  const open = useCallback(
    (by: 'pointer' | 'keyboard') => {
      look();
      const t = now();
      return t - changedAt.current >= GUARD_MS && (by === 'keyboard' || t - movedAt.current >= GUARD_MS);
    },
    [look],
  );

  return { ready, open, restart };
}
