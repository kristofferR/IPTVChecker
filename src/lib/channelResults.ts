import { getExtinfAttribute } from "./extinf";
import type { StreamMetadata } from "./playbackMeta";
import type { Channel, ChannelResult } from "./types";

// Keep frontend pending-result IDs aligned with the backend parser.
export function getChannelIdFromUrl(url: string): string {
  if (url.length === 0) {
    return "Unknown";
  }

  const slash = url.lastIndexOf("/");
  const segment = slash === -1 ? url : url.slice(slash + 1);
  if (segment.length === 0) {
    return "Unknown";
  }

  return segment.includes(".ts") ? segment.replace(".ts", "") : segment;
}

export function getChannelErrorReason(result: Pick<ChannelResult, "error_reason">): string | null {
  return result.error_reason?.trim() || null;
}

export function getScreenshotErrorReason(
  result: Pick<ChannelResult, "screenshot_error_reason">,
): string | null {
  return result.screenshot_error_reason?.trim() || null;
}

export function toCommandChannelResult(result: ChannelResult): ChannelResult {
  return {
    ...result,
    error_reason: result.error_reason ?? null,
  };
}

export function toPendingChannelResult(channel: Channel): ChannelResult {
  return {
    index: channel.index,
    playlist: channel.playlist,
    name: channel.name,
    group: channel.group,
    language: channel.language,
    tvg_id: channel.tvg_id,
    tvg_name: channel.tvg_name,
    tvg_logo: channel.tvg_logo,
    tvg_chno: channel.tvg_chno,
    catchup: channel.catchup,
    catchup_days: channel.catchup_days,
    catchup_source: channel.catchup_source,
    url: channel.url,
    content_type: channel.content_type,
    extinf_line: channel.extinf_line,
    metadata_lines: channel.metadata_lines,
    status: "pending",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
    hdr_format: null,
    video_bitrate: null,
    audio_bitrate: null,
    audio_codec: null,
    audio_channel_layout: null,
    audio_only: false,
    screenshot_path: null,
    screenshot_error_reason: null,
    probe_error_reason: null,
    sample_clip_path: null,
    sample_clip_format: null,
    label_mismatches: [],
    low_framerate: false,
    frozen_video: false,
    low_bitrate: false,
    error_message: null,
    channel_id: getChannelIdFromUrl(channel.url),
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
  };
}

/** The quality a name claims, mirroring the backend's `check_label_mismatch`. */
export function labelClaim(name: string): "4K" | "1080p" | "HD" | null {
  const normalizedName = name.normalize("NFKC").toLowerCase();
  if (normalizedName.includes("4k") || normalizedName.includes("uhd")) return "4K";
  if (normalizedName.includes("1080p") || normalizedName.includes("fhd")) return "1080p";
  if (/(^|[^a-z0-9])hd([^a-z0-9]|$)/.test(normalizedName)) return "HD";
  return null;
}

/** The name a row's quality label is read from: a Dispatcharr row's title is
 *  its channel's name, so the provider stream name carries the label. */
export function labelSourceName(result: Pick<ChannelResult, "name" | "extinf_line">): string {
  return getExtinfAttribute(result.extinf_line, "x-dispatcharr-stream-name") ?? result.name;
}

export function getLabelMismatches(channelName: string, resolution: string): string[] {
  switch (labelClaim(channelName)) {
    case "4K":
      return resolution === "4K" ? [] : [`Expected 4K, got ${resolution}`];
    case "1080p":
      return resolution === "1080p" ? [] : [`Expected 1080p, got ${resolution}`];
    case "HD":
      return resolution === "1080p" || resolution === "720p"
        ? []
        : [`Expected 720p or 1080p, got ${resolution}`];
    case null:
      return resolution === "4K" ? ["4K channel not labeled as such"] : [];
  }
}

/** Apply facts established by successful in-app playback without replacing
 * richer values from a previous backend scan. */
export function mergeSuccessfulPlaybackResult(
  result: ChannelResult,
  metadata: StreamMetadata | null,
  lowFpsThreshold: number,
): ChannelResult {
  let changed = result.status !== "alive";
  const updated: ChannelResult = changed ? { ...result, status: "alive" } : { ...result };

  if (result.probe_error_reason != null) {
    updated.probe_error_reason = null;
    changed = true;
  }

  if (!metadata) return changed ? updated : result;

  const mergeMissing = <Key extends keyof ChannelResult>(
    key: Key,
    value: ChannelResult[Key] | null,
  ) => {
    if (value != null && result[key] == null) {
      updated[key] = value;
      changed = true;
    }
  };

  mergeMissing("width", metadata.width);
  mergeMissing("height", metadata.height);
  mergeMissing("resolution", metadata.resolution);
  mergeMissing("codec", metadata.codec);
  mergeMissing("fps", metadata.fps);
  mergeMissing("latency_ms", metadata.latencyMs);
  mergeMissing("hdr_format", metadata.hdrFormat);
  mergeMissing("video_bitrate", metadata.videoBitrate);
  mergeMissing("audio_codec", metadata.audioCodec);
  mergeMissing("audio_bitrate", metadata.audioBitrate);
  mergeMissing("audio_channel_layout", metadata.audioChannelLayout);

  if (metadata.audioOnly && !result.audio_only) {
    updated.audio_only = true;
    changed = true;
  }

  if (result.fps == null && metadata.fps != null) {
    updated.low_framerate = metadata.fps <= lowFpsThreshold;
  }
  if (result.resolution == null && metadata.resolution && result.label_mismatches.length === 0) {
    const labelMismatches = getLabelMismatches(labelSourceName(result), metadata.resolution);
    if (labelMismatches.length > 0) {
      updated.label_mismatches = labelMismatches;
    }
  }

  return changed ? updated : result;
}

export function resetChannelResultForRescan(result: ChannelResult): ChannelResult {
  return {
    ...result,
    status: "pending",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
    hdr_format: null,
    video_bitrate: null,
    audio_bitrate: null,
    audio_codec: null,
    audio_channel_layout: null,
    audio_only: false,
    screenshot_path: null,
    screenshot_error_reason: null,
    probe_error_reason: null,
    sample_clip_path: null,
    sample_clip_format: null,
    label_mismatches: [],
    low_framerate: false,
    frozen_video: false,
    low_bitrate: false,
    error_message: null,
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
  };
}
