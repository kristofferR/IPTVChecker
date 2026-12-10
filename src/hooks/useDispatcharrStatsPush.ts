import { useEffect } from "react";
import { formatCount, t } from "../i18n";
import { dispatcharrTarget, isDispatcharrPreview } from "../lib/dispatcharr";
import { errorToString } from "../lib/errors";
import { logger } from "../lib/logger";
import { dispatcharrPushStreamStats } from "../lib/tauri";
import type { ChannelResult, DispatcharrTarget } from "../lib/types";
import { useAppStore } from "../store";

// Pushes from this window run one after another; the backend also keeps an
// earlier-started scan (in any window) from overwriting a newer one's stats.
let pushQueue: Promise<void> = Promise.resolve();

/** When enabled in settings, write probe results into Dispatcharr's stream
 *  stats once a scan of a Dispatcharr source completes. */
export function useDispatcharrStatsPush() {
  useEffect(() => {
    // A store subscription sees every scan state change synchronously; an
    // effect could miss a short rescan's "scanning" and push stale rows.
    let previous = useAppStore.getState().scanState;
    // Result objects from before the scan: only rows the scan replaced are
    // pushed, so a partial rescan does not re-date older results.
    let before: ReadonlySet<ChannelResult> | null = null;
    let startedAt = Date.now();
    return useAppStore.subscribe((state) => {
      const { scanState } = state;
      if (scanState === previous) return;
      const was = previous;
      previous = scanState;
      if (scanState === "scanning" && was !== "paused") {
        // Only snapshot pre-scan rows when Dispatcharr stats push is actually
        // active for this source; avoids pinning 50k objects on plain playlists.
        const shouldTrack =
          state.settings.dispatcharr_write_stats &&
          isDispatcharrPreview(state.playlist) &&
          dispatcharrTarget(state.playlist) !== null;
        before = shouldTrack ? new Set(state.flatResults) : null;
        startedAt = Date.now();
        return;
      }
      if (scanState === "cancelled" || scanState === "idle") {
        before = null;
        return;
      }
      if (scanState !== "complete") return;
      const snapshot = before;
      before = null;
      const target = dispatcharrTarget(state.playlist);
      if (
        !snapshot ||
        !state.settings.dispatcharr_write_stats ||
        !target ||
        !isDispatcharrPreview(state.playlist)
      ) {
        return;
      }
      const scanned = state.flatResults.filter((result) => !snapshot.has(result));
      const scanStartedAt = startedAt;
      pushQueue = pushQueue.then(() => pushStats(target, scanned, scanStartedAt));
    });
  }, []);
}

async function pushStats(
  target: DispatcharrTarget,
  scanned: ChannelResult[],
  scanStartedAt: number,
): Promise<void> {
  try {
    const report = await dispatcharrPushStreamStats(target, scanned, scanStartedAt);
    const store = useAppStore.getState();
    if (report.rejected) {
      store.setMenuInfo(t("dispatcharr.statsPush.rejected"), "warn");
    } else if (report.failed.length > 0) {
      store.setMenuInfo(
        t("dispatcharr.statsPush.partial", {
          count: report.updated.length,
          failed: formatCount(report.failed.length),
        }),
        "warn",
      );
    } else if (report.updated.length > 0) {
      store.setMenuInfo(t("dispatcharr.statsPush.wrote", { count: report.updated.length }));
    }
  } catch (error) {
    logger.warn("[Dispatcharr] Writing probe results failed:", errorToString(error));
    useAppStore
      .getState()
      .setMenuInfo(t("dispatcharr.statsPush.failed", { error: errorToString(error) }), "warn");
  }
}
