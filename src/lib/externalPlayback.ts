import { t } from "../i18n";
import { useAppStore } from "../store";
import type { AppStore } from "../store/types";
import { isDispatcharrPlaceholderFast } from "./dispatcharrMeta";
import { errorToString } from "./errors";
import type { CastStopOutcome } from "./lazyPlaybackQueue";
import { logger } from "./logger";
import { isSingleConnectionPlaylist } from "./playbackMeta";
import { isScanActive } from "./scanState";
import { openChannelInPlayer } from "./tauri";
import type { ChannelResult } from "./types";

/**
 * True while one or more `openChannelInPlayer` IPC calls are currently in
 * flight. Kept separate from confirmed `externalPlaybackActive` in the store
 * so every single-connection guard blocks immediately without showing a
 * "confirm closed" prompt and overlapping failed launches never leave
 * `externalPlaybackActive` stuck `true`.
 */
export function hasPendingExternalLaunch(
  readStore: () => AppStore = () => useAppStore.getState(),
): boolean {
  return readStore().externalLaunchPendingCount > 0;
}

function sourceIdentityOf(
  playlist: { source_identity?: string | null; file_path: string } | null,
): string | null {
  return playlist ? (playlist.source_identity ?? playlist.file_path) : null;
}

export function isArchiveVerificationBlockingPlayback(
  readStore: () => AppStore = () => useAppStore.getState(),
): boolean {
  const state = readStore();
  if (!isSingleConnectionPlaylist(state.playlist)) return false;
  if (
    state.archiveVerifyRun != null ||
    state.archiveGuideTestRunning ||
    state.runningArchiveProbeCount > 0
  ) {
    return true;
  }
  for (const download of Object.values(state.archiveDownloads)) {
    if (download.status === "running") return true;
  }
  return false;
}

export function blockPlaybackDuringArchiveVerification(
  readStore: () => AppStore = () => useAppStore.getState(),
): boolean {
  if (!isArchiveVerificationBlockingPlayback(readStore)) return false;
  readStore().setPlaybackError(t("app.playback.blockedByArchiveVerification"));
  return true;
}

export async function openExternalWithGuards(options: {
  result: ChannelResult;
  handleStopPlayer: () => void;
  prepareExternalPlayback: () => Promise<{
    outcome: CastStopOutcome;
    isStillCurrent: () => boolean;
  }>;
  openPlayer?: typeof openChannelInPlayer;
  getStore?: () => AppStore;
}): Promise<boolean> {
  const { result, handleStopPlayer, prepareExternalPlayback } = options;
  const readStore = options.getStore ?? (() => useAppStore.getState());
  const launchExternal = options.openPlayer ?? openChannelInPlayer;

  if (isDispatcharrPlaceholderFast(result)) return false;
  if (blockPlaybackDuringArchiveVerification(readStore)) return false;

  const initialState = readStore();
  const initialPlaylist = initialState.playlist;
  const initialSourceIdentity = sourceIdentityOf(initialPlaylist);
  const capturedGen = initialState.playlistSourceGeneration;

  // An external player opens its own provider connection, which a
  // running scan of a connection-limited source may already hold.
  if (isScanActive(initialState.scanState) && isSingleConnectionPlaylist(initialPlaylist)) {
    readStore().setPlaybackError(t("app.playback.stopScanFirst"));
    return false;
  }
  if (isSingleConnectionPlaylist(initialPlaylist) && initialState.sampleCaptureActive) {
    readStore().setPlaybackError(t("app.playback.waitForSampleCapture"));
    return false;
  }

  let isStillCurrent = () => true;
  if (isSingleConnectionPlaylist(initialPlaylist)) {
    handleStopPlayer();
    const prepared = await prepareExternalPlayback();
    if (prepared.outcome.kind === "aborted_stale") {
      return false;
    }
    if (prepared.outcome.kind === "failed") {
      logger.error(
        "[Player] Failed to stop active cast before external playback:",
        errorToString(prepared.outcome.error),
      );
      readStore().setPlaybackError(errorToString(prepared.outcome.error));
      return false;
    }
    isStillCurrent = prepared.isStillCurrent;
  }

  // Synchronously revalidate committed source generation, action token, and
  // single-connection guards right before reserving and launching.
  const freshState = readStore();
  const freshPlaylist = freshState.playlist;
  const freshIdentity = sourceIdentityOf(freshPlaylist);
  if (
    !isStillCurrent() ||
    freshState.playlistSourceGeneration !== capturedGen ||
    freshIdentity !== initialSourceIdentity ||
    !freshPlaylist
  ) {
    return false;
  }
  if (blockPlaybackDuringArchiveVerification(readStore)) return false;
  if (isSingleConnectionPlaylist(freshPlaylist)) {
    if (isScanActive(freshState.scanState)) {
      freshState.setPlaybackError(t("app.playback.stopScanFirst"));
      return false;
    }
    if (freshState.sampleCaptureActive) {
      freshState.setPlaybackError(t("app.playback.waitForSampleCapture"));
      return false;
    }
  }

  // Reserve a pending external launch synchronously BEFORE IPC so no
  // connection-limited scan, probe, or capture can bypass or clear it via a
  // "confirm closed" prompt while `openChannelInPlayer` is still in flight.
  freshState.beginExternalLaunch();

  try {
    await launchExternal({
      extinf_line: result.extinf_line,
      metadata_lines: result.metadata_lines,
      url: result.url,
    });
    const postLaunch = readStore();
    const postIdentity = sourceIdentityOf(postLaunch.playlist);
    if (
      postLaunch.playlistSourceGeneration === capturedGen ||
      (initialSourceIdentity !== null && postIdentity === initialSourceIdentity)
    ) {
      postLaunch.setExternalPlaybackActive(true);
    }
    return true;
  } catch (err) {
    logger.error("[Player] Failed to open channel in external player:", errorToString(err));
    readStore().setPlaybackError(errorToString(err));
    return false;
  } finally {
    readStore().endExternalLaunch();
  }
}
