import { isResultChunks, type ResultList } from "../hooks/useScan.helpers";
import { t } from "../i18n";
import { useAppStore } from "../store";
import { hasArchive } from "./archive";
import { archiveRequestIsCurrent } from "./archiveConnection";
import { isArchiveDownloadRunning } from "./archiveDownload";
import { type ArchiveProbeEntry, isArchiveProbesSuspended } from "./archiveProbe";
import {
  type ArchiveVerifyMode,
  archiveVerdict,
  verifyChannelArchive,
} from "./archiveVerification";
import { registerArchiveVerifyCancelHandler } from "./archiveVerifyCancelBridge";
import type { DispatcharrOrders } from "./dispatcharr";
import { hasPendingExternalLaunch } from "./externalPlayback";
import { isSingleConnectionPlaylist } from "./playbackMeta";
import { isScanActive } from "./scanState";
import type { ChannelResult } from "./types";

export interface ArchiveVerifyRun {
  running: boolean;
  mode: ArchiveVerifyMode;
  done: number;
  total: number;
  real: number;
  shallower: number;
  fake: number;
  /** Wall-clock start, for throughput and ETA. */
  startedAtMs: number;
}

const VERIFY_MODE_STORAGE_KEY = "catchup-verify-mode";

export function readArchiveVerifyMode(): ArchiveVerifyMode {
  try {
    return localStorage.getItem(VERIFY_MODE_STORAGE_KEY) === "full" ? "full" : "quick";
  } catch {
    return "quick";
  }
}

export function storeArchiveVerifyMode(mode: ArchiveVerifyMode): void {
  try {
    localStorage.setItem(VERIFY_MODE_STORAGE_KEY, mode);
  } catch {
    // Preference only; nothing to recover.
  }
}

let bulkRunActive = false;
let bulkCancelRequested = false;
let bulkAbortController: AbortController | null = null;

export function cancelArchiveVerification(): void {
  bulkCancelRequested = true;
  bulkAbortController?.abort();
}

registerArchiveVerifyCancelHandler(cancelArchiveVerification);

export function isArchiveVerificationBlockingPlayback(): boolean {
  const state = useAppStore.getState();
  return (
    (state.archiveVerifyRun != null ||
      state.archiveGuideTestRunning ||
      isArchiveDownloadRunning(state.archiveDownloads) ||
      state.runningArchiveProbeCount > 0) &&
    isSingleConnectionPlaylist(state.playlist)
  );
}

/** Verify every catch-up channel in the loaded playlist. */
export async function verifyAllArchives(
  mode: ArchiveVerifyMode = readArchiveVerifyMode(),
  expectedGeneration?: number,
  expectedScanToken?: number,
): Promise<ArchiveVerifyOutcome> {
  const state = useAppStore.getState();
  if (expectedGeneration !== undefined && state.archiveProbeGeneration !== expectedGeneration) {
    return "stale";
  }
  if (expectedScanToken !== undefined && state.scanRunToken !== expectedScanToken) {
    return "stale";
  }
  const outcome = await verifyArchives(
    state.resultChunks,
    mode,
    expectedGeneration,
    expectedScanToken,
  );
  const current = useAppStore.getState();
  if (
    outcome === "stale" &&
    current.playlist !== state.playlist &&
    current.playlistSourceGeneration === state.playlistSourceGeneration &&
    current.archiveProbeGeneration === state.archiveProbeGeneration &&
    current.scanRunToken === state.scanRunToken
  ) {
    return "changed";
  }
  return outcome;
}

/** What keeps a verification run from starting right now. */
export type ArchiveVerifyBlocker =
  | "verifying"
  | "updating"
  | "scanning"
  | "otherTest"
  | "download"
  | "capture"
  | "playback";

export function archiveVerifyBlocker(state = useAppStore.getState()): ArchiveVerifyBlocker | null {
  if (bulkRunActive || state.archiveVerifyRun) return "verifying";
  if (isArchiveProbesSuspended()) return "updating";
  if (isScanActive(state.scanState)) return "scanning";
  if (state.archiveGuideTestRunning || state.runningArchiveProbeCount > 0) return "otherTest";
  // The rest only hold the provider's single connection.
  if (!isSingleConnectionPlaylist(state.playlist)) return null;
  if (isArchiveDownloadRunning(state.archiveDownloads)) return "download";
  if (state.sampleCaptureActive) return "capture";
  if (state.playIntentActive || state.castActive || hasPendingExternalLaunch()) return "playback";
  return null;
}

export function archiveVerifyBlockedReason(outcome: ArchiveVerifyOutcome): string | null {
  if (outcome === "castError") return t("cast.sessionError");
  if (outcome === "changed") return t("toolbar.verify.scopeChanged");
  if (typeof outcome === "string") return null;
  switch (outcome.reason) {
    case "verifying":
      return t("toolbar.verify.busyVerifying");
    case "updating":
      return t("archive.card.waitForPlaylistUpdate");
    case "scanning":
      return t("toolbar.verify.busyScanning");
    case "otherTest":
      return t("toolbar.verify.busyOtherTest");
    case "download":
      return t("toolbar.verify.busyDownloading");
    case "capture":
      return t("toolbar.verify.busyCapturing");
    case "playback":
      return t("report.catchup.stopPlaybackFirst");
  }
}

/**
 * How a verification request ended: it ran (possibly with nothing to verify),
 * it was cancelled, its playlist or scan was replaced, its targets changed, the provider was busy, cast status was
 * unavailable, or the user kept an external player open.
 */
export type ArchiveVerifyOutcome =
  | "ran"
  | "cancelled"
  | "stale"
  | "changed"
  | "castError"
  | "declined"
  | { kind: "blocked"; reason: NonNullable<ReturnType<typeof archiveVerifyBlocker>> };

/**
 * Verify the catch-up channels among `candidates` sequentially (provider
 * connection limits), keeping a live tally in the store.
 */
export async function verifyArchives(
  candidates: ResultList,
  mode: ArchiveVerifyMode = readArchiveVerifyMode(),
  expectedGeneration?: number,
  expectedScanToken?: number,
  expectedOrders?: DispatcharrOrders,
): Promise<ArchiveVerifyOutcome> {
  const initialState = useAppStore.getState();
  const playlist = initialState.playlist;
  const generation = initialState.archiveProbeGeneration;
  if (expectedGeneration !== undefined && generation !== expectedGeneration) {
    return "stale";
  }
  if (expectedScanToken !== undefined && initialState.scanRunToken !== expectedScanToken) {
    return "stale";
  }
  if (expectedOrders && initialState.dispatcharrOrders !== expectedOrders) return "stale";
  const singleConnection = isSingleConnectionPlaylist(playlist);
  const blocker = archiveVerifyBlocker(initialState);
  if (blocker !== null) {
    return { kind: "blocked", reason: blocker };
  }
  if (singleConnection) {
    const status = await initialState.checkNativeCastActiveForConnection?.();
    if (!archiveRequestIsCurrent(initialState) || status?.kind === "aborted_stale") return "stale";
    if (!status || status.kind === "unknown") return "castError";
    const blocker = status.kind === "active" ? "playback" : archiveVerifyBlocker();
    if (blocker !== null) return { kind: "blocked", reason: blocker };
  }
  if (
    useAppStore.getState().externalPlaybackActive &&
    singleConnection &&
    !window.confirm(t("archive.confirmCloseExternalPlayerVerify"))
  ) {
    return "declined";
  }
  initialState.setVerifyCatchupAfterScan(false);
  if (singleConnection) {
    initialState.setExternalPlaybackActive(false);
  }
  const targets: ChannelResult[] = [];
  if (isResultChunks(candidates)) {
    for (let c = 0; c < candidates.length; c += 1) {
      const chunk = candidates[c];
      for (let i = 0; i < chunk.length; i += 1) {
        if (hasArchive(chunk[i])) targets.push(chunk[i]);
      }
    }
  } else {
    for (let i = 0; i < candidates.length; i += 1) {
      if (hasArchive(candidates[i])) targets.push(candidates[i]);
    }
  }
  if (targets.length === 0) {
    return "ran";
  }
  bulkRunActive = true;
  bulkCancelRequested = false;
  const abortController = new AbortController();
  bulkAbortController = abortController;
  const unsubscribeGeneration = useAppStore.subscribe((state, previousState) => {
    if (
      state.archiveProbeGeneration !== generation &&
      state.archiveProbeGeneration !== previousState.archiveProbeGeneration
    ) {
      abortController.abort();
    }
  });
  const run: ArchiveVerifyRun = {
    running: true,
    mode,
    done: 0,
    total: targets.length,
    real: 0,
    shallower: 0,
    fake: 0,
    startedAtMs: Date.now(),
  };
  const PROBE_FLUSH_INTERVAL_MS = 60;
  const PROBE_FLUSH_MAX_BATCH = 32;
  const pendingProbeUpdates = new Map<number, ArchiveProbeEntry>();
  let lastFlushAt = performance.now();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushBatch = (verifyRun: ArchiveVerifyRun | null, force = false): boolean => {
    const now = performance.now();
    if (
      !force &&
      pendingProbeUpdates.size < PROBE_FLUSH_MAX_BATCH &&
      now - lastFlushAt < PROBE_FLUSH_INTERVAL_MS
    ) {
      return false;
    }
    clearFlushTimer();
    lastFlushAt = now;
    const batch = Array.from(pendingProbeUpdates.entries());
    pendingProbeUpdates.clear();
    useAppStore.getState().setArchiveProbesBatch(generation, batch, verifyRun);
    return true;
  };

  const scheduleFlushTimer = () => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (
        pendingProbeUpdates.size > 0 &&
        useAppStore.getState().archiveProbeGeneration === generation
      ) {
        flushBatch({ ...run }, true);
      }
    }, PROBE_FLUSH_INTERVAL_MS);
  };

  const shouldCancel = () => {
    const state = useAppStore.getState();
    return (
      bulkCancelRequested ||
      state.archiveProbeGeneration !== generation ||
      isScanActive(state.scanState) ||
      ((state.playIntentActive ||
        state.castActive ||
        state.externalPlaybackActive ||
        state.externalLaunchPendingCount > 0) &&
        singleConnection)
    );
  };
  useAppStore.getState().setArchiveVerifyRun({ ...run });
  try {
    for (const target of targets) {
      if (shouldCancel()) {
        break;
      }
      const entry = await verifyChannelArchive(
        target,
        (update) => {
          if (update.running) {
            // Publish live running state in O(1) via `activeArchiveProbes`
            // without copying the growing `archiveProbes` map.
            useAppStore
              .getState()
              .setActiveArchiveProbe(generation, target.index, update, { ...run });
            return;
          }
          const wasEmpty = pendingProbeUpdates.size === 0;
          pendingProbeUpdates.set(target.index, update);
          if (wasEmpty) {
            scheduleFlushTimer();
          }
        },
        shouldCancel,
        abortController.signal,
        mode,
      );
      if (shouldCancel()) {
        useAppStore.getState().setActiveArchiveProbe(generation, target.index, null);
        break;
      }
      run.done += 1;
      switch (archiveVerdict(target, entry)) {
        case "verified":
          run.real += 1;
          break;
        case "shallower":
          run.shallower += 1;
          break;
        case "fake":
          run.fake += 1;
          break;
        default:
          break;
      }
      const flushed = flushBatch({ ...run }, run.done === run.total);
      if (!flushed) {
        // Keep the completed verdict readable in `activeArchiveProbes` (bounded
        // by PROBE_FLUSH_MAX_BATCH) until the next batch flush moves it into
        // `archiveProbes`, while immediately clearing `running` in O(1).
        useAppStore.getState().setActiveArchiveProbe(generation, target.index, entry, { ...run });
      }
    }
  } finally {
    clearFlushTimer();
    unsubscribeGeneration();
    if (pendingProbeUpdates.size > 0) {
      flushBatch(null, true);
    }
    const state = useAppStore.getState();
    for (const key of Object.keys(state.activeArchiveProbes)) {
      state.setActiveArchiveProbe(generation, Number(key), null);
    }
    if (useAppStore.getState().archiveVerifyRun !== null) {
      useAppStore.getState().setArchiveVerifyRun(null);
    }
    bulkRunActive = false;
    if (bulkAbortController === abortController) {
      bulkAbortController = null;
    }
  }
  return run.done < run.total ? "cancelled" : "ran";
}
