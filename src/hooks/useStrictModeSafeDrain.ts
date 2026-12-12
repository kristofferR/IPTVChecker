import { useEffect } from "react";

/**
 * Defers draining queued lazy-runtime commands to a cancellable microtask
 * inside `useEffect`. Under React `<StrictMode>`, mount #1's synchronous
 * cleanup sets `cancelled = true` before the microtask executes, so mount #2
 * drains the queue exactly once onto the surviving runtime and `<video>`.
 */
export function useStrictModeSafeDrain(onDrain: () => void): void {
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        onDrain();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [onDrain]);
}
