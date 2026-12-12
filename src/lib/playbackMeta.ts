import type { ChannelResult, PlaylistPreview } from "./types";

export type PlayerState = "idle" | "loading" | "playing" | "error";

export interface StreamMetadata {
  width: number | null;
  height: number | null;
  resolution: string | null;
  codec: string | null;
  fps: number | null;
  latencyMs: number | null;
  hdrFormat: string | null;
  videoBitrate: string | null;
  audioCodec: string | null;
  audioBitrate: string | null;
  audioChannelLayout: string | null;
  audioOnly: boolean;
}

/** Active catch-up playback: which channel, where in its archive, and the
 * seekable window. Present only while playing an archive URL. */
export interface ArchiveSession {
  baseResult: ChannelResult;
  /** Exact synthetic URL currently loaded by the player. */
  url: string;
  /** Where the current archive URL starts, epoch seconds. */
  startEpochS: number;
  /** Earliest seekable point (programme start or the picked time). */
  windowStartEpochS: number;
  /** Latest seekable point (programme end, clamped to launch time). */
  windowEndEpochS: number;
  title: string | null;
}

export interface ArchivePlayOptions {
  startEpochS: number;
  /** Programme end; defaults to now (watch from start up to live edge). */
  endEpochS?: number;
  title?: string;
}

export function isSingleConnectionPlaylist(
  playlist: Pick<
    PlaylistPreview,
    "single_provider" | "xtream_max_connections" | "dispatcharr_limited_accounts"
  > | null,
): boolean {
  if (!playlist) return false;
  if (playlist.dispatcharr_limited_accounts) return true;
  if (playlist.xtream_max_connections != null) {
    return playlist.xtream_max_connections === 1;
  }
  return playlist.single_provider;
}
