import { isResultChunks, type ResultList } from "../hooks/useScan.helpers";
import type { ChannelResult, PlaylistScore } from "./types";

export interface QualityBuckets {
  uhd4k: number;
  hd1080: number;
  hd720: number;
  sd: number;
}

export interface PlaylistReportMetrics {
  latencyStats: {
    average: number | null;
    p50: number | null;
  };
  quality: {
    aliveCount: number;
    buckets: QualityBuckets;
    codecEntries: Array<[string, number]>;
  };
  liveScore: PlaylistScore | null;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function clampScore10(value: number): number {
  return Math.max(0, Math.min(10, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function swap(values: number[], a: number, b: number): void {
  const tmp = values[a];
  values[a] = values[b];
  values[b] = tmp;
}

function isAsciiNonSpace(code: number): boolean {
  return code > 0x20 && code < 0x7f;
}

/**
 * In-place 3-way Introselect: rearranges `values` so that `values[k]` holds the
 * k-th smallest element, every element before `k` is `<= values[k]`, and every
 * element after `k` is `>= values[k]`.
 *
 * Uses a deterministic pseudo-random median-of-three pivot + 3-way Dutch
 * National Flag partition (linear on duplicate-heavy and rise-then-fall inputs),
 * with an Introselect work budget that falls back to native `Float64Array.sort()`
 * on the remaining subrange to guarantee O(N log N) worst-case time.
 */
function quickselectInPlace(values: number[], k: number): number {
  let left = 0;
  let right = values.length - 1;
  let seed = (values.length ^ 0x9e3779b9) >>> 0;
  const maxIterations = Math.max(16, Math.ceil(Math.log2(values.length + 1)) * 3);
  const workBudget = values.length * 6;
  let iterations = 0;
  let workDone = 0;

  while (left < right) {
    const span = right - left + 1;
    if (iterations >= maxIterations || workDone > workBudget) {
      const slice = new Float64Array(span);
      for (let idx = 0; idx < span; idx += 1) {
        slice[idx] = values[left + idx];
      }
      slice.sort();
      for (let idx = 0; idx < span; idx += 1) {
        values[left + idx] = slice[idx];
      }
      return values[k];
    }
    iterations += 1;
    workDone += span;

    // Median of three using a pseudo-random interior probe to defeat structured
    // adversarial sequences (e.g., rise-then-fall / organ-pipe).
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const probe = left + (seed % span);
    if (values[probe] < values[left]) swap(values, left, probe);
    if (values[right] < values[left]) swap(values, left, right);
    if (values[probe] < values[right]) swap(values, probe, right);
    const pivot = values[right];

    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const current = values[i];
      if (current < pivot) {
        swap(values, lt, i);
        lt += 1;
        i += 1;
      } else if (current > pivot) {
        swap(values, i, gt);
        gt -= 1;
      } else {
        i += 1;
      }
    }

    if (k < lt) {
      right = lt - 1;
    } else if (k > gt) {
      left = gt + 1;
    } else {
      return values[k];
    }
  }

  return values[k];
}

/**
 * O(N) median using in-place Quickselect. Mutates `values` (caller owns the array).
 */
export function quickselectMedianInPlace(values: number[]): number | null {
  const n = values.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  const upper = quickselectInPlace(values, mid);
  if (n % 2 === 1) {
    return upper;
  }
  let lower = values[0];
  for (let i = 1; i < mid; i += 1) {
    if (values[i] > lower) lower = values[i];
  }
  return (lower + upper) / 2;
}

function isHdOrUhd(result: ChannelResult): boolean {
  if (typeof result.width === "number" && typeof result.height === "number") {
    if (result.width >= 1280 && result.height >= 720) return true;
  }
  const resolution = result.resolution?.toLowerCase() ?? "";
  return (
    resolution.includes("720") ||
    resolution.includes("1080") ||
    resolution.includes("1440") ||
    resolution.includes("2160") ||
    resolution.includes("4k") ||
    resolution.includes("uhd")
  );
}

function qualityBucket(result: ChannelResult): keyof QualityBuckets {
  if (typeof result.width === "number" && typeof result.height === "number") {
    if (result.width >= 3840 || result.height >= 2160) return "uhd4k";
    if (result.width >= 1920 || result.height >= 1080) return "hd1080";
    if (result.width >= 1280 || result.height >= 720) return "hd720";
    return "sd";
  }

  const resolution = result.resolution?.toLowerCase() ?? "";
  if (resolution.includes("2160") || resolution.includes("4k") || resolution.includes("uhd"))
    return "uhd4k";
  if (resolution.includes("1080")) return "hd1080";
  if (resolution.includes("720")) return "hd720";
  return "sd";
}

const CODEC_TIER_CACHE = new Map<string, number>();

function codecTier(codec: string | null): number {
  if (!codec) return 0.4;
  const cached = CODEC_TIER_CACHE.get(codec);
  if (cached !== undefined) return cached;
  const value = codec.toLowerCase();
  let tier = 0.5;
  if (value.length === 0) {
    tier = 0.4;
  } else if (
    value.includes("hevc") ||
    value.includes("h265") ||
    value.includes("h.265") ||
    value.includes("av1")
  ) {
    tier = 1;
  } else if (value.includes("h264") || value.includes("h.264") || value.includes("avc")) {
    tier = 0.8;
  } else if (value.includes("mpeg") || value.includes("vp9")) {
    tier = 0.6;
  }
  if (CODEC_TIER_CACHE.size < 256) {
    CODEC_TIER_CACHE.set(codec, tier);
  }
  return tier;
}

/**
 * Single-pass report aggregation over chunked or flat scan results.
 * Computes latency average & p50 (Quickselect O(N)), video quality buckets +
 * codec breakdown, and (when `computeScore` is true) live playlist score.
 */
export function computePlaylistReportMetrics(
  results: ResultList,
  totalChannels: number,
  computeScore: boolean,
): PlaylistReportMetrics {
  const aliveLatencies: number[] = [];
  let latencySum = 0;
  let aliveCount = 0;
  const buckets: QualityBuckets = { uhd4k: 0, hd1080: 0, hd720: 0, sd: 0 };
  const codecs = new Map<string, number>();

  const shouldScore = computeScore && totalChannels > 0;
  const seenRawGroups = shouldScore ? new Set<string>() : null;
  const uniqueGroups = shouldScore ? new Set<string>() : null;
  let epgCount = 0;
  let hdCount = 0;
  let codecTierSum = 0;
  let fpsKnown = 0;
  let fpsGood = 0;

  const visitResult = (result: ChannelResult) => {
    if (shouldScore) {
      const rawGroup = result.group;
      if (rawGroup.length > 0 && seenRawGroups && !seenRawGroups.has(rawGroup)) {
        seenRawGroups.add(rawGroup);
        const normalized = rawGroup.trim().toLowerCase();
        if (normalized.length > 0) uniqueGroups?.add(normalized);
      }
      const tvgId = result.tvg_id;
      if (
        tvgId !== null &&
        tvgId.length > 0 &&
        (isAsciiNonSpace(tvgId.charCodeAt(0)) || tvgId.trim().length > 0)
      ) {
        epgCount += 1;
      }
    }

    if (result.status !== "alive") {
      return;
    }

    aliveCount += 1;
    const latency = result.latency_ms;
    if (typeof latency === "number") {
      aliveLatencies.push(latency);
      latencySum += latency;
    }

    buckets[qualityBucket(result)] += 1;
    // "" groups channels without a codec; labelled at render.
    const rawCodec = result.codec;
    const codec =
      rawCodec === null
        ? ""
        : rawCodec.length > 0 &&
            isAsciiNonSpace(rawCodec.charCodeAt(0)) &&
            isAsciiNonSpace(rawCodec.charCodeAt(rawCodec.length - 1))
          ? rawCodec
          : rawCodec.trim();
    codecs.set(codec, (codecs.get(codec) ?? 0) + 1);

    if (shouldScore) {
      if (isHdOrUhd(result)) hdCount += 1;
      codecTierSum += codecTier(rawCodec);
      if (typeof result.fps === "number") {
        fpsKnown += 1;
        if (result.fps >= 25) fpsGood += 1;
      }
    }
  };

  if (isResultChunks(results)) {
    for (let c = 0; c < results.length; c += 1) {
      const chunk = results[c];
      for (let i = 0; i < chunk.length; i += 1) {
        visitResult(chunk[i]);
      }
    }
  } else {
    for (let i = 0; i < results.length; i += 1) {
      visitResult(results[i]);
    }
  }

  const latencyCount = aliveLatencies.length;
  const average = latencyCount > 0 ? latencySum / latencyCount : null;
  const p50 = quickselectMedianInPlace(aliveLatencies);

  let liveScore: PlaylistScore | null = null;
  if (shouldScore) {
    const pingScore = clampScore10(p50 == null ? 0 : ((1200 - p50) / 1100) * 10);
    const aliveRatio = aliveCount / totalChannels;
    const diversity = clamp01((uniqueGroups?.size ?? 0) / 20);
    const epgCoverage = epgCount / totalChannels;
    const contentScore = clampScore10(
      (aliveRatio * 0.6 + diversity * 0.2 + epgCoverage * 0.2) * 10,
    );

    let qualityScore = 0;
    if (aliveCount > 0) {
      const hdRatio = hdCount / aliveCount;
      const codecAvg = codecTierSum / aliveCount;
      const fpsRatio = fpsKnown === 0 ? 0 : fpsGood / fpsKnown;
      qualityScore = clampScore10((hdRatio * 0.5 + codecAvg * 0.3 + fpsRatio * 0.2) * 10);
    }

    const overall = clampScore10(pingScore * 0.25 + contentScore * 0.4 + qualityScore * 0.35);
    liveScore = {
      overall: round1(overall),
      ping: round1(pingScore),
      content: round1(contentScore),
      quality: round1(qualityScore),
    };
  }

  return {
    latencyStats: { average, p50 },
    quality: {
      aliveCount,
      buckets,
      codecEntries: Array.from(codecs.entries()).sort((a, b) => b[1] - a[1]),
    },
    liveScore,
  };
}
