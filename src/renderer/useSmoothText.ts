import { getCeciliaSdk } from '@acidify/cecilia-plugin-sdk/renderer';
import { useCallback, useEffect, useRef, useState } from 'react';

/** Minimum burst backlog before engaging smooth reveal (smaller frequent chunks pass straight through). */
const BURST_ENGAGE_THRESHOLD = 24;
/** Calm ~30fps reveal cadence when gliding through large bursts (avoids frantic 60fps Markdown re-lexing). */
const TICK_INTERVAL_MS = 32;
/** Freshly mounted bursts up to this size glide in; longer pre-buffered text (panel reopen) snaps immediately. */
const INITIAL_REPLAY_MAX_CHARS = 180;

const MD_LINK_RE = /\[[^\]\n]+\]\([^)\n]+\)/g;
const ASCII_WORD_RE = /[A-Za-z0-9]/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Adjusts a candidate slice index so smooth reveal never stops mid-surrogate, mid-Markdown link/citation,
 * mid-double-delimiter (`**` / `~~` / `__`), or mid-ASCII word.
 */
function alignSliceBoundary(full: string, currentLen: number, candidateLen: number): number {
  if (candidateLen >= full.length) return full.length;
  let nextLen = Math.max(currentLen + 1, candidateLen);

  // 1. Avoid stopping inside a complete Markdown link `[label](url)` (including `cecilia-msg://` pills).
  const lineStart = full.lastIndexOf('\n', nextLen - 1) + 1;
  const lineEndIdx = full.indexOf('\n', nextLen);
  const lineEnd = lineEndIdx === -1 ? full.length : lineEndIdx;
  const lineSlice = full.slice(lineStart, lineEnd);

  MD_LINK_RE.lastIndex = 0;
  for (let match = MD_LINK_RE.exec(lineSlice); match !== null; match = MD_LINK_RE.exec(lineSlice)) {
    const start = lineStart + match.index;
    const end = start + match[0].length;
    if (nextLen > start && nextLen < end) {
      if (end - currentLen <= 140) {
        nextLen = end;
      } else if (start > currentLen) {
        nextLen = start;
      } else {
        nextLen = end;
      }
      break;
    }
    if (start >= nextLen) break;
  }

  // 2. Avoid leaving a half-emitted `**`, `~~`, or `__` delimiter right at the cut.
  if (nextLen < full.length) {
    const prev = full[nextLen - 1];
    const curr = full[nextLen];
    if ((prev === '*' || prev === '~' || prev === '_') && curr === prev) {
      nextLen = Math.min(full.length, nextLen + 1);
    }
  }

  // 3. Avoid slicing through short ASCII words/numbers so words appear cleanly without jitter.
  if (nextLen < full.length && ASCII_WORD_RE.test(full[nextLen - 1]) && ASCII_WORD_RE.test(full[nextLen])) {
    let scan = nextLen;
    const maxScan = Math.min(full.length, nextLen + 12);
    while (scan < maxScan && ASCII_WORD_RE.test(full[scan])) {
      scan += 1;
    }
    if (scan < maxScan || scan === full.length) {
      nextLen = scan;
    }
  }

  // 4. Never split a UTF-16 surrogate pair (e.g. emoji).
  if (nextLen < full.length && isHighSurrogate(full.charCodeAt(nextLen - 1))) {
    nextLen += 1;
  }

  return Math.min(full.length, Math.max(currentLen + 1, nextLen));
}

/**
 * Adaptive streaming text smoother:
 * - Fast small-chunk models (e.g. DeepSeek) pass straight through with zero artificial slicing or jitter.
 * - Bursty large-chunk models (e.g. Kimi) automatically glide at a steady ~30fps on a single persistent
 *   rAF loop (never torn down per chunk) while respecting Markdown link/delimiter boundaries.
 */
export function useSmoothText(target: string, streaming: boolean): { text: string; smoothing: boolean } {
  const reducedMotion = getCeciliaSdk().env.useReducedMotion();
  const [displayed, setDisplayed] = useState<string>(() => {
    if (reducedMotion || !streaming) return target;
    // Small initial chunks pass through immediately; medium fresh bursts glide in; long rehydrated text snaps.
    if (target.length >= BURST_ENGAGE_THRESHOLD && target.length <= INITIAL_REPLAY_MAX_CHARS) {
      return '';
    }
    return target;
  });

  const displayedRef = useRef(displayed);
  displayedRef.current = displayed;
  const targetRef = useRef(target);
  targetRef.current = target;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;

  const rafIdRef = useRef<number | null>(null);
  const glidingRef = useRef(false);
  const lastTickRef = useRef(0);

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    glidingRef.current = false;
  }, []);

  const startLoop = useCallback(() => {
    if (rafIdRef.current !== null) return;
    lastTickRef.current = performance.now();

    const step = (now: number) => {
      rafIdRef.current = null;

      const current = displayedRef.current;
      const full = targetRef.current;

      if (!full.startsWith(current) || current.length >= full.length) {
        glidingRef.current = false;
        if (current !== full) {
          displayedRef.current = full;
          setDisplayed(full);
        }
        return;
      }

      const elapsed = now - lastTickRef.current;
      if (elapsed < TICK_INTERVAL_MS) {
        rafIdRef.current = window.requestAnimationFrame(step);
        return;
      }
      lastTickRef.current = now;

      const tickScale = Math.min(2.5, Math.max(1, elapsed / TICK_INTERVAL_MS));
      const backlog = full.length - current.length;

      let candidateLen: number;
      if (!streamingRef.current) {
        const chars = Math.max(6, Math.ceil(backlog * 0.32 * tickScale));
        candidateLen = Math.min(full.length, current.length + chars);
      } else if (backlog <= 16) {
        // Caught up with the burst — snap the tiny tail and return cleanly to direct pass-through.
        candidateLen = full.length;
      } else if (backlog <= 80) {
        const chars = Math.max(4, Math.ceil(backlog * 0.18 * tickScale));
        candidateLen = Math.min(full.length, current.length + chars);
      } else {
        const chars = Math.max(8, Math.ceil(backlog * 0.25 * tickScale));
        candidateLen = Math.min(full.length, current.length + chars);
      }

      const nextLen =
        candidateLen >= full.length ? full.length : alignSliceBoundary(full, current.length, candidateLen);
      const nextText = full.slice(0, nextLen);
      displayedRef.current = nextText;
      setDisplayed(nextText);

      if (nextLen < full.length) {
        rafIdRef.current = window.requestAnimationFrame(step);
      } else {
        glidingRef.current = false;
      }
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  }, []);

  // Cancel any active rAF loop only on unmount.
  useEffect(() => stopLoop, [stopLoop]);

  useEffect(() => {
    if (reducedMotion) {
      stopLoop();
      if (displayedRef.current !== target) {
        displayedRef.current = target;
        setDisplayed(target);
      }
      return;
    }

    const current = displayedRef.current;

    // Snap immediately when replaced/shortened or already caught up.
    if (!target.startsWith(current) || target.length <= current.length) {
      stopLoop();
      if (current !== target) {
        displayedRef.current = target;
        setDisplayed(target);
      }
      return;
    }

    // Static non-streaming replacement snaps without replaying.
    if (!streaming && current.length === 0 && target.length > INITIAL_REPLAY_MAX_CHARS) {
      stopLoop();
      displayedRef.current = target;
      setDisplayed(target);
      return;
    }

    const backlog = target.length - current.length;

    // Small frequent deltas pass straight through with zero delay or re-slicing.
    if (!glidingRef.current && backlog < BURST_ENGAGE_THRESHOLD) {
      displayedRef.current = target;
      setDisplayed(target);
      return;
    }

    // Large burst (or already gliding): keep/start the single persistent loop without restarting it.
    glidingRef.current = true;
    startLoop();
  }, [target, streaming, reducedMotion, startLoop, stopLoop]);

  if (reducedMotion || !target.startsWith(displayed)) {
    return { text: target, smoothing: false };
  }

  return { text: displayed, smoothing: displayed.length < target.length };
}
