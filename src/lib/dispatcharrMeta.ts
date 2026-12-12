import type { ResultChunks } from "../hooks/useScan.helpers";
import type { MessageKey } from "../i18n";
import { getExtinfHeader } from "./extinf";
import type {
  AppSettings,
  ChannelResult,
  DispatcharrRankSignal,
  DispatcharrTarget,
  PlaylistPreview,
} from "./types";

const DISPATCHARR_ATTR_PREFIX = "x-dispatcharr-";

const DISPATCHARR_ENDPOINTS: Array<[string, string[]]> = [
  ["/proxy/", ["ts/", "hls/", "vod/"]],
  ["/output/", ["m3u", "epg"]],
  [
    "/api/",
    [
      "channels/",
      "m3u/",
      "epg/",
      "accounts/",
      "core/",
      "hdhr/",
      "vod/",
      "catchup/",
      "connect/",
      "plugins/",
      "schema/",
    ],
  ],
];

/** Where a pasted Dispatcharr endpoint ("/proxy/ts/...", "/output/m3u",
 *  "/api/channels/...", or a bare trailing "/api") starts in a URL path. A
 *  segment such as "/api/" not followed by a Dispatcharr endpoint belongs to
 *  a reverse-proxy prefix ("/api/dispatcharr") and is kept. Mirrors the
 *  backend. */
function dispatcharrEndpointStart(path: string): number | null {
  // Trailing slash so a path ending in a marker ("/dispatcharr/api") matches.
  const lower = `${path.toLowerCase()}/`;
  let start: number | null = null;
  for (const [marker, next] of DISPATCHARR_ENDPOINTS) {
    for (let at = lower.indexOf(marker); at >= 0; at = lower.indexOf(marker, at + 1)) {
      const rest = lower.slice(at + marker.length);
      // Only slashes left: a bare "/api/" ending the URL.
      const bare = rest.replaceAll("/", "") === "";
      if ((bare || next.some((segment) => rest.startsWith(segment))) && at > (start ?? -1)) {
        start = at;
      }
    }
  }
  return start;
}

/** Base URL of a Dispatcharr instance, accepting pasted proxy, output, or API
 *  URLs and keeping any reverse-proxy path prefix. */
export function normalizeDispatcharrServer(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    const cut = dispatcharrEndpointStart(parsed.pathname);
    const prefix = parsed.pathname.slice(0, cut ?? undefined);
    return `${parsed.origin}${prefix.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Where writes for the loaded Dispatcharr source go, or null. */
export function dispatcharrTarget(preview: PlaylistPreview | null): DispatcharrTarget | null {
  const sourceIdentity = preview?.source_identity;
  const connection = preview?.dispatcharr_connection;
  return sourceIdentity && connection ? { sourceIdentity, connection } : null;
}

/** A native Dispatcharr source: the backend records its connection. */
export function isDispatcharrPreview(preview: PlaylistPreview | null): boolean {
  return Boolean(preview?.dispatcharr_connection);
}

/** Channel-level status filters, only offered for Dispatcharr sources. Keys
 *  are filter values; values are lazy message keys resolved at render time. */
export const DISPATCHARR_STATUS_FILTERS = {
  primary_dead: "dispatcharr.statusFilters.primaryDead",
  has_dead: "dispatcharr.statusFilters.hasDead",
  all_dead: "dispatcharr.statusFilters.allDead",
} as const satisfies Record<string, MessageKey>;

export type DispatcharrStatusFilter = keyof typeof DISPATCHARR_STATUS_FILTERS;

export function isDispatcharrStatusFilter(value: string): value is DispatcharrStatusFilter {
  return value in DISPATCHARR_STATUS_FILTERS;
}

export interface FixPreferences {
  /** Signals compared in order; a tie on one falls through to the next. */
  rankOrder: DispatcharrRankSignal[];
  deadStreams: "unlink" | "move_to_end";
  /** Streams flagged low bitrate or frozen follow the dead-streams policy. */
  lowQualityAsDead: boolean;
}

const RANK_SIGNALS: DispatcharrRankSignal[] = [
  "resolution",
  "frame_rate",
  "bitrate",
  "latency",
  "audio_bitrate",
  "codec",
];

export const DEFAULT_FIX_PREFERENCES: FixPreferences = {
  rankOrder: RANK_SIGNALS,
  deadStreams: "unlink",
  lowQualityAsDead: false,
};

/** Preferences from settings, with the rank order deduplicated and any
 *  missing signal appended, so an old or edited settings file still ranks
 *  on every signal. */
export function fixPreferencesFrom(
  settings: Pick<
    AppSettings,
    "dispatcharr_rank_order" | "dispatcharr_dead_streams" | "dispatcharr_low_quality_as_dead"
  >,
): FixPreferences {
  const chosen = (settings.dispatcharr_rank_order ?? []).filter((signal) =>
    RANK_SIGNALS.includes(signal),
  );
  const rankOrder = [...new Set([...chosen, ...RANK_SIGNALS])];
  return {
    rankOrder,
    deadStreams: settings.dispatcharr_dead_streams ?? "unlink",
    lowQualityAsDead: settings.dispatcharr_low_quality_as_dead ?? false,
  };
}

/** Same short, non-reversible key fingerprint the backend puts in source
 *  identities (first 12 hex digits of the key's SHA-256). */
export async function apiKeyFingerprint(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest).slice(0, 6), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const PROXY_STREAM_PATH = /\/proxy\/(?:ts|hls)\/stream\//i;
const ENDPOINT_SEGMENTS = new Set(DISPATCHARR_ENDPOINTS.map(([marker]) => marker.slice(1, -1)));

function isProxyStreamUrl(url: string): boolean {
  try {
    return PROXY_STREAM_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Strict check that `url.slice(from)` is a single safe ASCII path segment
 *  (no '/', '?', '#', '\', '%', dot-segments, or control chars). */
function isSimpleProxyTail(url: string, from: number): boolean {
  const len = url.length;
  if (from === len) return true;
  if (
    (len - from === 1 && url.charCodeAt(from) === 46) ||
    (len - from === 2 && url.charCodeAt(from) === 46 && url.charCodeAt(from + 1) === 46)
  ) {
    return false;
  }
  for (let i = from; i < len; i += 1) {
    const c = url.charCodeAt(i);
    if (
      !(
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 45 ||
        c === 46 ||
        c === 95 ||
        c === 126
      )
    ) {
      return false;
    }
  }
  // A trailing endpoint marker takes precedence over the earlier /proxy/.
  return !ENDPOINT_SEGMENTS.has(url.slice(from).toLowerCase());
}

/** The Dispatcharr server behind a plain M3U export, or null. Every channel
 *  must be a proxy URL of that one server: converting replaces the whole
 *  source, so a mixed playlist would lose its other channels. */
export function dispatcharrServerOfProxyPlaylist(preview: PlaylistPreview | null): string | null {
  if (!preview || preview.channels.length === 0 || isDispatcharrPreview(preview)) return null;
  const firstUrl = preview.channels[0].url;
  if (!isProxyStreamUrl(firstUrl)) return null;
  const server = normalizeDispatcharrServer(firstUrl);
  if (!server) return null;

  const tsPrefix = `${server}/proxy/ts/stream/`;
  const hlsPrefix = `${server}/proxy/hls/stream/`;
  const channels = preview.channels;

  for (let i = 1; i < channels.length; i += 1) {
    const url = channels[i].url;
    if (url.startsWith(tsPrefix) && isSimpleProxyTail(url, tsPrefix.length)) {
      continue;
    }
    if (url.startsWith(hlsPrefix) && isSimpleProxyTail(url, hlsPrefix.length)) {
      continue;
    }
    if (!isProxyStreamUrl(url) || normalizeDispatcharrServer(url) !== server) {
      return null;
    }
  }
  return server;
}

// An `x-dispatcharr-*="…"` attribute, not the same text inside a channel title.
const DISPATCHARR_ATTR_RE = /(?:^|\s)x-dispatcharr-[a-z-]+="/;

export function hasDispatcharrExtinf(extinfLine: string): boolean {
  return (
    extinfLine.includes(DISPATCHARR_ATTR_PREFIX) &&
    DISPATCHARR_ATTR_RE.test(getExtinfHeader(extinfLine))
  );
}

/** First value of an `x-dispatcharr-*` attribute, unescaped like the full parser. */
function firstDispatcharrAttr(extinfLine: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)x-dispatcharr-${name}="((?:\\\\.|[^"\\\\])*)"`).exec(
    extinfLine,
  );
  return match ? match[1].replace(/\\(.)/g, "$1") : null;
}

/** Same integer rules as the full parser's `parseStrictInt`. */
function isStrictInt(raw: string | null): boolean {
  if (raw === null || raw.trim().length === 0) return false;
  return Number.isInteger(Number(raw.trim()));
}

const previewHasDispatcharrCache = new WeakMap<PlaylistPreview, boolean>();

/** Cheap check for whether a loaded playlist is a native Dispatcharr source OR
 *  a reopened Dispatcharr M3U export (containing `x-dispatcharr-*` EXTINF attrs).
 *  Result is cached per `PlaylistPreview` object so non-Dispatcharr playlists
 *  avoid scanning again on subsequent renders. */
export function hasDispatcharrSource(
  preview: PlaylistPreview | null,
  resultChunks?: ResultChunks,
): boolean {
  if (preview) {
    if (isDispatcharrPreview(preview)) return true;
    const cached = previewHasDispatcharrCache.get(preview);
    if (cached !== undefined) return cached;
    let found = false;
    const channels = preview.channels;
    for (let i = 0; i < channels.length; i += 1) {
      if (hasDispatcharrExtinf(channels[i].extinf_line)) {
        found = true;
        break;
      }
    }
    previewHasDispatcharrCache.set(preview, found);
    return found;
  }
  if (!resultChunks || resultChunks.length === 0) return false;
  for (let c = 0; c < resultChunks.length; c += 1) {
    const chunk = resultChunks[c];
    for (let i = 0; i < chunk.length; i += 1) {
      if (hasDispatcharrExtinf(chunk[i].extinf_line)) return true;
    }
  }
  return false;
}

export function isDispatcharrPlaceholderFast(result: Pick<ChannelResult, "extinf_line">): boolean {
  if (!result.extinf_line.includes("x-dispatcharr-empty")) return false;
  const loaded = getLoadedDispatcharrModule();
  if (loaded) return loaded.isDispatcharrPlaceholder(result);
  // Match the full parser: first value wins for duplicate attributes, and IDs
  // follow its integer rules.
  const line = result.extinf_line;
  if (firstDispatcharrAttr(line, "empty") !== "1") return false;
  return (
    isStrictInt(firstDispatcharrAttr(line, "channel-id")) &&
    isStrictInt(firstDispatcharrAttr(line, "stream-id"))
  );
}

export type DispatcharrModule = typeof import("./dispatcharr");

let loadedDispatcharrModule: DispatcharrModule | null = null;
let dispatcharrModulePromise: Promise<DispatcharrModule> | null = null;
const dispatcharrModuleListeners = new Set<() => void>();

export function getLoadedDispatcharrModule(): DispatcharrModule | null {
  return loadedDispatcharrModule;
}

export function subscribeDispatcharrModule(listener: () => void): () => void {
  dispatcharrModuleListeners.add(listener);
  return () => {
    dispatcharrModuleListeners.delete(listener);
  };
}

export function loadDispatcharrModule(): Promise<DispatcharrModule> {
  if (loadedDispatcharrModule) return Promise.resolve(loadedDispatcharrModule);
  if (!dispatcharrModulePromise) {
    dispatcharrModulePromise = import("./dispatcharr")
      .then((mod) => {
        loadedDispatcharrModule = mod;
        for (const listener of dispatcharrModuleListeners) {
          listener();
        }
        return mod;
      })
      .catch((error) => {
        dispatcharrModulePromise = null;
        throw error;
      });
  }
  return dispatcharrModulePromise;
}

export function hasDispatcharrWriteInFlight(
  rowStates: Record<number, { kind: string } | undefined>,
): boolean {
  return Object.values(rowStates).some((row) => row?.kind === "writing");
}

export type DispatcharrScanLinkResult<TState> =
  | {
      kind: "ok";
      linked: number[] | null;
      freshState: TState;
      dispatcharrMod: Pick<DispatcharrModule, "dispatcharrLinkedIndices">;
    }
  | { kind: "stale" }
  | { kind: "writing" }
  | { kind: "load_failed"; error: unknown };

/**
 * Loads the full Dispatcharr module for a scan and revalidates the committed
 * playlist generation and scan guards against fresh store state after the async import.
 */
export async function resolveDispatcharrLinkedForScan<
  TState extends {
    playlist: PlaylistPreview | null;
    playlistSourceGeneration: number;
    resultChunks: ResultChunks;
    dispatcharrOrders: Record<number, number[]>;
    dispatcharrRowStates: Record<number, { kind: string } | undefined>;
    scanState: string;
    archiveVerifyRun: unknown;
    archiveGuideTestRunning: boolean;
    runningArchiveProbeCount: number;
    sampleCaptureActive: boolean;
  },
>(options: {
  initialSourceGeneration: number;
  initialSourceIdentity: string | null;
  getState: () => TState;
  isScanActive: (scanState: TState["scanState"]) => boolean;
  loadModule?: () => Promise<Pick<DispatcharrModule, "dispatcharrLinkedIndices">>;
  /** Set false when the caller delegates linked-index computation to `finalizeScanLaunch`. */
  computeLinked?: boolean;
}): Promise<DispatcharrScanLinkResult<TState>> {
  const load = options.loadModule ?? loadDispatcharrModule;
  let mod: Pick<DispatcharrModule, "dispatcharrLinkedIndices">;
  try {
    mod = await load();
  } catch (error) {
    const state = options.getState();
    const identity = state.playlist
      ? (state.playlist.source_identity ?? state.playlist.file_path)
      : null;
    if (
      state.playlistSourceGeneration !== options.initialSourceGeneration ||
      identity !== options.initialSourceIdentity
    )
      return { kind: "stale" };
    return { kind: "load_failed", error };
  }

  const freshState = options.getState();
  const freshIdentity = freshState.playlist
    ? (freshState.playlist.source_identity ?? freshState.playlist.file_path)
    : null;
  if (
    !freshState.playlist ||
    freshState.playlistSourceGeneration !== options.initialSourceGeneration ||
    freshIdentity !== options.initialSourceIdentity ||
    options.isScanActive(freshState.scanState) ||
    freshState.archiveVerifyRun != null ||
    freshState.archiveGuideTestRunning ||
    freshState.runningArchiveProbeCount > 0 ||
    freshState.sampleCaptureActive
  ) {
    return { kind: "stale" };
  }

  if (hasDispatcharrWriteInFlight(freshState.dispatcharrRowStates)) {
    return { kind: "writing" };
  }

  const shouldComputeLinked = options.computeLinked ?? true;
  const linked =
    shouldComputeLinked && hasDispatcharrSource(freshState.playlist, freshState.resultChunks)
      ? mod.dispatcharrLinkedIndices(freshState.resultChunks, freshState.dispatcharrOrders)
      : null;
  return { kind: "ok", linked, freshState, dispatcharrMod: mod };
}

export interface FinalizeScanLaunchState {
  playlist: PlaylistPreview | null;
  playlistSourceGeneration: number;
  resultChunks: ResultChunks;
  dispatcharrOrders: Record<number, number[]>;
  dispatcharrRowStates: Record<number, { kind: string } | undefined>;
  scanState: string;
  archiveVerifyRun: unknown;
  archiveGuideTestRunning: boolean;
  runningArchiveProbeCount: number;
  sampleCaptureActive: boolean;
  channelSearch: string;
  groupFilter: string;
  settings: AppSettings;
  lastAppliedSourceFilter: string;
}

export type FinalizeScanLaunchResult<TState extends FinalizeScanLaunchState> =
  | {
      kind: "ready";
      state: TState;
      playlist: PlaylistPreview;
      linked: number[] | null;
      effectiveSelection: number[];
    }
  | { kind: "stale" }
  | { kind: "writing" }
  | { kind: "blocked_playback" }
  | { kind: "reload_to_scan_linked" }
  | { kind: "selected_streams_removed" };

/**
 * Synchronously revalidates the committed source generation and every scan
 * guard immediately before calling `scan.start(...)` with zero intervening
 * `await`s, computing the scan selection from that exact store snapshot.
 */
export function finalizeScanLaunch<TState extends FinalizeScanLaunchState>(options: {
  initialSourceGeneration: number;
  initialSourceIdentity: string | null;
  explicitSelection: number[];
  /** The applied source filter the explicit selection's indices came from. */
  selectionSourceFilter: string;
  dispatcharrMod: Pick<DispatcharrModule, "dispatcharrLinkedIndices"> | null;
  getState: () => TState;
  isScanActive: (scanState: TState["scanState"]) => boolean;
  playbackHoldsProvider: () => boolean;
}): FinalizeScanLaunchResult<TState> {
  const checkPureGuards = (state: TState): "ok" | "stale" | "writing" => {
    const playlist = state.playlist;
    const identity = playlist ? (playlist.source_identity ?? playlist.file_path) : null;
    if (
      !playlist ||
      state.playlistSourceGeneration !== options.initialSourceGeneration ||
      identity !== options.initialSourceIdentity ||
      options.isScanActive(state.scanState) ||
      state.archiveVerifyRun != null ||
      state.archiveGuideTestRunning ||
      state.runningArchiveProbeCount > 0 ||
      state.sampleCaptureActive ||
      // Another action applied a different source view during launch; the
      // selected indices belong to the old one.
      (options.explicitSelection.length > 0 &&
        state.lastAppliedSourceFilter !== options.selectionSourceFilter)
    ) {
      return "stale";
    }
    if (hasDispatcharrWriteInFlight(state.dispatcharrRowStates)) {
      return "writing";
    }
    return "ok";
  };

  const preConfirm = checkPureGuards(options.getState());
  if (preConfirm !== "ok") {
    return { kind: preConfirm };
  }

  if (options.playbackHoldsProvider()) {
    return { kind: "blocked_playback" };
  }

  const finalState = options.getState();
  const postConfirm = checkPureGuards(finalState);
  if (postConfirm !== "ok") {
    return { kind: postConfirm };
  }

  const playlist = finalState.playlist!;
  const needsDispatcharrLinks = hasDispatcharrSource(playlist, finalState.resultChunks);
  if (needsDispatcharrLinks && !options.dispatcharrMod) {
    return { kind: "stale" };
  }
  const linked =
    needsDispatcharrLinks && options.dispatcharrMod
      ? options.dispatcharrMod.dispatcharrLinkedIndices(
          finalState.resultChunks,
          finalState.dispatcharrOrders,
        )
      : null;

  const linkedSet = linked ? new Set(linked) : null;
  const visibleSelected = new Set<number>();
  if (options.explicitSelection.length > 0) {
    for (const chunk of finalState.resultChunks) {
      for (const row of chunk) {
        if (
          (!finalState.settings.hide_vod_content || row.content_type === "live") &&
          (finalState.groupFilter === "all" || row.group === finalState.groupFilter)
        ) {
          visibleSelected.add(row.index);
        }
      }
    }
    if (!options.explicitSelection.some((index) => visibleSelected.has(index))) {
      return { kind: "stale" };
    }
  }
  const effectiveSelection =
    options.explicitSelection.length > 0
      ? options.explicitSelection.filter(
          (index) => visibleSelected.has(index) && (!linkedSet || linkedSet.has(index)),
        )
      : (linked ?? []);

  if (linked && linked.length === 0 && options.explicitSelection.length === 0) {
    return { kind: "reload_to_scan_linked" };
  }
  if (options.explicitSelection.length > 0 && effectiveSelection.length === 0) {
    return { kind: "selected_streams_removed" };
  }

  return {
    kind: "ready",
    state: finalState,
    playlist,
    linked,
    effectiveSelection,
  };
}
