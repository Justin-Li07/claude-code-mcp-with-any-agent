import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';

export interface OutOfView {
  above: boolean;
  below: boolean;
}

/** Which parts of the command box cannot be seen now: scrolled away in the box itself, or covered by what surrounds it. */
export function outOfView(box: HTMLElement, footer: HTMLElement | null): OutOfView {
  const b = box.getBoundingClientRect();
  const slot = box.closest('.slot-above')?.getBoundingClientRect();
  const top = Math.max(0, slot?.top ?? 0);
  const bottom = Math.min(slot?.bottom ?? Infinity, footer?.getBoundingClientRect().top ?? Infinity, window.innerHeight);
  return {
    above: box.scrollTop > 1 || b.top < top - 2,
    below: box.scrollHeight - box.clientHeight - box.scrollTop > 1 || b.bottom > bottom + 2,
  };
}

export function useOutOfView(box: RefObject<HTMLElement>, footer: RefObject<HTMLElement>, key: string): OutOfView {
  const [view, setView] = useState<OutOfView>({ above: false, below: false });
  const look = useCallback(() => {
    if (!box.current) return;
    const next = outOfView(box.current, footer.current);
    setView((v) => (v.above === next.above && v.below === next.below ? v : next));
  }, [box, footer]);
  useLayoutEffect(look, [look, key]);
  useEffect(() => {
    // Capturing: a scroll in any box around the command counts, and scroll events do not bubble.
    window.addEventListener('scroll', look, true);
    window.addEventListener('resize', look);
    // Everything else that can move it, such as a message box that grows.
    const t = setInterval(look, 250);
    return () => {
      window.removeEventListener('scroll', look, true);
      window.removeEventListener('resize', look);
      clearInterval(t);
    };
  }, [look]);
  return view;
}
