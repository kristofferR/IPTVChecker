import {
  chunkedResultAt,
  countResultList,
  flattenResultChunks,
  isResultChunks,
  type ResultChunks,
  type ResultList,
  type ResultPositionIndex,
  type ScanStatusCounts,
} from "../hooks/useScan.helpers";
import { archiveSortValue, hasArchive } from "./archive";
import type { ArchiveProbeEntry } from "./archiveProbe";
import { type ArchiveVerdict, archiveVerdict } from "./archiveVerification";
import { getChannelErrorReason } from "./channelResults";
import { CODEC_RANK_COUNT, codecRank } from "./format";
import type { ChannelResult, ChannelStatus } from "./types";

export type ArchiveProbes = Record<number, ArchiveProbeEntry>;

/** Status-filter values that select catch-up channels by verification verdict. */
export const CATCHUP_VERDICT_FILTERS: Record<string, ArchiveVerdict> = {
  catchup_real: "verified",
  catchup_shallower: "shallower",
  catchup_fake: "fake",
  catchup_untested: "advertised",
};

export function isCatchupStatusFilter(statusFilter: string): boolean {
  return statusFilter === "catchup" || statusFilter in CATCHUP_VERDICT_FILTERS;
}

export type SortField =
  | "index"
  | "playlist"
  | "name"
  | "url"
  | "group"
  | "status"
  | "resolution"
  | "codec"
  | "hdr"
  | "fps"
  | "latency"
  | "bitrate"
  | "audio"
  | "audio_codec"
  | "audio_layout"
  | "catchup"
  | "error";

export type StaticSortField = "name" | "group" | "playlist" | "url";

export function isStaticSortField(field: SortField): field is StaticSortField {
  return field === "name" || field === "group" || field === "playlist" || field === "url";
}

export type SortDirection = "asc" | "desc";

export type SearchTextCache = WeakMap<ChannelResult, string>;

export interface StatusOptionCounts {
  [key: string]: number;
  all: number;
  alive: number;
  drm: number;
  dead: number;
  placeholder: number;
  geoblocked: number;
  mislabeled: number;
  audio_only: number;
  frozen_video: number;
  low_bitrate: number;
  duplicates: number;
  pending: number;
  catchup: number;
  catchup_real: number;
  catchup_shallower: number;
  catchup_fake: number;
  catchup_untested: number;
}

export interface PrecomputedStatusCountContext {
  statusCounts: ScanStatusCounts;
  positions?: ResultPositionIndex;
}

const STATUS_BUCKET: Record<ChannelStatus, number> = {
  alive: 0,
  drm: 1,
  geoblocked: 2,
  geoblocked_confirmed: 2,
  geoblocked_unconfirmed: 2,
  placeholder: 3,
  dead: 4,
  checking: 5,
  pending: 6,
};
const STATUS_BUCKET_COUNT = 7;

const RES_ORDER: Record<string, number> = {
  "4K": 0,
  "1080p": 1,
  "720p": 2,
  SD: 3,
  Unknown: 4,
};
const RES_BUCKET_COUNT = 5;

function hasOwnKeys(obj: object | undefined): boolean {
  if (!obj) return false;
  for (const _ in obj) {
    return true;
  }
  return false;
}

/** Zero-regex ASCII digit scanner matching `trimmed.match(/\d+(\.\d+)?/)` + `parseFloat`. */
function parseBitrateKbps(value: string | null): number | null {
  if (!value) return null;
  const len = value.length;
  let i = 0;
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) break;
    i += 1;
  }
  if (i === len) return null;

  const start = i;
  let intVal = 0;
  let digits = 0;
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) break;
    intVal = intVal * 10 + (code - 48);
    digits += 1;
    i += 1;
  }

  let hasFraction = false;
  if (i + 1 < len && value.charCodeAt(i) === 46) {
    const nextCode = value.charCodeAt(i + 1);
    if (nextCode >= 48 && nextCode <= 57) {
      hasFraction = true;
      i += 2;
      while (i < len) {
        const code = value.charCodeAt(i);
        if (code < 48 || code > 57) break;
        i += 1;
      }
    }
  }

  if (!hasFraction && digits <= 15) {
    return intVal;
  }
  const numeric = Number.parseFloat(value.slice(start, i));
  return Number.isFinite(numeric) ? numeric : null;
}

const AUDIO_LAYOUT_CACHE_LIMIT = 128;
const audioLayoutCache = new Map<string, number | null>();

function parseAudioLayout(value: string | null | undefined): number | null {
  if (!value) return null;
  const cached = audioLayoutCache.get(value);
  if (cached !== undefined) return cached;

  const trimmed = value.trim().toLowerCase();
  let parsed: number | null;
  if (!trimmed) {
    parsed = null;
  } else if (trimmed === "stereo") {
    parsed = 2;
  } else if (trimmed === "mono") {
    parsed = 1;
  } else {
    const numeric = trimmed.endsWith(" ch")
      ? Number.parseFloat(trimmed.slice(0, -3))
      : Number.parseFloat(trimmed);
    parsed = Number.isFinite(numeric) ? numeric : null;
  }

  if (audioLayoutCache.size >= AUDIO_LAYOUT_CACHE_LIMIT) {
    const oldest = audioLayoutCache.keys().next().value;
    if (oldest !== undefined) audioLayoutCache.delete(oldest);
  }
  audioLayoutCache.set(value, parsed);
  return parsed;
}

function compareOptionalNumber(
  left: number | null,
  right: number | null,
  dir: 1 | -1,
  leftIndex: number,
  rightIndex: number,
): number {
  if (left == null && right == null) {
    return (leftIndex - rightIndex) * dir;
  }
  if (left == null) return 1;
  if (right == null) return -1;
  if (left === right) {
    return (leftIndex - rightIndex) * dir;
  }
  return (left - right) * dir;
}

// 20 bits for position (supports up to 1,048,575 channels) + 32 bits for scaled
// non-negative value (scale 10 -> up to 400,000,000.0): max packed integer is
// 4.19e15 < Number.MAX_SAFE_INTEGER (9.007e15), so IEEE-754 Float64 is exact.
const PACKED_POS_STRIDE = 1_048_576; // 2^20
const PACKED_SCALE = 10;
const PACKED_MAX_RAW = 400_000_000;
const PACKED_MAX_SCALED = PACKED_MAX_RAW * PACKED_SCALE; // 4,000,000,000

function isStrictlyIncreasingIndex(results: readonly ChannelResult[]): boolean {
  let prev = results[0].index;
  for (let i = 1; i < results.length; i += 1) {
    const idx = results[i].index;
    if (idx <= prev) return false;
    prev = idx;
  }
  return true;
}

function sortByOptionalNumberPacked(
  results: ChannelResult[],
  dir: 1 | -1,
  valueFor: (result: ChannelResult) => number | null,
): ChannelResult[] {
  const n = results.length;
  const values = new Array<number | null>(n);
  let monotonic = n <= PACKED_POS_STRIDE;
  let canPack = monotonic;
  let prevIndex = -Infinity;
  let nonNullCount = 0;

  for (let i = 0; i < n; i += 1) {
    const result = results[i];
    if (monotonic) {
      if (result.index <= prevIndex) {
        monotonic = false;
        canPack = false;
      } else {
        prevIndex = result.index;
      }
    }
    const val = valueFor(result);
    values[i] = val;
    if (val != null) {
      nonNullCount += 1;
      if (canPack) {
        const scaled = val * PACKED_SCALE;
        const rounded = Math.round(scaled);
        if (val < 0 || val > PACKED_MAX_RAW || rounded / PACKED_SCALE !== val) {
          canPack = false;
        }
      }
    }
  }

  if (canPack) {
    const packed = new Float64Array(nonNullCount);
    const nullCount = n - nonNullCount;
    const nullPositions = new Int32Array(nullCount);
    let pIdx = 0;
    let nIdx = 0;
    const lastPos = n - 1;

    if (dir === 1) {
      for (let i = 0; i < n; i += 1) {
        const val = values[i];
        if (val == null) {
          nullPositions[nIdx] = i;
          nIdx += 1;
        } else {
          packed[pIdx] = Math.round(val * PACKED_SCALE) * PACKED_POS_STRIDE + i;
          pIdx += 1;
        }
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        const val = values[i];
        if (val == null) {
          nullPositions[nIdx] = i;
          nIdx += 1;
        } else {
          packed[pIdx] =
            (PACKED_MAX_SCALED - Math.round(val * PACKED_SCALE)) * PACKED_POS_STRIDE +
            (lastPos - i);
          pIdx += 1;
        }
      }
    }

    packed.sort();

    const out = new Array<ChannelResult>(n);
    if (dir === 1) {
      for (let i = 0; i < nonNullCount; i += 1) {
        out[i] = results[packed[i] % PACKED_POS_STRIDE];
      }
      for (let i = 0; i < nullCount; i += 1) {
        out[nonNullCount + i] = results[nullPositions[i]];
      }
    } else {
      for (let i = 0; i < nonNullCount; i += 1) {
        out[i] = results[lastPos - (packed[i] % PACKED_POS_STRIDE)];
      }
      for (let i = 0; i < nullCount; i += 1) {
        out[nonNullCount + i] = results[nullPositions[nullCount - 1 - i]];
      }
    }
    return out;
  }

  // Exact JS fallback using the already-extracted values.
  const order = new Array<number>(n);
  for (let i = 0; i < n; i += 1) order[i] = i;
  order.sort((a, b) =>
    compareOptionalNumber(values[a], values[b], dir, results[a].index, results[b].index),
  );
  const out = new Array<ChannelResult>(n);
  for (let i = 0; i < n; i += 1) out[i] = results[order[i]];
  return out;
}

/** Stable 2-pass counting sort for small fixed integer bucket domains. */
function countingSortStable(
  results: ChannelResult[],
  bucketCount: number,
  dir: 1 | -1,
  bucketFor: (result: ChannelResult) => number,
): ChannelResult[] {
  const n = results.length;
  const counts = new Int32Array(bucketCount);
  const buckets = new Uint8Array(n);
  const maxBucket = bucketCount - 1;

  if (dir === 1) {
    for (let i = 0; i < n; i += 1) {
      const b = bucketFor(results[i]);
      buckets[i] = b;
      counts[b] += 1;
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      const b = maxBucket - bucketFor(results[i]);
      buckets[i] = b;
      counts[b] += 1;
    }
  }

  const offsets = new Int32Array(bucketCount);
  let sum = 0;
  for (let b = 0; b < bucketCount; b += 1) {
    offsets[b] = sum;
    sum += counts[b];
  }

  const out = new Array<ChannelResult>(n);
  for (let i = 0; i < n; i += 1) {
    const b = buckets[i];
    out[offsets[b]] = results[i];
    offsets[b] += 1;
  }
  return out;
}

/** 2-pass counting sort for codec rank (nulls always last, ties break by index * dir). */
function sortByCodec(results: ChannelResult[], dir: 1 | -1): ChannelResult[] {
  const n = results.length;
  if (!isStrictlyIncreasingIndex(results)) {
    const keyed = results.map((result) => ({ result, value: codecRank(result.codec) }));
    keyed.sort((a, b) =>
      compareOptionalNumber(a.value, b.value, dir, a.result.index, b.result.index),
    );
    return keyed.map(({ result }) => result);
  }

  const nullBucket = CODEC_RANK_COUNT;
  const totalBuckets = CODEC_RANK_COUNT + 1;
  const maxValidBucket = CODEC_RANK_COUNT - 1;
  const counts = new Int32Array(totalBuckets);
  const buckets = new Uint8Array(n);

  if (dir === 1) {
    for (let i = 0; i < n; i += 1) {
      const rank = codecRank(results[i].codec);
      const b = rank == null ? nullBucket : rank;
      buckets[i] = b;
      counts[b] += 1;
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      const rank = codecRank(results[i].codec);
      const b = rank == null ? nullBucket : maxValidBucket - rank;
      buckets[i] = b;
      counts[b] += 1;
    }
  }

  const offsets = new Int32Array(totalBuckets);
  let sum = 0;
  for (let b = 0; b < totalBuckets; b += 1) {
    offsets[b] = sum;
    sum += counts[b];
  }

  const out = new Array<ChannelResult>(n);
  if (dir === 1) {
    for (let i = 0; i < n; i += 1) {
      const b = buckets[i];
      out[offsets[b]] = results[i];
      offsets[b] += 1;
    }
  } else {
    for (let i = n - 1; i >= 0; i -= 1) {
      const b = buckets[i];
      out[offsets[b]] = results[i];
      offsets[b] += 1;
    }
  }
  return out;
}

/** Pre-extract trimmed strings once, partition nulls last, and sort non-nulls only. */
function sortByOptionalText(
  results: ChannelResult[],
  dir: 1 | -1,
  textFor: (result: ChannelResult) => string | null | undefined,
): ChannelResult[] {
  const n = results.length;
  const present: Array<{ result: ChannelResult; value: string }> = [];
  const missing: ChannelResult[] = [];
  let monotonic = true;
  let prevIndex = -Infinity;

  for (let i = 0; i < n; i += 1) {
    const result = results[i];
    if (monotonic) {
      if (result.index <= prevIndex) {
        monotonic = false;
      } else {
        prevIndex = result.index;
      }
    }
    const raw = textFor(result);
    const trimmed = raw ? raw.trim() : "";
    if (trimmed.length > 0) {
      present.push({ result, value: trimmed });
    } else {
      missing.push(result);
    }
  }

  if (present.length > 1) {
    present.sort((a, b) => {
      const compared = a.value.localeCompare(b.value) * dir;
      return compared !== 0 ? compared : (a.result.index - b.result.index) * dir;
    });
  }

  const out = new Array<ChannelResult>(n);
  for (let i = 0; i < present.length; i += 1) {
    out[i] = present[i].result;
  }

  if (missing.length > 0) {
    if (monotonic) {
      if (dir === 1) {
        for (let i = 0; i < missing.length; i += 1) {
          out[present.length + i] = missing[i];
        }
      } else {
        for (let i = 0; i < missing.length; i += 1) {
          out[present.length + i] = missing[missing.length - 1 - i];
        }
      }
    } else {
      missing.sort((a, b) => (a.index - b.index) * dir);
      for (let i = 0; i < missing.length; i += 1) {
        out[present.length + i] = missing[i];
      }
    }
  }

  return out;
}

function getSearchHaystack(result: ChannelResult, searchTextCache?: SearchTextCache): string {
  let haystack = searchTextCache?.get(result);
  if (!haystack) {
    haystack = `${result.name}\n${result.playlist}\n${result.group}`.toLowerCase();
    searchTextCache?.set(result, haystack);
  }
  return haystack;
}

function matchesBaseFilters(
  result: ChannelResult,
  normalizedSearch: string,
  hasSearch: boolean,
  groupFilter: string,
  hasGroupFilter: boolean,
  searchTextCache?: SearchTextCache,
): boolean {
  // Check O(1) exact group match before building/scanning lowercase search text.
  if (hasGroupFilter && result.group !== groupFilter) {
    return false;
  }

  if (hasSearch) {
    const haystack = getSearchHaystack(result, searchTextCache);
    if (!haystack.includes(normalizedSearch)) {
      return false;
    }
  }

  return true;
}

export function matchesStatusFilter(
  result: ChannelResult,
  statusFilter: string,
  duplicateIndices?: Set<number>,
  separatePlaceholder?: boolean,
  archiveProbes?: ArchiveProbes,
): boolean {
  if (statusFilter === "" || statusFilter === "all") {
    return true;
  }
  if (statusFilter === "duplicates") {
    return duplicateIndices?.has(result.index) ?? false;
  }
  if (statusFilter === "audio_only") {
    return result.audio_only;
  }
  if (statusFilter === "frozen_video") {
    return result.frozen_video;
  }
  if (statusFilter === "low_bitrate") {
    return result.low_bitrate;
  }
  if (statusFilter === "catchup") {
    return hasArchive(result);
  }
  const verdictFilter = CATCHUP_VERDICT_FILTERS[statusFilter];
  if (verdictFilter) {
    return (
      hasArchive(result) && archiveVerdict(result, archiveProbes?.[result.index]) === verdictFilter
    );
  }
  if (statusFilter === "mislabeled") {
    return result.label_mismatches.length > 0;
  }
  if (statusFilter === "geoblocked") {
    return (
      result.status === "geoblocked" ||
      result.status === "geoblocked_confirmed" ||
      result.status === "geoblocked_unconfirmed"
    );
  }
  if (statusFilter === "dead" && !separatePlaceholder) {
    return result.status === "dead" || result.status === "placeholder";
  }
  return result.status === statusFilter;
}

export function sortResults(
  results: ChannelResult[],
  field: SortField,
  direction: SortDirection,
): ChannelResult[] {
  if (results.length <= 1) {
    return results;
  }

  if (field === "index") {
    if (direction === "asc") {
      return results;
    }
    return results.slice().reverse();
  }

  const dir: 1 | -1 = direction === "asc" ? 1 : -1;

  switch (field) {
    case "bitrate":
      return sortByOptionalNumberPacked(results, dir, (r) => parseBitrateKbps(r.video_bitrate));
    case "audio":
      return sortByOptionalNumberPacked(results, dir, (r) => parseBitrateKbps(r.audio_bitrate));
    case "audio_layout":
      return sortByOptionalNumberPacked(results, dir, (r) =>
        parseAudioLayout(r.audio_channel_layout),
      );
    case "latency":
      return sortByOptionalNumberPacked(results, dir, (r) => r.latency_ms);
    case "catchup":
      return sortByOptionalNumberPacked(results, dir, archiveSortValue);
    case "codec":
      return sortByCodec(results, dir);
    case "resolution":
      return countingSortStable(results, RES_BUCKET_COUNT, dir, (r) => {
        const key = r.resolution ?? "Unknown";
        return Object.hasOwn(RES_ORDER, key) ? RES_ORDER[key] : 4;
      });
    case "status":
      return countingSortStable(results, STATUS_BUCKET_COUNT, dir, (r) => STATUS_BUCKET[r.status]);
    case "error":
      return sortByOptionalText(results, dir, getChannelErrorReason);
    case "hdr":
      return sortByOptionalText(results, dir, (r) => r.hdr_format);
    case "fps":
      return results.slice().sort((a, b) => ((a.fps ?? 0) - (b.fps ?? 0)) * dir);
    case "name":
      return results.slice().sort((a, b) => a.name.localeCompare(b.name) * dir);
    case "group":
      return results.slice().sort((a, b) => a.group.localeCompare(b.group) * dir);
    case "playlist":
      return results.slice().sort((a, b) => a.playlist.localeCompare(b.playlist) * dir);
    case "url":
      return results.slice().sort((a, b) => a.url.localeCompare(b.url) * dir);
    case "audio_codec":
      return results
        .slice()
        .sort((a, b) => (a.audio_codec ?? "").localeCompare(b.audio_codec ?? "") * dir);
  }
}

interface StaticSortPermEntry {
  length: number;
  firstValue: string;
  lastValue: string;
  indices: Int32Array;
  values: string[];
  perm: Int32Array;
}

const staticSortCache = new WeakMap<object, Map<string, StaticSortPermEntry>>();

/**
 * Sorts `results` with a reusable index-permutation cache for static fields
 * (`name`, `group`, `playlist`, `url`). Key `cacheOwner` on an object whose
 * identity changes whenever those static fields change (e.g. `PlaylistPreview`)
 * so per-flush scan updates re-project in O(N) instead of re-running
 * O(N log N) `localeCompare` comparisons.
 */
export function sortResultsWithStaticCache(
  results: ChannelResult[],
  field: SortField,
  direction: SortDirection,
  cacheOwner?: object | null,
): ChannelResult[] {
  if (!cacheOwner || !isStaticSortField(field) || results.length <= 1) {
    return sortResults(results, field, direction);
  }

  const n = results.length;
  let ownerCache = staticSortCache.get(cacheOwner);
  if (!ownerCache) {
    ownerCache = new Map();
    staticSortCache.set(cacheOwner, ownerCache);
  }

  const key = `${field}:${direction}`;
  const cached = ownerCache.get(key);
  const firstValue = results[0][field];
  const lastValue = results[n - 1][field];

  if (
    cached &&
    cached.length === n &&
    cached.firstValue === firstValue &&
    cached.lastValue === lastValue
  ) {
    const indices = cached.indices;
    const values = cached.values;
    let matches = true;
    for (let i = 0; i < n; i += 1) {
      const row = results[i];
      if (row.index !== indices[i] || row[field] !== values[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const perm = cached.perm;
      const out = new Array<ChannelResult>(n);
      for (let i = 0; i < n; i += 1) {
        out[i] = results[perm[i]];
      }
      return out;
    }
  }

  const dir: 1 | -1 = direction === "asc" ? 1 : -1;
  const order = new Array<number>(n);
  const indices = new Int32Array(n);
  const values = new Array<string>(n);
  for (let i = 0; i < n; i += 1) {
    order[i] = i;
    indices[i] = results[i].index;
    values[i] = results[i][field];
  }
  order.sort((a, b) => values[a].localeCompare(values[b]) * dir);

  const perm = new Int32Array(n);
  const out = new Array<ChannelResult>(n);
  for (let i = 0; i < n; i += 1) {
    const pos = order[i];
    perm[i] = pos;
    out[i] = results[pos];
  }

  ownerCache.set(key, {
    length: n,
    firstValue,
    lastValue,
    indices,
    values,
    perm,
  });
  return out;
}

export function filterResults(
  results: ResultList,
  search: string,
  groupFilter: string,
  statusFilter: string,
  duplicateIndices?: Set<number>,
  searchTextCache?: SearchTextCache,
  separatePlaceholder?: boolean,
  archiveProbes?: ArchiveProbes,
): ChannelResult[] {
  const normalizedSearch = search.trim().toLowerCase();
  const hasSearch = normalizedSearch.length > 0;
  const hasGroupFilter = groupFilter !== "" && groupFilter !== "all";
  const hasStatusFilter = statusFilter !== "" && statusFilter !== "all";
  const isArchiveVerdictFilter = hasStatusFilter && statusFilter in CATCHUP_VERDICT_FILTERS;
  const hasCheapStatusFilter = hasStatusFilter && !isArchiveVerdictFilter;

  if (!hasSearch && !hasGroupFilter && !hasStatusFilter) {
    return isResultChunks(results) ? flattenResultChunks(results) : (results as ChannelResult[]);
  }

  const out: ChannelResult[] = [];
  if (isResultChunks(results)) {
    for (let c = 0; c < results.length; c += 1) {
      const chunk = results[c];
      for (let i = 0; i < chunk.length; i += 1) {
        const r = chunk[i];
        // Evaluate O(1) group & cheap status checks before search, and run
        // search before archive verdict evaluation.
        if (hasGroupFilter && r.group !== groupFilter) {
          continue;
        }
        if (
          hasCheapStatusFilter &&
          !matchesStatusFilter(
            r,
            statusFilter,
            duplicateIndices,
            separatePlaceholder,
            archiveProbes,
          )
        ) {
          continue;
        }
        if (hasSearch) {
          const haystack = getSearchHaystack(r, searchTextCache);
          if (!haystack.includes(normalizedSearch)) {
            continue;
          }
        }
        if (
          isArchiveVerdictFilter &&
          !matchesStatusFilter(
            r,
            statusFilter,
            duplicateIndices,
            separatePlaceholder,
            archiveProbes,
          )
        ) {
          continue;
        }
        out.push(r);
      }
    }
    return out;
  }

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    // Evaluate O(1) group & cheap status checks before search, and run
    // search before archive verdict evaluation.
    if (hasGroupFilter && r.group !== groupFilter) {
      continue;
    }
    if (
      hasCheapStatusFilter &&
      !matchesStatusFilter(r, statusFilter, duplicateIndices, separatePlaceholder, archiveProbes)
    ) {
      continue;
    }
    if (hasSearch) {
      const haystack = getSearchHaystack(r, searchTextCache);
      if (!haystack.includes(normalizedSearch)) {
        continue;
      }
    }
    if (
      isArchiveVerdictFilter &&
      !matchesStatusFilter(r, statusFilter, duplicateIndices, separatePlaceholder, archiveProbes)
    ) {
      continue;
    }
    out.push(r);
  }
  return out;
}

// Single-entry memo shared by every component that filters the live result
// set (ChannelTable, Toolbar). During a scan each rAF flush replaces
// resultChunks, and without this each consumer re-ran its own full filter
// pass over the same inputs. The search-text cache is shared for the same
// reason. Sort remains per-consumer (only the table sorts).
export const sharedSearchTextCache: SearchTextCache = new WeakMap();

type SharedFilterKey = {
  results: ResultList;
  search: string;
  groupFilter: string;
  statusFilter: string;
  duplicateIndices: Set<number> | undefined;
  separatePlaceholder: boolean | undefined;
  archiveProbes: ArchiveProbes | undefined;
};

let sharedFilterKey: SharedFilterKey | null = null;
let sharedFilterValue: ChannelResult[] = [];

export function filterResultsShared(
  results: ResultList,
  search: string,
  groupFilter: string,
  statusFilter: string,
  duplicateIndices?: Set<number>,
  separatePlaceholder?: boolean,
  archiveProbes?: ArchiveProbes,
): ChannelResult[] {
  // Verdict filters are the only ones that read probes, so probe churn during
  // verification must not invalidate the memo for every other filter.
  const probesKey = statusFilter in CATCHUP_VERDICT_FILTERS ? archiveProbes : undefined;
  const key = sharedFilterKey;
  if (
    key &&
    key.results === results &&
    key.search === search &&
    key.groupFilter === groupFilter &&
    key.statusFilter === statusFilter &&
    key.duplicateIndices === duplicateIndices &&
    key.separatePlaceholder === separatePlaceholder &&
    key.archiveProbes === probesKey
  ) {
    return sharedFilterValue;
  }

  const value = filterResults(
    results,
    search,
    groupFilter,
    statusFilter,
    duplicateIndices,
    sharedSearchTextCache,
    separatePlaceholder,
    probesKey,
  );
  sharedFilterKey = {
    results,
    search,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes: probesKey,
  };
  sharedFilterValue = value;
  return value;
}

/**
 * Zero-copy read-only row view over either a materialized `ChannelResult[]`
 * or immutable 256-element `ResultChunks` (optionally reversed for `index:desc`).
 */
export interface TableRowView {
  readonly length: number;
  readonly isChunkBacked: boolean;
  at(position: number): ChannelResult | undefined;
}

export function arrayRowView(rows: readonly ChannelResult[]): TableRowView {
  return {
    length: rows.length,
    isChunkBacked: false,
    at(position: number): ChannelResult | undefined {
      return rows[position];
    },
  };
}

export function chunkedRowView(
  chunks: ResultChunks,
  length: number,
  reversed = false,
): TableRowView {
  if (reversed) {
    return {
      length,
      isChunkBacked: true,
      at(position: number): ChannelResult | undefined {
        if (position < 0 || position >= length) return undefined;
        return chunkedResultAt(chunks, length - 1 - position) ?? undefined;
      },
    };
  }
  return {
    length,
    isChunkBacked: true,
    at(position: number): ChannelResult | undefined {
      if (position < 0 || position >= length) return undefined;
      return chunkedResultAt(chunks, position) ?? undefined;
    },
  };
}

export function findRowIndex(
  rows: TableRowView,
  predicate: (result: ChannelResult, row: number) => boolean,
): number {
  for (let i = 0; i < rows.length; i += 1) {
    const item = rows.at(i);
    if (item && predicate(item, i)) {
      return i;
    }
  }
  return -1;
}

/**
 * Resolves the non-Dispatcharr table rows. For the default unfiltered `index`
 * sort (`asc` or `desc`), returns a zero-copy chunk-backed `TableRowView`
 * without flattening `resultChunks` on scan flushes.
 */
export function resolveDefaultTableRows(
  chunks: ResultChunks,
  resultCount: number,
  search: string,
  groupFilter: string,
  statusFilter: string,
  sortField: SortField,
  sortDir: SortDirection,
  duplicateIndices?: Set<number>,
  separatePlaceholder?: boolean,
  archiveProbes?: ArchiveProbes,
  cacheOwner?: object | null,
): TableRowView {
  const hasFilter =
    search.trim().length > 0 ||
    (groupFilter !== "" && groupFilter !== "all") ||
    (statusFilter !== "" && statusFilter !== "all");

  if (!hasFilter && sortField === "index") {
    return chunkedRowView(chunks, resultCount, sortDir === "desc");
  }

  const filtered = filterResultsShared(
    chunks,
    search,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
  );
  const sorted = sortResultsWithStaticCache(filtered, sortField, sortDir, cacheOwner);
  return arrayRowView(sorted);
}

/**
 * O(1) status option counts derived directly from incremental `ScanStatusCounts`
 * when no search or group filter is active (O(|archiveProbes| + |duplicates|) when
 * probes or duplicate indices are present).
 */
export function countStatusOptionsFromStatusCounts(
  statusCounts: ScanStatusCounts,
  results: ResultList,
  options: {
    positions?: ResultPositionIndex;
    duplicateIndices?: Set<number>;
    separatePlaceholder?: boolean;
    archiveProbes?: ArchiveProbes;
  } = {},
): StatusOptionCounts {
  const { positions, duplicateIndices, separatePlaceholder, archiveProbes } = options;
  const chunked = isResultChunks(results);

  let duplicates = 0;
  if (duplicateIndices && duplicateIndices.size > 0) {
    if (positions) {
      for (const index of duplicateIndices) {
        if (positions.has(index)) {
          duplicates += 1;
        }
      }
    } else if (chunked) {
      for (let c = 0; c < results.length; c += 1) {
        const chunk = results[c];
        for (let i = 0; i < chunk.length; i += 1) {
          if (duplicateIndices.has(chunk[i].index)) duplicates += 1;
        }
      }
    } else {
      for (let i = 0; i < results.length; i += 1) {
        if (duplicateIndices.has(results[i].index)) {
          duplicates += 1;
        }
      }
    }
  }

  let catchupReal = 0;
  let catchupShallower = 0;
  let catchupFake = 0;
  if (statusCounts.catchup > 0 && hasOwnKeys(archiveProbes)) {
    const probes = archiveProbes!;
    if (positions) {
      for (const key in probes) {
        const index = Number(key);
        const pos = positions.get(index);
        if (pos == null) continue;
        const result = chunked ? chunkedResultAt(results, pos) : results[pos];
        if (!result || !hasArchive(result)) continue;
        const verdict = archiveVerdict(result, probes[index]);
        if (verdict === "verified") catchupReal += 1;
        else if (verdict === "shallower") catchupShallower += 1;
        else if (verdict === "fake") catchupFake += 1;
      }
    } else if (chunked) {
      for (let c = 0; c < results.length; c += 1) {
        const chunk = results[c];
        for (let i = 0; i < chunk.length; i += 1) {
          const result = chunk[i];
          if (!hasArchive(result)) continue;
          const verdict = archiveVerdict(result, probes[result.index]);
          if (verdict === "verified") catchupReal += 1;
          else if (verdict === "shallower") catchupShallower += 1;
          else if (verdict === "fake") catchupFake += 1;
        }
      }
    } else {
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i];
        if (!hasArchive(result)) continue;
        const verdict = archiveVerdict(result, probes[result.index]);
        if (verdict === "verified") catchupReal += 1;
        else if (verdict === "shallower") catchupShallower += 1;
        else if (verdict === "fake") catchupFake += 1;
      }
    }
  }

  const catchupUntested = Math.max(
    0,
    statusCounts.catchup - catchupReal - catchupShallower - catchupFake,
  );

  return {
    all: statusCounts.all,
    alive: statusCounts.alive,
    drm: statusCounts.drm,
    dead: separatePlaceholder ? statusCounts.dead : statusCounts.dead + statusCounts.placeholder,
    placeholder: separatePlaceholder ? statusCounts.placeholder : 0,
    geoblocked: statusCounts.geoblocked,
    mislabeled: statusCounts.mislabeled,
    audio_only: statusCounts.audioOnly,
    frozen_video: statusCounts.frozenVideo,
    low_bitrate: statusCounts.lowBitrate,
    duplicates,
    pending: statusCounts.pending,
    catchup: statusCounts.catchup,
    catchup_real: catchupReal,
    catchup_shallower: catchupShallower,
    catchup_fake: catchupFake,
    catchup_untested: catchupUntested,
  };
}

export function countStatusOptions(
  results: ResultList,
  search: string,
  groupFilter: string,
  duplicateIndices?: Set<number>,
  searchTextCache?: SearchTextCache,
  separatePlaceholder?: boolean,
  archiveProbes?: ArchiveProbes,
  precomputed?: PrecomputedStatusCountContext,
): StatusOptionCounts {
  const normalizedSearch = search.trim().toLowerCase();
  const hasSearch = normalizedSearch.length > 0;
  const hasGroupFilter = groupFilter !== "" && groupFilter !== "all";

  if (
    !hasSearch &&
    !hasGroupFilter &&
    precomputed &&
    precomputed.statusCounts.all === countResultList(results)
  ) {
    return countStatusOptionsFromStatusCounts(precomputed.statusCounts, results, {
      positions: precomputed.positions,
      duplicateIndices,
      separatePlaceholder,
      archiveProbes,
    });
  }

  const hasProbes = hasOwnKeys(archiveProbes);
  const hasDuplicates = duplicateIndices != null && duplicateIndices.size > 0;
  const counts: StatusOptionCounts = {
    all: 0,
    alive: 0,
    drm: 0,
    dead: 0,
    placeholder: 0,
    geoblocked: 0,
    mislabeled: 0,
    audio_only: 0,
    frozen_video: 0,
    low_bitrate: 0,
    duplicates: 0,
    pending: 0,
    catchup: 0,
    catchup_real: 0,
    catchup_shallower: 0,
    catchup_fake: 0,
    catchup_untested: 0,
  };

  const visitResult = (result: ChannelResult) => {
    if (
      (hasGroupFilter || hasSearch) &&
      !matchesBaseFilters(
        result,
        normalizedSearch,
        hasSearch,
        groupFilter,
        hasGroupFilter,
        searchTextCache,
      )
    ) {
      return;
    }

    counts.all += 1;
    switch (result.status) {
      case "alive":
        counts.alive += 1;
        break;
      case "drm":
        counts.drm += 1;
        break;
      case "dead":
        counts.dead += 1;
        break;
      case "placeholder":
        if (separatePlaceholder) {
          counts.placeholder += 1;
        } else {
          counts.dead += 1;
        }
        break;
      case "pending":
        counts.pending += 1;
        break;
      case "geoblocked":
      case "geoblocked_confirmed":
      case "geoblocked_unconfirmed":
        counts.geoblocked += 1;
        break;
    }

    if (result.label_mismatches.length > 0) {
      counts.mislabeled += 1;
    }

    if (result.audio_only) {
      counts.audio_only += 1;
    }

    if (result.frozen_video) {
      counts.frozen_video += 1;
    }

    if (result.low_bitrate) {
      counts.low_bitrate += 1;
    }

    if (hasArchive(result)) {
      counts.catchup += 1;
      if (!hasProbes) {
        counts.catchup_untested += 1;
      } else {
        switch (archiveVerdict(result, archiveProbes![result.index])) {
          case "verified":
            counts.catchup_real += 1;
            break;
          case "shallower":
            counts.catchup_shallower += 1;
            break;
          case "fake":
            counts.catchup_fake += 1;
            break;
          default:
            counts.catchup_untested += 1;
        }
      }
    }

    if (hasDuplicates && duplicateIndices.has(result.index)) {
      counts.duplicates += 1;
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

  return counts;
}
