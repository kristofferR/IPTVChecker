import { useEffect, useState } from "react";
import {
  type DispatcharrModule,
  getLoadedDispatcharrModule,
  loadDispatcharrModule,
} from "../lib/dispatcharrMeta";

/**
 * Dynamically loads `src/lib/dispatcharr` only when `active` is true (a native
 * Dispatcharr source or reopened Dispatcharr M3U export). Non-Dispatcharr
 * playlists and StartScreen never download or evaluate the full engine.
 */
export function useDispatcharrModule(active: boolean): DispatcharrModule | null {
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
    void loadDispatcharrModule().then((loaded) => {
      if (!cancelled) setMod(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  return active ? (mod ?? getLoadedDispatcharrModule()) : null;
}
