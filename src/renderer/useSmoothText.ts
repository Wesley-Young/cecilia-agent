import { getCeciliaSdk } from '@acidify/cecilia-plugin-sdk/renderer';
import { useEffect, useRef, useState } from 'react';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Smooths bursty LLM token chunks into a fluid 60fps character-by-character reveal with adaptive catch-up speed.
 * - Starts from initial `target` on mount (so historical or re-hydrated messages never replay from scratch).
 * - Automatically snaps when reduced motion is enabled or when `target` is replaced/shortened.
 * - Glides out any remaining tail smoothly when `streaming` finishes instead of snapping abruptly.
 */
export function useSmoothText(target: string, streaming: boolean): { text: string; smoothing: boolean } {
  const reducedMotion = getCeciliaSdk().env.useReducedMotion();
  const [displayed, setDisplayed] = useState<string>(() => {
    if (reducedMotion || !streaming) return target;
    // Freshly mounted streaming parts start from empty so even the first burst glides in smoothly;
    // long already-buffered text (e.g. re-opening a panel mid-run) snaps to avoid replaying history.
    return target.length <= 160 ? '' : target;
  });
  const displayedRef = useRef(displayed);
  displayedRef.current = displayed;
  const targetRef = useRef(target);
  targetRef.current = target;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;

  const isCatchingUp = !reducedMotion && displayed.length < target.length && target.startsWith(displayed);

  useEffect(() => {
    if (reducedMotion) {
      if (displayedRef.current !== target) setDisplayed(target);
      return;
    }

    // Snap immediately if content was replaced/reset or already up to date.
    if (!target.startsWith(displayedRef.current) || target.length <= displayedRef.current.length) {
      if (displayedRef.current !== target) setDisplayed(target);
      return;
    }

    // If this text was never streaming (e.g. static replacement), snap without animating.
    if (!streaming && displayedRef.current.length === 0 && target.length > 120) {
      setDisplayed(target);
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const current = displayedRef.current;
      const full = targetRef.current;

      if (!full.startsWith(current) || current.length >= full.length) {
        if (current !== full) setDisplayed(full);
        return;
      }

      const dt = Math.min(50, Math.max(8, now - lastTs));
      lastTs = now;
      const frameScale = dt / 16.67;
      const backlog = full.length - current.length;

      // Adaptive step: gentle 1-2 chars/frame when caught up, elastic acceleration on large bursts or finish tail.
      let charsToAdd: number;
      if (!streamingRef.current) {
        charsToAdd = Math.max(3, Math.ceil(backlog * 0.24 * frameScale));
      } else if (backlog <= 12) {
        charsToAdd = Math.max(1, Math.round(1.4 * frameScale));
      } else if (backlog <= 60) {
        charsToAdd = Math.max(2, Math.ceil(backlog * 0.14 * frameScale));
      } else {
        charsToAdd = Math.max(4, Math.ceil(backlog * 0.22 * frameScale));
      }

      let nextLen = Math.min(full.length, current.length + charsToAdd);
      // Avoid splitting UTF-16 surrogate pairs (e.g. emoji) mid-character.
      if (nextLen < full.length && isHighSurrogate(full.charCodeAt(nextLen - 1))) {
        nextLen += 1;
      }

      const nextText = full.slice(0, nextLen);
      displayedRef.current = nextText;
      setDisplayed(nextText);

      if (nextLen < full.length) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [target, streaming, reducedMotion]);

  if (reducedMotion || !target.startsWith(displayed)) {
    return { text: target, smoothing: false };
  }

  return { text: displayed, smoothing: isCatchingUp };
}
