import { getFormatLocale, isolateLtr, type MessageKey, t } from "../i18n";
import type { ChannelResult, ChannelStatus } from "./types";

const STATUS_METADATA: Record<
  ChannelStatus,
  {
    label: Extract<MessageKey, `format.status.${string}`>;
    color: string;
    background: string;
    icon: string;
    dot: string;
  }
> = {
  alive: {
    label: "format.status.alive",
    color: "text-green-400",
    background: "bg-green-500/10 text-green-400 border-green-500/20",
    icon: "✓",
    dot: "bg-green-500",
  },
  drm: {
    label: "format.status.drm",
    color: "text-cyan-400",
    background: "bg-cyan-500/10 text-cyan-400 border-cyan-500/20",
    icon: "⚿",
    dot: "bg-cyan-500",
  },
  dead: {
    label: "format.status.dead",
    color: "text-red-400",
    background: "bg-red-500/10 text-red-400 border-red-500/20",
    icon: "✕",
    dot: "bg-red-500",
  },
  placeholder: {
    label: "format.status.placeholder",
    color: "text-orange-400",
    background: "bg-orange-500/10 text-orange-400 border-orange-500/20",
    icon: "▪",
    dot: "bg-orange-500",
  },
  geoblocked: {
    label: "format.status.geoblocked",
    color: "text-yellow-400",
    background: "bg-yellow-500/10 text-yellow-400 border-yellow-500/20",
    icon: "🔒",
    dot: "bg-yellow-500",
  },
  geoblocked_confirmed: {
    label: "format.status.geoblockedConfirmed",
    color: "text-yellow-400",
    background: "bg-yellow-500/10 text-yellow-400 border-yellow-500/20",
    icon: "🔒",
    dot: "bg-yellow-500",
  },
  geoblocked_unconfirmed: {
    label: "format.status.geoblockedUnconfirmed",
    color: "text-yellow-400",
    background: "bg-yellow-500/10 text-yellow-400 border-yellow-500/20",
    icon: "🔒",
    dot: "bg-yellow-500",
  },
  checking: {
    label: "format.status.checking",
    color: "text-blue-400",
    background: "bg-blue-500/10 text-blue-400 border-blue-500/20",
    icon: "⟳",
    dot: "bg-blue-500",
  },
  pending: {
    label: "format.status.pending",
    color: "text-text-tertiary",
    background: "bg-zinc-500/10 text-text-tertiary border-zinc-500/20",
    icon: "·",
    dot: "bg-zinc-400",
  },
};

export function statusLabel(status: ChannelStatus): string {
  return t(STATUS_METADATA[status].label);
}

export function statusColor(status: ChannelStatus): string {
  return STATUS_METADATA[status].color;
}

export function statusBgColor(status: ChannelStatus): string {
  return STATUS_METADATA[status].background;
}

export function statusIcon(status: ChannelStatus): string {
  return STATUS_METADATA[status].icon;
}

/** Shows the backend's fixed English "N kbps" video bitrate in the UI's unit. */
export function formatVideoBitrate(value: string): string {
  const kbps = /^(\d+(?:\.\d+)?) kbps$/.exec(value);
  return kbps ? t("format.kbps", { value: kbps[1] }) : value;
}

export function formatVideoInfo(result: ChannelResult): string {
  const parts: string[] = [];
  if (result.resolution && result.resolution !== "Unknown") {
    const res = result.fps ? `${result.resolution}${result.fps}` : result.resolution;
    parts.push(res);
  }
  if (result.codec && result.codec !== "Unknown") {
    parts.push(result.codec);
  }
  if (result.hdr_format) {
    parts.push(result.hdr_format);
  }
  const base = parts.length > 0 ? parts.join(" ") : "—";
  if (
    result.video_bitrate &&
    result.video_bitrate !== "Unknown" &&
    result.video_bitrate !== "N/A"
  ) {
    // One left-to-right technical value, even with a right-to-left bitrate unit.
    return isolateLtr(`${base} (${formatVideoBitrate(result.video_bitrate)})`);
  }
  return base;
}

export function statusDotColor(status: ChannelStatus): string {
  return STATUS_METADATA[status].dot;
}

export function formatAudioInfo(result: ChannelResult): string {
  const parts: string[] = [];
  if (result.audio_bitrate) {
    parts.push(t("format.kbps", { value: result.audio_bitrate }));
  }
  if (result.audio_codec && result.audio_codec !== "Unknown") {
    parts.push(result.audio_codec);
  }
  if (result.audio_channel_layout) {
    parts.push(result.audio_channel_layout);
  }
  return parts.length > 0 ? parts.join(" ") : "—";
}

export function resolveResolutionLabel(width: number, height: number): string {
  if (width >= 3840 && height >= 2160) return "4K";
  if (width >= 1920 && height >= 1080) return "1080p";
  if (width >= 1280 && height >= 720) return "720p";
  if (width >= 854 && height >= 480) return "480p";
  return "SD";
}

const CODEC_MAP: [RegExp, string][] = [
  [/^avc1/i, "H264"],
  [/^h\.?264$/i, "H264"],
  [/^hvc1/i, "HEVC"],
  [/^hev/i, "HEVC"],
  [/^hevc$/i, "HEVC"],
  [/^vp0?9/i, "VP9"],
  [/^vp0?8/i, "VP8"],
  [/^av01/i, "AV1"],
  [/^mp4a/i, "AAC"],
  [/^aac$/i, "AAC"],
  [/^opus$/i, "Opus"],
  [/^mp3$/i, "MP3"],
  [/^flac$/i, "FLAC"],
  [/^vorbis$/i, "Vorbis"],
  [/^ac-?3/i, "AC3"],
  [/^ec-?3/i, "EAC3"],
  [/^e-?ac-?3/i, "EAC3"],
];

export function normalizeCodecName(raw: string): string {
  for (const [pattern, name] of CODEC_MAP) {
    if (pattern.test(raw)) return name;
  }
  return raw.toUpperCase();
}

// Newest generation first. Names are matched as prefixes after uppercasing and
// dropping punctuation, so "hevc", "hev1", "H.265" and "avc1.64001f" all rank.
const CODEC_GENERATIONS: string[][] = [
  ["AV2"],
  ["AV1", "AV01"],
  ["VVC", "H266"],
  ["HEVC", "HEV1", "HVC1", "H265"],
  ["VP9", "VP09"],
  ["H264", "AVC"],
  ["VP8", "VP08"],
  ["MPEG4"],
  ["MPEG2"],
  ["MPEG1"],
];

/** Number of distinct non-null codec ranks (0..CODEC_GENERATIONS.length inclusive). */
export const CODEC_RANK_COUNT = CODEC_GENERATIONS.length + 1;

const CODEC_RANK_CACHE_LIMIT = 512;
const codecRankCache = new Map<string, number | null>();

/** Sort rank for a video codec: lower is newer. Unlisted codecs rank after listed ones. */
export function codecRank(value: string | null): number | null {
  if (!value) return null;
  const cached = codecRankCache.get(value);
  if (cached !== undefined) return cached;

  const normalized = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  let result: number | null;
  if (!normalized || normalized === "UNKNOWN") {
    result = null;
  } else {
    let found = CODEC_GENERATIONS.length;
    outer: for (let i = 0; i < CODEC_GENERATIONS.length; i += 1) {
      const names = CODEC_GENERATIONS[i];
      for (let j = 0; j < names.length; j += 1) {
        if (normalized.startsWith(names[j])) {
          found = i;
          break outer;
        }
      }
    }
    result = found;
  }

  if (codecRankCache.size >= CODEC_RANK_CACHE_LIMIT) {
    const oldest = codecRankCache.keys().next().value;
    if (oldest !== undefined) codecRankCache.delete(oldest);
  }
  codecRankCache.set(value, result);
  return result;
}

const NUMBER_FORMAT_CACHE_LIMIT = 64;
const numberFormats = new Map<string, Intl.NumberFormat>();
const fixedFormats = new Map<string, Intl.NumberFormat>();

/** Returns a cached `Intl.NumberFormat` for the current (or given) locale and options. */
export function getCachedNumberFormat(
  options?: Intl.NumberFormatOptions,
  locale: string = getFormatLocale(),
): Intl.NumberFormat {
  const key = options ? `${locale}|${JSON.stringify(options)}` : locale;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, options);
    if (numberFormats.size >= NUMBER_FORMAT_CACHE_LIMIT) {
      const oldest = numberFormats.keys().next().value;
      if (oldest !== undefined) numberFormats.delete(oldest);
    }
    numberFormats.set(key, format);
  }
  return format;
}

/** Formats a number using a shared cached `Intl.NumberFormat`. */
export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  locale: string = getFormatLocale(),
): string {
  return getCachedNumberFormat(options, locale).format(value);
}

/** Locale-aware `value.toFixed(digits)`, without digit grouping. */
function formatFixed(value: number, digits: number): string {
  const locale = getFormatLocale();
  const key = `${locale}:${digits}`;
  let format = fixedFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    if (fixedFormats.size >= NUMBER_FORMAT_CACHE_LIMIT) {
      const oldest = fixedFormats.keys().next().value;
      if (oldest !== undefined) fixedFormats.delete(oldest);
    }
    fixedFormats.set(key, format);
  }
  return format.format(value);
}

const BYTE_UNITS = [
  "format.bytes.kb",
  "format.bytes.mb",
  "format.bytes.gb",
  "format.bytes.tb",
] as const;

/** Human-readable byte count, e.g. "12.3 MB". */
export function formatBytes(totalBytes: number): string {
  if (totalBytes < 1024) return t("format.bytes.b", { value: formatFixed(totalBytes, 0) });
  let value = totalBytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return t(BYTE_UNITS[unitIndex], { value: formatFixed(value, 1) });
}

/** Stream latency, e.g. "450 ms" or "2.3 s". */
export function formatLatency(latencyMs: number): string {
  if (latencyMs < 1000) {
    return t("format.milliseconds", { value: formatFixed(latencyMs, 0) });
  }
  return t("format.seconds", { value: formatFixed(latencyMs / 1000, 1) });
}
