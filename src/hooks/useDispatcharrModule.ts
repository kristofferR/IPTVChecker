import { useCallback, useEffect, useState } from "react";
import {
  type DispatcharrModule,
  getLoadedDispatcharrModule,
  loadDispatcharrModule,
  subscribeDispatcharrModule,
} from "../lib/dispatcharrMeta";
import { logger } from "../lib/logger";

export interface DispatcharrModuleState {
  mod: DispatcharrModule | null;
  loading: boolean;
  error: unknown;
  retry: () => void;
}

/**
 * Dynamically loads `src/lib/dispatcharr` only when `active` is true, exposing
 * loading/failure state and an explicit `retry` trigger for UI recovery.
 * Active consumers also subscribe to shared module-load notifications so a
 * retry in one surface (e.g. Toolbar) immediately refreshes sibling consumers
 * (e.g. StatsPanel) without inactive consumers ever requesting the module.
 */
export function useDispatcharrModuleState(
  active: boolean,
  loader: () => Promise<DispatcharrModule> = loadDispatcharrModule,
): DispatcharrModuleState {
  const [mod, setMod] = useState<DispatcharrModule | null>(() =>
    active ? getLoadedDispatcharrModule() : null,
  );
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  const retry = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!active) {
      setError(null);
      return;
    }
    const syncLoaded = () => {
      const cached = getLoadedDispatcharrModule();
      if (cached) {
        setMod(cached);
        setError(null);
        return true;
      }
      return false;
    };
    const unsubscribe = subscribeDispatcharrModule(() => {
      syncLoaded();
    });
    if (syncLoaded()) {
      return unsubscribe;
    }
    let cancelled = false;
    setError(null);
    void loader()
      .then((loaded) => {
        if (!cancelled) {
          setMod(loaded);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          logger.warn("[Dispatcharr] Failed to load module:", err);
          setError(err);
        }
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [active, loader, attempt]);

  const resolvedMod = active ? (mod ?? getLoadedDispatcharrModule()) : null;
  const resolvedError = active && !resolvedMod ? error : null;
  return {
    mod: resolvedMod,
    loading: active && !resolvedMod && resolvedError === null,
    error: resolvedError,
    retry,
  };
}

/**
 * Dynamically loads `src/lib/dispatcharr` only when `active` is true (a native
 * Dispatcharr source or reopened Dispatcharr M3U export). Non-Dispatcharr
 * playlists and StartScreen never download or evaluate the full engine.
 */
export function useDispatcharrModule(
  active: boolean,
  loader: () => Promise<DispatcharrModule> = loadDispatcharrModule,
): DispatcharrModule | null {
  return useDispatcharrModuleState(active, loader).mod;
}
