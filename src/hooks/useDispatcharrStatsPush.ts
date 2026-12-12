import { useEffect } from "react";
import { formatCount, t } from "../i18n";
import { dispatcharrTarget, isDispatcharrPreview } from "../lib/dispatcharrMeta";
import { errorToString } from "../lib/errors";
import { logger } from "../lib/logger";
import { dispatcharrPushStreamStats } from "../lib/tauri";
import type { ChannelResult, DispatcharrTarget } from "../lib/types";
import { useAppStore } from "../store";
import type { ResultChunks } from "./useScan.helpers";

// Pushes from this window run one after another; the backend also keeps an
// earlier-started scan (in any window) from overwriting a newer one's stats.
let pushQueue: Promise<void> = Promise.resolve();

function snapshotResultChunks(chunks: ResultChunks): Set<ChannelResult> {
  const snapshot = new Set<ChannelResult>();
  for (let c = 0; c < chunks.length; c += 1) {
    const chunk = chunks[c];
    for (let i = 0; i < chunk.length; i += 1) {
      snapshot.add(chunk[i]);
    }
  }
  return snapshot;
}

function collectChangedChunkResults(
  chunks: ResultChunks,
  before: ReadonlySet<ChannelResult>,
): ChannelResult[] {
  const changed: ChannelResult[] = [];
  for (let c = 0; c < chunks.length; c += 1) {
    const chunk = chunks[c];
    for (let i = 0; i < chunk.length; i += 1) {
      const result = chunk[i];
      if (!before.has(result)) {
        changed.push(result);
      }
    }
  }
  return changed;
}

/** Subscribe to scan lifecycle transitions and enqueue Dispatcharr stat writes
 *  when a scan of a Dispatcharr source completes with stats push enabled. */
export function subscribeDispatcharrStatsPush(
  onPush: (
    target: DispatcharrTarget,
    scanned: ChannelResult[],
    scanStartedAt: number,
  ) => Promise<void> = pushStats,
): () => void {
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
      // Snapshot pre-scan rows for Dispatcharr previews regardless of whether
      // `dispatcharr_write_stats` is already enabled, so toggling the setting
      // on mid-scan still pushes the scan's replaced rows at completion while
      // non-Dispatcharr playlists never pin 50k objects.
      const isDispatcharrSource =
        isDispatcharrPreview(state.playlist) && dispatcharrTarget(state.playlist) !== null;
      before = isDispatcharrSource ? snapshotResultChunks(state.resultChunks) : null;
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
    const scanned = collectChangedChunkResults(state.resultChunks, snapshot);
    const scanStartedAt = startedAt;
    pushQueue = pushQueue
      .then(() => onPush(target, scanned, scanStartedAt))
      .catch((error) => {
        logger.warn("[Dispatcharr] Stats push failed:", errorToString(error));
      });
  });
}

/** When enabled in settings, write probe results into Dispatcharr's stream
 *  stats once a scan of a Dispatcharr source completes. */
export function useDispatcharrStatsPush() {
  useEffect(() => subscribeDispatcharrStatsPush(), []);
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
