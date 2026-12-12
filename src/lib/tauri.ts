import { invoke } from "@tauri-apps/api/core";

import { toCommandChannelResult } from "./channelResults";
import type {
  AppSettings,
  ArchiveDownloadRequest,
  CastMediaRequest,
  CastSession,
  Channel,
  ChannelResult,
  ChromecastDevice,
  DispatcharrCandidate,
  DispatcharrOpenRequest,
  DispatcharrStatsPushReport,
  DispatcharrTarget,
  EpgLoadSummary,
  EpgProgramme,
  PlaylistPreview,
  RecentPlaylistEntry,
  RecentPlaylistKind,
  RenamePlaylistSourceInput,
  SampleClip,
  SavedPlaylistDraft,
  SavedPlaylistEntry,
  SavedPlaylistUpsertResult,
  ScanConfig,
  ScanHistoryItem,
  ScanPresetCollection,
  ScanPresetConfig,
  ScreenshotCacheStats,
  StalkerOpenRequest,
  StreamingProxy,
  UiLocale,
  UpdateCheckResult,
  UpdateInstallMode,
  XtreamOpenRequest,
  XtreamServerTestReport,
} from "./types";

export function startLocalPlayback(url: string, requestId: string): Promise<string> {
  return invoke("start_local_playback", { url, requestId });
}

export function stopLocalPlayback(requestId: string): Promise<void> {
  return invoke("stop_local_playback", { requestId });
}

/** Fullscreens this window for theater mode and hides its menu bar meanwhile. */
export function setPlayerFullscreen(fullscreen: boolean): Promise<void> {
  return invoke("set_player_fullscreen", { fullscreen });
}

function toCommandChannelResults(results: ChannelResult[]): ChannelResult[] {
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].error_reason === undefined) {
      return results.map(toCommandChannelResult);
    }
  }
  return results;
}

export async function openPlaylist(
  path: string,
  groupFilter?: string,
  channelSearch?: string,
): Promise<PlaylistPreview> {
  return invoke("open_playlist", {
    path,
    groupFilter: groupFilter ?? null,
    channelSearch: channelSearch ?? null,
  });
}

export async function openPlaylistUrl(
  url: string,
  groupFilter?: string,
  channelSearch?: string,
): Promise<PlaylistPreview> {
  return invoke("open_playlist_url", {
    url,
    groupFilter: groupFilter ?? null,
    channelSearch: channelSearch ?? null,
  });
}

export async function openPlaylistXtream(
  source: XtreamOpenRequest,
  groupFilter?: string,
  channelSearch?: string,
): Promise<PlaylistPreview> {
  return invoke("open_playlist_xtream", {
    source,
    groupFilter: groupFilter ?? null,
    channelSearch: channelSearch ?? null,
  });
}

export async function openPlaylistStalker(
  source: StalkerOpenRequest,
  groupFilter?: string,
  channelSearch?: string,
): Promise<PlaylistPreview> {
  return invoke("open_playlist_stalker", {
    source,
    groupFilter: groupFilter ?? null,
    channelSearch: channelSearch ?? null,
  });
}

export async function openPlaylistDispatcharr(
  source: DispatcharrOpenRequest,
  groupFilter?: string,
  channelSearch?: string,
): Promise<PlaylistPreview> {
  return invoke("open_playlist_dispatcharr", {
    source,
    groupFilter: groupFilter ?? null,
    channelSearch: channelSearch ?? null,
  });
}

export async function dispatcharrPushStreamStats(
  target: DispatcharrTarget,
  results: ChannelResult[],
  scanStartedAt: number,
): Promise<DispatcharrStatsPushReport> {
  return invoke("dispatcharr_push_stream_stats", {
    ...target,
    results: toCommandChannelResults(results),
    scanStartedAt,
  });
}

/** `streamIds` must be the channel's complete intended list: Dispatcharr
 *  unlinks every stream left out. */
export async function dispatcharrSetChannelStreams(
  target: DispatcharrTarget,
  channelId: number,
  streamIds: number[],
  /** The order the channel must still have; the write is refused otherwise. */
  expected: number[],
  /** Undo may restore a channel that had no streams. */
  allowEmpty = false,
): Promise<number[]> {
  return invoke("dispatcharr_set_channel_streams", {
    ...target,
    channelId,
    streamIds,
    expected,
    allowEmpty,
  });
}

export async function dispatcharrFindStreams(
  target: DispatcharrTarget,
  channelId: number,
  query: string | null,
): Promise<DispatcharrCandidate[]> {
  return invoke("dispatcharr_find_streams", { ...target, channelId, query });
}

/** Probe candidates; results arrive as `dispatcharr://probe-result`. Cancel
 *  with `cancelQuickCheck(requestId)`. */
export async function dispatcharrProbeStreams(
  requestId: string,
  target: DispatcharrTarget,
  channels: Channel[],
): Promise<void> {
  return invoke("dispatcharr_probe_streams", {
    requestId,
    connection: target.connection,
    channels,
  });
}

export async function dispatcharrRefreshAccount(
  target: DispatcharrTarget,
  accountId: number,
): Promise<void> {
  return invoke("dispatcharr_refresh_account", { ...target, accountId });
}

/** The server an Xtream Codes account streams from, or null for an account
 *  whose server can't be switched. */
export async function dispatcharrAccountServer(
  target: DispatcharrTarget,
  accountId: number,
): Promise<string | null> {
  return invoke("dispatcharr_account_server", { ...target, accountId });
}

/** The server test, run with the account's own Xtream login. */
export async function dispatcharrTestAccountServers(
  target: DispatcharrTarget,
  accountId: number,
  servers: string[],
): Promise<XtreamServerTestReport> {
  return invoke("dispatcharr_test_account_servers", { ...target, accountId, servers });
}

/** Switch an account to `server` and refresh it in Dispatcharr. Refused when
 *  the account no longer uses `expected`. Resolves to the server in use. */
export async function dispatcharrSetAccountServer(
  target: DispatcharrTarget,
  accountId: number,
  server: string,
  expected: string,
): Promise<string> {
  return invoke("dispatcharr_set_account_server", { ...target, accountId, server, expected });
}

let scanStartGeneration = 0;

export async function startScan(config: ScanConfig): Promise<string | null> {
  const generation = ++scanStartGeneration;
  const connection = reservePlaybackConnection();
  try {
    await connection.ready;
    if (generation !== scanStartGeneration) return null;
    return await invoke<string>("start_scan", { config });
  } finally {
    connection.release();
  }
}

export async function cancelScan(): Promise<void> {
  scanStartGeneration++;
  return invoke("cancel_scan");
}

export async function pauseScan(): Promise<void> {
  return invoke("pause_scan");
}

export async function resumeScan(): Promise<void> {
  return invoke("resume_scan");
}

export async function resetScan(): Promise<void> {
  scanStartGeneration++;
  return invoke("reset_scan");
}

export async function quickCheckChannel(
  channel: ChannelResult,
  requestId?: string,
): Promise<ChannelResult> {
  return invokeWithPlaybackConnection("quick_check_channel", {
    channel: toCommandChannelResult(channel),
    requestId,
  });
}

export async function cancelQuickCheck(requestId: string): Promise<void> {
  return invoke("cancel_quick_check", { requestId });
}

export async function loadEpg(
  sources: string[],
  tvgIds: string[],
  forceRefresh = false,
): Promise<EpgLoadSummary> {
  return invoke("load_epg", { sources, tvgIds, forceRefresh });
}

export async function downloadArchive(request: ArchiveDownloadRequest): Promise<void> {
  return invoke("download_archive", { request });
}

export async function cancelArchiveDownload(id: string): Promise<void> {
  return invoke("cancel_archive_download", { id });
}

export async function cancelEpgLoad(): Promise<void> {
  return invoke("cancel_epg_load");
}

export async function getEpgProgrammes(
  sources: string[],
  tvgId: string,
  from: number,
  to: number,
): Promise<EpgProgramme[]> {
  return invoke("get_epg_programmes", { sources, tvgId, from, to });
}

export async function exportCsv(
  results: ChannelResult[],
  path: string,
  playlistName: string,
  includeLatency: boolean,
): Promise<void> {
  return invoke("export_csv", {
    results: toCommandChannelResults(results),
    path,
    playlistName,
    includeLatency,
  });
}

export async function exportSplit(results: ChannelResult[], basePath: string): Promise<void> {
  return invoke("export_split", {
    results: toCommandChannelResults(results),
    basePath,
  });
}

export async function exportRenamed(results: ChannelResult[], basePath: string): Promise<void> {
  return invoke("export_renamed", {
    results: toCommandChannelResults(results),
    basePath,
  });
}

export async function exportM3u(results: ChannelResult[], path: string): Promise<void> {
  return invoke("export_m3u", {
    results: toCommandChannelResults(results),
    path,
  });
}

/** `channelIndices` narrows the log to those channels; `null` keeps all of it. */
export async function exportScanLogJson(
  path: string,
  channelIndices: number[] | null,
): Promise<void> {
  return invoke("export_scan_log_json", { path, channelIndices });
}

export async function exportAppLog(text: string): Promise<void> {
  return invoke("export_app_log", { text });
}

export async function getSettings(): Promise<AppSettings> {
  return invoke("get_settings");
}

export async function getUiLocale(): Promise<UiLocale> {
  return invoke("get_ui_locale");
}

export async function restartApp(): Promise<void> {
  return invoke("restart_app");
}

export async function syncViewMenu(visibility: {
  sidebarVisible: boolean;
  reportVisible: boolean;
  sourceFilterVisible: boolean;
  headerButtonTextVisible: boolean;
}): Promise<void> {
  return invoke("sync_view_menu", visibility);
}

/** Linux: whether new windows should keep their native title bar. */
export async function getTitleBarVisibility(): Promise<boolean> {
  return invoke("get_title_bar_visibility");
}

export async function updateSettings(settings: AppSettings): Promise<void> {
  return invoke("update_settings", { settings });
}

export async function getScanPresets(): Promise<ScanPresetCollection> {
  return invoke("get_scan_presets");
}

export async function saveScanPreset(
  name: string,
  config: ScanPresetConfig,
  setAsDefault = false,
): Promise<ScanPresetCollection> {
  return invoke("save_scan_preset", { name, config, set_as_default: setAsDefault });
}

export async function renameScanPreset(
  currentName: string,
  newName: string,
): Promise<ScanPresetCollection> {
  return invoke("rename_scan_preset", {
    current_name: currentName,
    new_name: newName,
  });
}

export async function deleteScanPreset(name: string): Promise<ScanPresetCollection> {
  return invoke("delete_scan_preset", { name });
}

export async function setDefaultScanPreset(name: string | null): Promise<ScanPresetCollection> {
  return invoke("set_default_scan_preset", { name });
}

export async function checkFfmpegAvailable(): Promise<[boolean, boolean]> {
  return invoke("check_ffmpeg_available");
}

export async function setDefaultM3u8FileAssociation(): Promise<string> {
  return invoke("set_default_m3u8_file_association");
}

export async function readScreenshot(path: string): Promise<string> {
  return invoke("read_screenshot", { path });
}

export async function savePlaybackScreenshot(params: {
  channelIndex: number;
  channelName: string;
  channelUrl: string;
  source: string;
  format: "webp" | "png";
  dataBase64: string;
}): Promise<string> {
  return invoke("save_playback_screenshot", params);
}

export async function capturePlaybackScreenshot(
  result: Pick<ChannelResult, "index" | "name" | "url" | "stream_url">,
  source: string,
): Promise<string | null> {
  return invoke("capture_playback_screenshot", {
    channelIndex: result.index,
    channelName: result.name,
    url: result.url,
    streamUrl: result.stream_url,
    source,
  });
}

export async function cancelPlaybackScreenshot(blocked?: boolean): Promise<void> {
  return invoke("cancel_playback_screenshot", { blocked });
}

// Each webview owns one backend reservation. Serialize its edges so a late
// release cannot overtake a new start, and share the wait for ffmpeg to exit.
let providerUsers = 0;
let reservation = Promise.resolve();

export function reservePlaybackConnection() {
  if (++providerUsers === 1) {
    reservation = reservation.then(() => cancelPlaybackScreenshot(true));
  }
  let released = false;
  return {
    ready: reservation,
    release() {
      if (released) return;
      released = true;
      if (--providerUsers === 0) {
        reservation = reservation
          .catch(() => {})
          .then(() => cancelPlaybackScreenshot(false))
          .catch(() => {});
      }
    },
  };
}

async function invokeWithPlaybackConnection<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  const connection = reservePlaybackConnection();
  try {
    await connection.ready;
    return await invoke<T>(command, args);
  } finally {
    connection.release();
  }
}

export async function captureSampleClip(
  result: Pick<ChannelResult, "index" | "name" | "url" | "stream_url">,
  source: string,
): Promise<SampleClip> {
  return invokeWithPlaybackConnection("capture_sample_clip", {
    channelIndex: result.index,
    channelName: result.name,
    url: result.url,
    streamUrl: result.stream_url,
    source,
  });
}

export async function getSampleClipPreviewUrl(path: string): Promise<string> {
  return invoke("get_sample_clip_preview_url", { path });
}

export async function openMediaArtifact(path: string): Promise<void> {
  return invoke("open_media_artifact", { path });
}

export async function revealMediaArtifact(path: string): Promise<void> {
  return invoke("reveal_media_artifact", { path });
}

export async function getScreenshotCacheStats(): Promise<ScreenshotCacheStats> {
  return invoke("get_screenshot_cache_stats");
}

export async function clearScreenshotCache(): Promise<ScreenshotCacheStats> {
  return invoke("clear_screenshot_cache");
}

export async function getScanHistory(
  playlistPath: string,
  sourceIdentity?: string | null,
): Promise<ScanHistoryItem[]> {
  return invoke("get_scan_history", {
    playlistPath,
    sourceIdentity: sourceIdentity ?? null,
  });
}

export async function clearScanHistory(
  playlistPath: string,
  sourceIdentity?: string | null,
): Promise<number> {
  return invoke("clear_scan_history", {
    playlistPath,
    sourceIdentity: sourceIdentity ?? null,
  });
}

export async function getRecentPlaylists(): Promise<RecentPlaylistEntry[]> {
  return invoke("get_recent_playlists");
}

export async function addRecentPlaylist(
  kind: RecentPlaylistKind,
  value: string,
  label?: string | null,
  savedPlaylistId?: string | null,
): Promise<RecentPlaylistEntry[]> {
  return invoke("add_recent_playlist", {
    recent: {
      kind,
      value,
      label: label ?? null,
      saved_playlist_id: savedPlaylistId ?? null,
    },
  });
}

export async function clearRecentPlaylists(): Promise<RecentPlaylistEntry[]> {
  return invoke("clear_recent_playlists");
}

export async function getSavedPlaylists(): Promise<SavedPlaylistEntry[]> {
  return invoke("get_saved_playlists");
}

export async function upsertSavedPlaylist(
  draft: SavedPlaylistDraft,
): Promise<SavedPlaylistUpsertResult> {
  return invoke("upsert_saved_playlist", { draft });
}

export async function deleteSavedPlaylist(id: string): Promise<SavedPlaylistEntry[]> {
  return invoke("delete_saved_playlist", { id });
}

export async function openSavedPlaylist(
  id: string,
  groupFilter?: string,
  channelSearch?: string,
): Promise<PlaylistPreview> {
  return invoke("open_saved_playlist", {
    id,
    groupFilter: groupFilter ?? null,
    channelSearch: channelSearch ?? null,
  });
}

export async function renamePlaylistSource(input: RenamePlaylistSourceInput): Promise<void> {
  return invoke("rename_playlist_source", { input });
}

export async function testXtreamServers(
  servers: string[],
  username: string,
  password: string,
): Promise<XtreamServerTestReport> {
  return invoke("test_xtream_servers", { servers, username, password });
}

export async function openChannelInPlayer(channel: {
  extinf_line: string;
  metadata_lines: string[];
  url: string;
}): Promise<void> {
  return invokeWithPlaybackConnection("open_channel_in_player", { channel });
}

export async function getStreamingProxy(): Promise<StreamingProxy | null> {
  return invoke("get_streaming_proxy");
}

export async function getStreamingProxyKey(): Promise<string> {
  return invoke("get_streaming_proxy_key");
}

export async function discoverChromecasts(): Promise<ChromecastDevice[]> {
  return invoke("discover_chromecasts");
}

export async function castToDevice(
  device: ChromecastDevice,
  request: CastMediaRequest,
): Promise<CastSession> {
  return invokeWithPlaybackConnection("cast_to_device", { device, request });
}

export async function stopCast(): Promise<void> {
  return invoke("stop_cast");
}

export async function getCastStatus(): Promise<CastSession | null> {
  return invoke("get_cast_status");
}

// --- Updater ---------------------------------------------------------------

/** Look for a newer signed release. Never downloads or installs anything. */
export async function checkForUpdates(): Promise<UpdateCheckResult> {
  return invoke("check_for_updates");
}

/** The version found by the last check, without a network request. */
export async function discoveredUpdate(): Promise<string | null> {
  return invoke("discovered_update");
}

/** Whether this installation can replace itself, or must go through its own
 *  package manager (AUR, apt/dnf). */
export async function updateInstallMode(): Promise<UpdateInstallMode> {
  return invoke("update_install_mode");
}

/** Open the distribution's update page. Only valid in manual install mode. */
export async function openManualUpdate(): Promise<void> {
  return invoke("open_manual_update");
}

/** Install the discovered update and restart. Resolves to `false` if there
 *  turned out to be nothing to install. */
export async function installUpdate(): Promise<boolean> {
  return invoke("install_update");
}
