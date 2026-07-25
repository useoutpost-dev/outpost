import { useEffect, useState } from 'react';

/**
 * Tracks the bounding rect of the element matching
 * `[data-onboarding-target="${targetKey}"]`, recomputing on resize/scroll.
 * Returns null when the element is not mounted — callers must fall back
 * gracefully (e.g. screen-center) rather than crash.
 */
export function useSpotlightRect(targetKey: string | null): DOMRect | null {
  const [rect, setRect] = useState<DOMRect | null>(null);

  useEffect(() => {
    if (!targetKey) {
      setRect(null);
      return;
    }

    let observer: ResizeObserver | null = null;
    let currentEl: Element | null = null;

    const measure = () => {
      const el = document.querySelector(`[data-onboarding-target="${targetKey}"]`);
      if (!el) {
        setRect(null);
        return;
      }
      setRect(el.getBoundingClientRect());

      if (el !== currentEl) {
        if (observer && currentEl) observer.unobserve(currentEl);
        observer?.observe(el);
        currentEl = el;
      }
    };

    observer = new ResizeObserver(() => measure());
    measure();

    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);

    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
      observer = null;
    };
  }, [targetKey]);

  return rect;
}
