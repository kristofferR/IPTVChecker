import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef } from "react";
import { applyXtreamArchiveUpdates } from "../lib/archive";
import {
  getChannelIdFromUrl,
  resetChannelResultForRescan,
  toPendingChannelResult,
} from "../lib/channelResults";
import { errorToString } from "../lib/errors";
import { logger } from "../lib/logger";
import { pendingScanErrorMessageForRun, runScopedScanErrorMessage } from "../lib/scanErrorEvents";
import { cancelScan, pauseScan, resetScan, resumeScan, startScan } from "../lib/tauri";
import type {
  Channel,
  ChannelResult,
  ScanConfig,
  ScanErrorPayload,
  ScanEvent,
  ScanProgress,
  ScanResultBatchPayload,
  ScanSummary,
  XtreamArchiveChannelUpdate,
} from "../lib/types";
import { type AppStore, useAppStore } from "../store";
import { EMPTY_TELEMETRY } from "../store/slices/scanSlice";
import type { ScanCollectionsUpdate, ScanRuntimeUpdate } from "../store/types";
import {
  applyResultUpdates,
  buildResultCollectionsFrom,
  buildResultCollectionsFromChunks,
  collectionsFromStoreChunks,
  getResultChunks,
  getResultCount,
  isRunScopedEventForActiveRun,
  type ResultChunks,
  resultAtIndex,
  type ScanResultCollections,
} from "./useScan.helpers";

export type { ScanState } from "../lib/scanState";

export interface SyncFromPlaylistOptions {
  /** Resolves the latest channel list after `resetScan()` settles. */
  resolveChannels?: () => Channel[];
  /** Extra rows (e.g. restored Dispatcharr linked rows) folded before committing. */
  extraRows?: (base: ScanResultCollections) => ChannelResult[];
  /** Additional store state merged into the same atomic commit as the new rows. */
  buildCommitPatch?: (state: AppStore) => Partial<AppStore>;
}

/**
 * Coordinates async reset + guarded commit + versioned duplicate detection so a
 * losing sync (`shouldApply() === false`) never advances `duplicateVersionRef`
 * and cannot cancel a winning sync's in-flight duplicate scan.
 */
export async function runGuardedPlaylistSync({
  reset,
  shouldApply,
  duplicateVersionRef,
  onCommit,
  computeDuplicates,
  onDuplicatesReady,
}: {
  reset: () => Promise<void>;
  shouldApply: () => boolean;
  duplicateVersionRef: { current: number };
  onCommit: () => Channel[];
  computeDuplicates: (
    channels: Channel[],
    shouldCancel: () => boolean,
  ) => Promise<Set<number> | null>;
  onDuplicatesReady: (duplicates: Set<number>) => void;
}): Promise<boolean> {
  await reset().catch(() => {});
  if (!shouldApply()) {
    return false;
  }

  // Advance duplicate version ONLY after `shouldApply()` passes, right before
  // committing the new rows, so superseded syncs never cancel a winner's scan.
  const duplicateVersion = duplicateVersionRef.current + 1;
  duplicateVersionRef.current = duplicateVersion;

  const effectiveChannels = onCommit();

  void computeDuplicates(
    effectiveChannels,
    () => duplicateVersionRef.current !== duplicateVersion,
  ).then((duplicates) => {
    if (duplicates == null || duplicateVersionRef.current !== duplicateVersion) {
      return;
    }
    onDuplicatesReady(duplicates);
  });

  return true;
}

/** Number of recent completions used for rolling throughput average. */
const SLIDING_WINDOW_SIZE = 20;
/** Minimum completions before showing speed/ETA (avoids noisy early values). */
const MIN_SAMPLES_FOR_TELEMETRY = 5;
/** Only refresh the telemetry display this often (ms) to prevent flicker. */
const TELEMETRY_THROTTLE_MS = 2000;

interface RunClockState {
  runId: string;
  startedAtMs: number;
  pausedAtMs: number | null;
  accumulatedPausedMs: number;
}

interface CompletionRingBuffer {
  ring: Float64Array;
  writeIndex: number;
  count: number;
}

function createCompletionRingBuffer(): CompletionRingBuffer {
  return {
    ring: new Float64Array(SLIDING_WINDOW_SIZE),
    writeIndex: 0,
    count: 0,
  };
}

function resetCompletionRingBuffer(buffer: CompletionRingBuffer): void {
  buffer.writeIndex = 0;
  buffer.count = 0;
}

function pushCompletionTimestamps(
  buffer: CompletionRingBuffer,
  activeMs: number,
  count: number,
): void {
  if (count <= 0) return;
  if (count >= SLIDING_WINDOW_SIZE) {
    buffer.ring.fill(activeMs);
    buffer.writeIndex = 0;
    buffer.count = SLIDING_WINDOW_SIZE;
    return;
  }
  for (let i = 0; i < count; i += 1) {
    buffer.ring[buffer.writeIndex] = activeMs;
    buffer.writeIndex = (buffer.writeIndex + 1) % SLIDING_WINDOW_SIZE;
    if (buffer.count < SLIDING_WINDOW_SIZE) {
      buffer.count += 1;
    }
  }
}

function mergeChannelIntoResult(channel: Channel, existing: ChannelResult): ChannelResult {
  return {
    ...existing,
    ...channel,
    channel_id: getChannelIdFromUrl(channel.url),
  };
}

function toCollectionsUpdate(collections: ScanResultCollections): ScanCollectionsUpdate {
  return {
    resultChunks: getResultChunks(collections),
    resultCount: getResultCount(collections),
    resultsVersion: collections.version,
    epgScopeVersion: collections.epgScopeVersion,
    resultPositions: collections.positions,
    uiMetrics: collections.metrics,
    statusCounts: collections.statusCounts,
  };
}

// Helper to access store setters without subscribing to re-renders.
// All writes inside callbacks use this instead of destructuring from useAppStore().
const getStore = () => useAppStore.getState();

function collectionsFromStore(store: AppStore): ScanResultCollections {
  return collectionsFromStoreChunks(
    store.resultChunks,
    store.resultPositions,
    store.uiMetrics,
    store.statusCounts,
    store.resultsVersion,
    store.epgScopeVersion,
  );
}

export function useScan() {
  // Batch incoming results & progress updates with requestAnimationFrame
  const pendingResults = useRef<ChannelResult[]>([]);
  const pendingProgress = useRef<ScanProgress | null>(null);
  // Lazily initialize collections from the store once (avoids rebuilding on every App render).
  const collectionsRef = useRef<ScanResultCollections | null>(null);
  const lastCommittedChunksRef = useRef<ResultChunks | null>(null);
  const archiveUpdatesRef = useRef<Map<number, XtreamArchiveChannelUpdate> | null>(null);
  const rafId = useRef<number | null>(null);
  const eventCount = useRef(0);
  const activeRunId = useRef<string | null>(null);
  const pendingScanError = useRef<ScanEvent<ScanErrorPayload> | null>(null);
  const runClock = useRef<RunClockState | null>(null);
  const duplicateComputeVersion = useRef(0);
  /** Fixed-size ring buffer of active-elapsed-ms completion timestamps (lazily allocated). */
  const completionRingRef = useRef<CompletionRingBuffer | null>(null);
  /** Wall-clock time of last telemetry state update (for throttle). */
  const lastTelemetryUpdateMs = useRef(0);
  /** Set immediately on cancel click; suppresses incoming results during drain. */
  const cancelling = useRef(false);

  const getCollections = useCallback((): ScanResultCollections => {
    if (collectionsRef.current === null) {
      const store = getStore();
      const initial = collectionsFromStore(store);
      collectionsRef.current = initial;
      lastCommittedChunksRef.current = store.resultChunks;
    }
    return collectionsRef.current;
  }, []);

  const getArchiveUpdates = useCallback((): Map<number, XtreamArchiveChannelUpdate> => {
    if (archiveUpdatesRef.current === null) {
      archiveUpdatesRef.current = new Map();
    }
    return archiveUpdatesRef.current;
  }, []);

  const getCompletionRing = useCallback((): CompletionRingBuffer => {
    if (completionRingRef.current === null) {
      completionRingRef.current = createCompletionRingBuffer();
    }
    return completionRingRef.current;
  }, []);

  // Rows can also change outside a scan (streams linked from Find streams);
  // follow the store so the next scan starts from them.
  useEffect(() => {
    getCollections();
    return useAppStore.subscribe((state) => {
      if (state.resultChunks === lastCommittedChunksRef.current) return;
      lastCommittedChunksRef.current = state.resultChunks;
      collectionsRef.current = collectionsFromStore(state);
    });
  }, [getCollections]);

  // Reset backend scan state on mount (handles app restart with stale flag)
  useEffect(() => {
    resetScan().catch(() => {});
  }, []);

  const commitFrame = useCallback(
    (
      next: ScanResultCollections | null,
      runtime: ScanRuntimeUpdate | null,
      buildExtraPatch?: (state: AppStore) => Partial<AppStore>,
    ) => {
      let collectionsUpdate: ScanCollectionsUpdate | null = null;
      if (next !== null) {
        collectionsRef.current = next;
        const chunks = getResultChunks(next);
        lastCommittedChunksRef.current = chunks;
        collectionsUpdate = toCollectionsUpdate(next);
      }

      if (buildExtraPatch) {
        useAppStore.setState((state) => ({
          ...(runtime ?? {}),
          ...(collectionsUpdate
            ? {
                resultChunks: collectionsUpdate.resultChunks,
                resultCount: collectionsUpdate.resultCount,
                resultsVersion: collectionsUpdate.resultsVersion ?? state.resultsVersion + 1,
                epgScopeVersion: collectionsUpdate.epgScopeVersion ?? state.epgScopeVersion,
                resultPositions: collectionsUpdate.resultPositions,
                uiMetrics: collectionsUpdate.uiMetrics,
                statusCounts: collectionsUpdate.statusCounts ?? state.statusCounts,
              }
            : {}),
          ...buildExtraPatch(state),
        }));
        return;
      }

      getStore().applyScanFlush(collectionsUpdate, runtime);
    },
    [],
  );

  const commitCollections = useCallback(
    (next: ScanResultCollections) => {
      commitFrame(next, null);
    },
    [commitFrame],
  );

  const applyArchiveOverlays = useCallback((results: ChannelResult[]) => {
    const archiveUpdates = archiveUpdatesRef.current;
    if (!archiveUpdates || archiveUpdates.size === 0 || results.length === 0) {
      return results;
    }
    const updates: XtreamArchiveChannelUpdate[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const update = archiveUpdates.get(results[i].index);
      if (update) {
        updates.push(update);
      }
    }
    if (updates.length === 0) {
      return results;
    }
    return applyXtreamArchiveUpdates(results, updates);
  }, []);

  const computeProgressRuntimeUpdate = useCallback(
    (nextProgress: ScanProgress): ScanRuntimeUpdate => {
      // Throttle telemetry updates to avoid flicker (issue #79)
      const now = performance.now();
      if (
        now - lastTelemetryUpdateMs.current < TELEMETRY_THROTTLE_MS &&
        lastTelemetryUpdateMs.current > 0
      ) {
        return { progress: nextProgress };
      }

      // Sliding-window throughput: use last N completion timestamps
      const buffer = completionRingRef.current;
      if (!buffer || buffer.count < MIN_SAMPLES_FOR_TELEMETRY) {
        return {
          progress: nextProgress,
          telemetry: EMPTY_TELEMETRY,
        };
      }

      const oldestIdx = buffer.count < SLIDING_WINDOW_SIZE ? 0 : buffer.writeIndex;
      const newestIdx = (buffer.writeIndex + SLIDING_WINDOW_SIZE - 1) % SLIDING_WINDOW_SIZE;
      const firstMs = buffer.ring[oldestIdx];
      const lastMs = buffer.ring[newestIdx];
      const windowDurationSec = (lastMs - firstMs) / 1000;
      const windowCount = buffer.count - 1;

      if (windowDurationSec <= 0 || windowCount <= 0) {
        return {
          progress: nextProgress,
          telemetry: EMPTY_TELEMETRY,
        };
      }

      const throughput = windowCount / windowDurationSec;
      if (!Number.isFinite(throughput) || throughput <= 0) {
        return {
          progress: nextProgress,
          telemetry: EMPTY_TELEMETRY,
        };
      }

      const remaining = Math.max(0, nextProgress.total - nextProgress.completed);
      const etaSeconds = remaining > 0 ? remaining / throughput : 0;
      lastTelemetryUpdateMs.current = now;
      return {
        progress: nextProgress,
        telemetry: {
          throughputChannelsPerSecond: throughput,
          etaSeconds: Number.isFinite(etaSeconds) ? etaSeconds : null,
        },
      };
    },
    [],
  );

  const flushResults = useCallback(() => {
    rafId.current = null;
    const hasResults = pendingResults.current.length > 0;
    const nextProgress = pendingProgress.current;
    pendingProgress.current = null;

    if (!hasResults && nextProgress === null) {
      return;
    }

    let nextCollections: ScanResultCollections | null = null;
    if (hasResults) {
      const batch = pendingResults.current;
      pendingResults.current = [];
      const current = getCollections();
      const applied = applyResultUpdates(current, batch, true);
      if (applied !== current) {
        nextCollections = applied;
      }
      logger.debug(
        `[useScan] flush: batch=${batch.length}, tracked=${applied.metrics.presentCount}, non-null=${applied.metrics.presentCount}`,
      );
    }

    const runtimeUpdate = nextProgress !== null ? computeProgressRuntimeUpdate(nextProgress) : null;
    if (nextCollections !== null || runtimeUpdate !== null) {
      commitFrame(nextCollections, runtimeUpdate);
    }
  }, [commitFrame, computeProgressRuntimeUpdate, getCollections]);

  const scheduleFlush = useCallback(() => {
    if (rafId.current === null) {
      rafId.current = requestAnimationFrame(flushResults);
    }
  }, [flushResults]);

  const flushPendingResults = useCallback(() => {
    if (rafId.current !== null) {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
    }
    flushResults();
  }, [flushResults]);

  const queueResults = useCallback(
    (incoming: ChannelResult[]) => {
      if (incoming.length === 0) return;
      eventCount.current += incoming.length;
      if (eventCount.current <= 5 || eventCount.current % 50 === 0) {
        const last = incoming[incoming.length - 1];
        logger.debug(
          `[useScan] events total=${eventCount.current}: +${incoming.length}, latest index=${last.index} status=${last.status}`,
        );
      }
      const overlaid = applyArchiveOverlays(incoming);
      for (let i = 0; i < overlaid.length; i += 1) {
        pendingResults.current.push(overlaid[i]);
      }
      scheduleFlush();
    },
    [applyArchiveOverlays, scheduleFlush],
  );

  const queueResult = useCallback(
    (result: ChannelResult) => {
      queueResults([result]);
    },
    [queueResults],
  );

  const recordCompletions = useCallback(
    (count: number) => {
      if (count <= 0) return;
      const clock = runClock.current;
      if (!clock) return;
      const now = performance.now();
      const pauseMs = clock.pausedAtMs != null ? now - clock.pausedAtMs : 0;
      const activeMs = now - clock.startedAtMs - clock.accumulatedPausedMs - pauseMs;
      pushCompletionTimestamps(getCompletionRing(), activeMs, count);
    },
    [getCompletionRing],
  );

  const handleProgressUpdate = useCallback(
    (nextProgress: ScanProgress) => {
      pendingProgress.current = nextProgress;
      scheduleFlush();
    },
    [scheduleFlush],
  );

  const applyScanError = useCallback((message: string) => {
    pendingProgress.current = null;
    getStore().applyScanRuntime({
      scanError: message,
      scanState: "idle",
      telemetry: EMPTY_TELEMETRY,
    });
    activeRunId.current = null;
    runClock.current = null;
  }, []);

  useEffect(() => {
    // Register all listeners in parallel and guard against cleanup running
    // mid-registration (e.g. StrictMode remount) — sequential `await listen()`
    // with synchronous cleanup orphans listeners that resolve after cleanup.
    let cancelled = false;
    const unlisteners: (() => void)[] = [];

    const setup = async () => {
      logger.debug("[useScan] Setting up event listeners");

      const registered = await Promise.all([
        listen<ScanEvent<ScanResultBatchPayload>>("scan://channel-results-batch", (event) => {
          if (
            cancelling.current ||
            !isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)
          ) {
            return;
          }

          const payload = event.payload.payload;
          queueResults(payload.items);
          recordCompletions(payload.items.length);
          handleProgressUpdate(payload.progress);
        }),
        listen<ScanEvent<ChannelResult>>("scan://channel-result", (event) => {
          if (
            cancelling.current ||
            !isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)
          ) {
            return;
          }
          queueResult(event.payload.payload);
          recordCompletions(1);
        }),
        listen<ScanEvent<ScanProgress>>("scan://progress", (event) => {
          if (
            cancelling.current ||
            !isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)
          ) {
            return;
          }
          handleProgressUpdate(event.payload.payload);
        }),
        listen<ScanEvent<ScanSummary>>("scan://complete", (event) => {
          if (!isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            return;
          }
          logger.debug("[useScan] scan://complete received", event.payload);
          // Results are batched per animation frame; land the last batch
          // first so "complete" always means every result is in the store.
          flushPendingResults();
          getStore().applyScanRuntime({
            summary: event.payload.payload,
            scanState: "complete",
            telemetry: EMPTY_TELEMETRY,
          });
          pendingScanError.current = null;
          activeRunId.current = null;
          runClock.current = null;
        }),
        listen<ScanEvent<ScanSummary>>("scan://cancelled", (event) => {
          if (!isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            return;
          }
          logger.debug("[useScan] scan://cancelled received", event.payload);
          flushPendingResults();
          cancelling.current = false;
          getStore().applyScanRuntime({
            summary: event.payload.payload,
            scanState: "cancelled",
            telemetry: EMPTY_TELEMETRY,
          });
          pendingScanError.current = null;
          activeRunId.current = null;
          runClock.current = null;
        }),
        listen<ScanEvent<null>>("scan://paused", (event) => {
          if (!isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            return;
          }
          const activeRun = runClock.current;
          if (activeRun && activeRun.runId === event.payload.run_id) {
            activeRun.pausedAtMs = performance.now();
          }
          getStore().applyScanRuntime({ scanState: "paused" });
        }),
        listen<ScanEvent<null>>("scan://resumed", (event) => {
          if (!isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            return;
          }
          const now = performance.now();
          const activeRun = runClock.current;
          if (
            activeRun &&
            activeRun.runId === event.payload.run_id &&
            activeRun.pausedAtMs != null
          ) {
            activeRun.accumulatedPausedMs += now - activeRun.pausedAtMs;
            activeRun.pausedAtMs = null;
          }
          getStore().applyScanRuntime({ scanState: "scanning" });
        }),
        listen<ScanEvent<ScanErrorPayload>>("scan://error", (event) => {
          logger.debug("[useScan] scan://error received", event.payload);

          const message = runScopedScanErrorMessage(activeRunId.current, event.payload);
          if (message) {
            pendingScanError.current = null;
            applyScanError(message);
            return;
          }

          if (!activeRunId.current) {
            pendingScanError.current = event.payload;
          }
        }),
        listen<ScanEvent<null>>("scan://screenshots-paused", (event) => {
          if (isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            logger.debug("[useScan] scan://screenshots-paused received");
            getStore().applyScanRuntime({ screenshotsPaused: true });
          }
        }),
        listen<ScanEvent<null>>("scan://network-paused", (event) => {
          if (isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            logger.debug("[useScan] scan://network-paused received");
            getStore().applyScanRuntime({ networkPaused: true });
          }
        }),
        listen<ScanEvent<null>>("scan://network-resumed", (event) => {
          if (isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            logger.debug("[useScan] scan://network-resumed received");
            getStore().applyScanRuntime({ networkPaused: false });
          }
        }),
        listen<ScanEvent<string[]>>("scan://accounts-busy", (event) => {
          if (isRunScopedEventForActiveRun(activeRunId.current, event.payload.run_id)) {
            getStore().applyScanRuntime({ busyAccounts: event.payload.payload });
          }
        }),
      ]);

      if (cancelled) {
        for (const off of registered) {
          off();
        }
        return;
      }
      unlisteners.push(...registered);

      logger.debug("[useScan] All event listeners registered");
    };

    setup();

    return () => {
      cancelled = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current);
      }
    };
  }, [
    queueResult,
    queueResults,
    applyScanError,
    recordCompletions,
    handleProgressUpdate,
    flushPendingResults,
  ]);

  const start = useCallback(
    async (config: ScanConfig, totalChannels: number, selectedIndices: number[] = []) => {
      logger.debug(`[useScan] start: totalChannels=${totalChannels}`, config);
      const selectedSet = selectedIndices.length > 0 ? new Set(selectedIndices) : null;
      const initialTotal = selectedIndices.length > 0 ? selectedIndices.length : totalChannels;

      // Reset existing results back to pending status in a single chunked pass.
      const current = getCollections();
      const rebuilt = buildResultCollectionsFromChunks(
        getResultChunks(current),
        (existing) =>
          selectedSet && !selectedSet.has(existing.index)
            ? existing
            : resetChannelResultForRescan(existing),
        (current.version ?? 0) + 1,
        current.epgScopeVersion,
      );
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      pendingResults.current = [];
      pendingProgress.current = null;
      eventCount.current = 0;
      activeRunId.current = null;
      pendingScanError.current = null;
      runClock.current = null;
      cancelling.current = false;
      if (completionRingRef.current) {
        resetCompletionRingBuffer(completionRingRef.current);
      }
      lastTelemetryUpdateMs.current = 0;

      commitFrame(rebuilt, {
        progress: {
          completed: 0,
          total: Math.max(0, initialTotal),
          alive: 0,
          dead: 0,
          placeholder: 0,
          geoblocked: 0,
          drm: 0,
        },
        summary: null,
        scanError: null,
        scanState: "scanning",
        telemetry: EMPTY_TELEMETRY,
        screenshotsPaused: false,
        networkPaused: false,
        busyAccounts: [],
      });

      try {
        const runId = await startScan(config);
        if (runId === null) {
          if (getStore().scanState === "cancelling") {
            getStore().applyScanRuntime({ scanState: "idle" });
          }
          return;
        }
        activeRunId.current = runId;
        runClock.current = {
          runId,
          startedAtMs: performance.now(),
          pausedAtMs: null,
          accumulatedPausedMs: 0,
        };
        logger.debug(`[useScan] startScan IPC returned run_id=${runId}`);
        const pendingMessage = pendingScanErrorMessageForRun(pendingScanError.current, runId);
        if (pendingMessage) {
          pendingScanError.current = null;
          applyScanError(pendingMessage);
        }
      } catch (err) {
        logger.error("[useScan] startScan IPC error:", err);
        pendingScanError.current = null;
        getStore().applyScanRuntime({
          scanError: String(err),
          progress: null,
          scanState: "idle",
          telemetry: EMPTY_TELEMETRY,
        });
        activeRunId.current = null;
        runClock.current = null;
      }
    },
    [applyScanError, commitFrame, getCollections],
  );

  const cancel = useCallback(async () => {
    // Suppress incoming results immediately so in-flight completions
    // don't burst into the UI while the backend drains (issue #81).
    cancelling.current = true;
    pendingResults.current = [];
    const lastProgress = pendingProgress.current;
    pendingProgress.current = null;
    if (rafId.current !== null) {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
    }
    // Reflect stopped state in the UI immediately (issue #148).
    // Preserve any accepted progress queued before Stop so the bar doesn't
    // lag behind the last completed channel while the backend drains.
    getStore().applyScanRuntime({
      scanState: "cancelling",
      telemetry: EMPTY_TELEMETRY,
      ...(lastProgress ? { progress: lastProgress } : {}),
    });
    try {
      await cancelScan();
    } catch {
      // ignore
    }
  }, []);

  const pause = useCallback(async () => {
    try {
      await pauseScan();
    } catch {
      // ignore
    }
  }, []);

  const resume = useCallback(async () => {
    try {
      await resumeScan();
    } catch {
      // ignore
    }
  }, []);

  const syncFromPlaylist = useCallback(
    async (
      channels: Channel[],
      preserveExistingResults = false,
      shouldApply: () => boolean = () => true,
      options?: SyncFromPlaylistOptions,
    ) => {
      const syncStartedAt = performance.now();
      const duplicateStartedAt = { current: 0 };

      return runGuardedPlaylistSync({
        reset: resetScan,
        shouldApply,
        duplicateVersionRef: duplicateComputeVersion,
        onCommit: () => {
          archiveUpdatesRef.current?.clear();

          const effectiveChannels = options?.resolveChannels ? options.resolveChannels() : channels;
          const prevCollections = getCollections();
          const rebuildStartedAt = performance.now();
          let rebuilt = buildResultCollectionsFrom(
            effectiveChannels,
            (channel) => {
              if (preserveExistingResults) {
                const existing = resultAtIndex(prevCollections, channel.index);
                if (existing) {
                  return mergeChannelIntoResult(channel, existing);
                }
              }
              return toPendingChannelResult(channel);
            },
            (prevCollections.version ?? 0) + 1,
            (prevCollections.epgScopeVersion ?? 0) + 1,
          );
          if (options?.extraRows) {
            const extra = options.extraRows(rebuilt);
            if (extra.length > 0) {
              rebuilt = applyResultUpdates(rebuilt, extra);
            }
          }
          const rebuildMs = performance.now() - rebuildStartedAt;

          logger.debug(
            `[useScan] syncFromPlaylist: ${effectiveChannels.length} channels, preserveExistingResults=${preserveExistingResults}, rebuild=${rebuildMs.toFixed(1)}ms`,
          );
          if (rafId.current !== null) {
            cancelAnimationFrame(rafId.current);
            rafId.current = null;
          }
          pendingResults.current = [];
          pendingProgress.current = null;
          eventCount.current = 0;
          activeRunId.current = null;
          pendingScanError.current = null;
          runClock.current = null;
          if (completionRingRef.current) {
            resetCompletionRingBuffer(completionRingRef.current);
          }
          lastTelemetryUpdateMs.current = 0;

          commitFrame(
            rebuilt,
            {
              duplicateIndices: new Set(),
              duplicateCheckError: null,
              progress: null,
              summary: null,
              scanError: null,
              scanState: "idle",
              telemetry: EMPTY_TELEMETRY,
              screenshotsPaused: false,
              networkPaused: false,
              busyAccounts: [],
            },
            options?.buildCommitPatch,
          );

          duplicateStartedAt.current = performance.now();
          logger.info(
            `[useScan] playlist sync complete: ${effectiveChannels.length} channels ready in ${(performance.now() - syncStartedAt).toFixed(1)}ms`,
          );
          return effectiveChannels;
        },
        computeDuplicates: async (effectiveChannels, shouldCancel) => {
          try {
            const { findDuplicateChannelIndicesChunked } = await import("../lib/duplicates");
            return await findDuplicateChannelIndicesChunked(effectiveChannels, {
              batchSize: 2000,
              shouldCancel,
            });
          } catch (error) {
            logger.warn("[useScan] Failed to load duplicate detector:", error);
            if (!shouldCancel()) {
              getStore().applyScanRuntime({ duplicateCheckError: errorToString(error) });
            }
            return null;
          }
        },
        onDuplicatesReady: (duplicates) => {
          getStore().applyScanRuntime({
            duplicateIndices: duplicates,
            duplicateCheckError: null,
          });
          logger.debug(
            `[useScan] duplicate scan complete: ${duplicates.size} flagged indices in ${(performance.now() - duplicateStartedAt.current).toFixed(1)}ms`,
          );
        },
      });
    },
    [commitFrame, getCollections],
  );

  const initFromPlaylist = useCallback(
    async (channels: Channel[], shouldApply?: () => boolean, options?: SyncFromPlaylistOptions) => {
      return syncFromPlaylist(channels, false, shouldApply, options);
    },
    [syncFromPlaylist],
  );

  const updateResult = useCallback(
    (result: ChannelResult) => {
      const [updatedResult] = applyArchiveOverlays([result]);
      const current = getCollections();
      const next = applyResultUpdates(current, [updatedResult]);
      if (next !== current) {
        commitCollections(next);
      }
    },
    [applyArchiveOverlays, commitCollections, getCollections],
  );

  const applyArchiveUpdates = useCallback(
    (updates: XtreamArchiveChannelUpdate[]) => {
      if (updates.length === 0) return;

      const archiveUpdates = getArchiveUpdates();
      for (let i = 0; i < updates.length; i += 1) {
        archiveUpdates.set(updates[i].index, updates[i]);
      }
      if (pendingResults.current.length > 0) {
        pendingResults.current = applyXtreamArchiveUpdates(pendingResults.current, updates);
      }

      const current = getCollections();
      const changedBatch: ChannelResult[] = [];
      for (let i = 0; i < updates.length; i += 1) {
        const update = updates[i];
        const existing = resultAtIndex(current, update.index);
        if (
          !existing ||
          (existing.catchup === update.catchup &&
            existing.catchup_days === update.catchup_days &&
            existing.extinf_line === update.extinf_line)
        ) {
          continue;
        }
        changedBatch.push({
          ...existing,
          catchup: update.catchup,
          catchup_days: update.catchup_days,
          extinf_line: update.extinf_line,
        });
      }
      if (changedBatch.length > 0) {
        const next = applyResultUpdates(current, changedBatch);
        if (next !== current) {
          commitCollections(next);
        }
      }
    },
    [commitCollections, getArchiveUpdates, getCollections],
  );

  return {
    start,
    cancel,
    pause,
    resume,
    initFromPlaylist,
    syncFromPlaylist,
    updateResult,
    applyArchiveUpdates,
  };
}
