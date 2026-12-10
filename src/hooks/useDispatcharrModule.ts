import { useEffect, useState } from "react";
import {
  type DispatcharrModule,
  getLoadedDispatcharrModule,
  loadDispatcharrModule,
} from "../lib/dispatcharrMeta";
import { logger } from "../lib/logger";

/**
 * Dynamically loads `src/lib/dispatcharr` only when `active` is true (a native
 * Dispatcharr source or reopened Dispatcharr M3U export). Non-Dispatcharr
 * playlists and StartScreen never download or evaluate the full engine.
 */
export function useDispatcharrModule(
  active: boolean,
  loader: () => Promise<DispatcharrModule> = loadDispatcharrModule,
): DispatcharrModule | null {
  const [mod, setMod] = useState<DispatcharrModule | null>(() =>
    active ? getLoadedDispatcharrModule() : null,
  );

  useEffect(() => {
    if (!active) return;
    const cached = getLoadedDispatcharrModule();
    if (cached) {
      setMod(cached);
      return;
    }
    let cancelled = false;
    void loader()
      .then((loaded) => {
        if (!cancelled) setMod(loaded);
      })
      .catch((error) => {
        if (!cancelled) {
          logger.warn("[Dispatcharr] Failed to load module:", error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, loader]);

  return active ? (mod ?? getLoadedDispatcharrModule()) : null;
}
