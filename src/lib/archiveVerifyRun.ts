import { isResultChunks, type ResultList } from "../hooks/useScan.helpers";
import { t } from "../i18n";
import { useAppStore } from "../store";
import { hasArchive } from "./archive";
import { isArchiveDownloadRunning } from "./archiveDownload";
import type { ArchiveProbeEntry } from "./archiveProbe";
import {
  type ArchiveVerifyMode,
  archiveVerdict,
  verifyChannelArchive,
} from "./archiveVerification";
import { isSingleConnectionPlaylist } from "./playback";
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
export function verifyAllArchives(
  mode: ArchiveVerifyMode = readArchiveVerifyMode(),
): Promise<void> {
  return verifyArchives(useAppStore.getState().resultChunks, mode);
}

/**
 * Verify the catch-up channels among `candidates` sequentially (provider
 * connection limits), keeping a live tally in the store.
 */
export async function verifyArchives(
  candidates: ResultList,
  mode: ArchiveVerifyMode = readArchiveVerifyMode(),
): Promise<void> {
  const initialState = useAppStore.getState();
  const playlist = initialState.playlist;
  const generation = initialState.archiveProbeGeneration;
  const singleConnection = isSingleConnectionPlaylist(playlist);
  if (
    bulkRunActive ||
    isScanActive(initialState.scanState) ||
    initialState.archiveGuideTestRunning ||
    initialState.runningArchiveProbeCount > 0 ||
    (isArchiveDownloadRunning(initialState.archiveDownloads) && singleConnection) ||
    ((initialState.playIntentActive ||
      initialState.castActive ||
      initialState.sampleCaptureActive) &&
      singleConnection)
  ) {
    return;
  }
  if (
    initialState.externalPlaybackActive &&
    singleConnection &&
    !window.confirm(t("archive.confirmCloseExternalPlayerVerify"))
  ) {
    return;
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
    return;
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
  let lastFlushAt = 0;

  const flushBatch = (verifyRun: ArchiveVerifyRun | null, force = false) => {
    const now = performance.now();
    if (
      !force &&
      pendingProbeUpdates.size < PROBE_FLUSH_MAX_BATCH &&
      now - lastFlushAt < PROBE_FLUSH_INTERVAL_MS
    ) {
      return;
    }
    lastFlushAt = now;
    const batch = Array.from(pendingProbeUpdates.entries());
    pendingProbeUpdates.clear();
    useAppStore.getState().setArchiveProbesBatch(generation, batch, verifyRun);
  };

  const shouldCancel = () => {
    const state = useAppStore.getState();
    return (
      bulkCancelRequested ||
      state.archiveProbeGeneration !== generation ||
      isScanActive(state.scanState) ||
      ((state.playIntentActive || state.castActive || state.externalPlaybackActive) &&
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
          pendingProbeUpdates.set(target.index, update);
          // Publish channel-start `running: true` immediately before network I/O
          // so the active row indicator and `runningArchiveProbeCount` stay live
          // even when consecutive channels finish within the coalescing window.
          const needsImmediateStart =
            update.running &&
            (update.outcomes.length === 0 || useAppStore.getState().runningArchiveProbeCount === 0);
          flushBatch({ ...run }, needsImmediateStart);
        },
        shouldCancel,
        abortController.signal,
        mode,
      );
      if (shouldCancel()) break;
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
      flushBatch({ ...run }, run.done === run.total);
    }
  } finally {
    unsubscribeGeneration();
    if (pendingProbeUpdates.size > 0) {
      flushBatch(null, true);
    }
    if (useAppStore.getState().archiveVerifyRun !== null) {
      useAppStore.getState().setArchiveVerifyRun(null);
    }
    bulkRunActive = false;
    if (bulkAbortController === abortController) {
      bulkAbortController = null;
    }
  }
}
