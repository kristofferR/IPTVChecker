import { hasArchive } from "../lib/archive";
import type { ChannelResult } from "../lib/types";

export interface ScanUiMetrics {
  presentCount: number;
  lowFpsCount: number;
  mislabeledCount: number;
}

/**
 * Incremental status & flag counts maintained in O(batch) during result
 * ingestion so unfiltered toolbar/status counts run in O(1) without rescanning
 * all channels on every rAF flush.
 */
export interface ScanStatusCounts {
  all: number;
  alive: number;
  drm: number;
  dead: number;
  placeholder: number;
  geoblocked: number;
  pending: number;
  checking: number;
  mislabeled: number;
  audioOnly: number;
  frozenVideo: number;
  lowBitrate: number;
  catchup: number;
}

export function emptyStatusCounts(): ScanStatusCounts {
  return {
    all: 0,
    alive: 0,
    drm: 0,
    dead: 0,
    placeholder: 0,
    geoblocked: 0,
    pending: 0,
    checking: 0,
    mislabeled: 0,
    audioOnly: 0,
    frozenVideo: 0,
    lowBitrate: 0,
    catchup: 0,
  };
}

/**
 * The scan results as the UI holds them.
 *
 * Internally backed by an immutable 256-chunked vector (`CHUNK_STATE`) so
 * `applyResultUpdates` runs in O(batch + N/256) instead of copying N elements
 * per batch. Accessing `flatResults` materializes and caches a real
 * `ChannelResult[]` once (using a 1-hop `.slice()` + sparse patch fast path
 * when the parent collection was already materialized).
 */
export interface ScanResultCollections {
  flatResults: ChannelResult[];
  /**
   * Channel index -> position in `flatResults`.
   *
   * Append-only and mutated in place: a result keeps its position for the
   * lifetime of a scan, so this never needs copying. Readers must therefore
   * depend on `flatResults` or `version` — whose identity/value changes per
   * batch — rather than on this map's identity.
   */
  positions: Map<number, number>;
  metrics: ScanUiMetrics;
  statusCounts?: ScanStatusCounts;
  version?: number;
}

const CHUNK_SHIFT = 8;
const CHUNK_SIZE = 1 << CHUNK_SHIFT; // 256
const CHUNK_MASK = CHUNK_SIZE - 1;

interface FlatPatch {
  position: number;
  result: ChannelResult;
}

interface ChunkState {
  chunks: ChannelResult[][];
  length: number;
  cachedFlat: ChannelResult[] | null;
  /** Single-hop materialization hint (cleared on read, never chained). */
  baseFlat: ChannelResult[] | null;
  patches: FlatPatch[] | null;
}

const CHUNK_STATE = new WeakMap<ScanResultCollections, ChunkState>();

function applyStatusDelta(counts: ScanStatusCounts, result: ChannelResult, delta: 1 | -1): void {
  counts.all += delta;
  switch (result.status) {
    case "alive":
      counts.alive += delta;
      break;
    case "drm":
      counts.drm += delta;
      break;
    case "dead":
      counts.dead += delta;
      break;
    case "placeholder":
      counts.placeholder += delta;
      break;
    case "pending":
      counts.pending += delta;
      break;
    case "checking":
      counts.checking += delta;
      break;
    case "geoblocked":
    case "geoblocked_confirmed":
    case "geoblocked_unconfirmed":
      counts.geoblocked += delta;
      break;
  }

  if (result.label_mismatches.length > 0) {
    counts.mislabeled += delta;
  }
  if (result.audio_only) {
    counts.audioOnly += delta;
  }
  if (result.frozen_video) {
    counts.frozenVideo += delta;
  }
  if (result.low_bitrate) {
    counts.lowBitrate += delta;
  }
  if (hasArchive(result)) {
    counts.catchup += delta;
  }
}

export function computeStatusCounts(results: readonly ChannelResult[]): ScanStatusCounts {
  const counts = emptyStatusCounts();
  for (let i = 0; i < results.length; i += 1) {
    applyStatusDelta(counts, results[i], 1);
  }
  return counts;
}

function chunksFromFlat(flat: readonly ChannelResult[]): ChannelResult[][] {
  const chunkCount = Math.ceil(flat.length / CHUNK_SIZE);
  const chunks: ChannelResult[][] = new Array(chunkCount);
  for (let c = 0; c < chunkCount; c += 1) {
    const start = c << CHUNK_SHIFT;
    chunks[c] = flat.slice(start, Math.min(flat.length, start + CHUNK_SIZE));
  }
  return chunks;
}

function materializeFlat(state: ChunkState): ChannelResult[] {
  if (state.cachedFlat !== null) {
    return state.cachedFlat;
  }

  let out: ChannelResult[];
  if (state.baseFlat !== null && state.patches !== null) {
    out = state.baseFlat.slice();
    const patches = state.patches;
    for (let i = 0; i < patches.length; i += 1) {
      const { position, result } = patches[i];
      if (position === out.length) {
        out.push(result);
      } else {
        out[position] = result;
      }
    }
  } else {
    out = new Array<ChannelResult>(state.length);
    const chunks = state.chunks;
    let offset = 0;
    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c];
      for (let j = 0; j < chunk.length; j += 1) {
        out[offset] = chunk[j];
        offset += 1;
      }
    }
  }

  state.cachedFlat = out;
  // Drop parent hint immediately so old flat arrays are never retained.
  state.baseFlat = null;
  state.patches = null;
  return out;
}

function createChunkedCollections(
  state: ChunkState,
  positions: Map<number, number>,
  metrics: ScanUiMetrics,
  statusCounts: ScanStatusCounts,
  version: number,
): ScanResultCollections {
  const collections: ScanResultCollections = {
    get flatResults(): ChannelResult[] {
      return materializeFlat(state);
    },
    positions,
    metrics,
    statusCounts,
    version,
  };
  CHUNK_STATE.set(collections, state);
  return collections;
}

export function emptyResultCollections(): ScanResultCollections {
  return createChunkedCollections(
    {
      chunks: [],
      length: 0,
      cachedFlat: [],
      baseFlat: null,
      patches: null,
    },
    new Map(),
    { presentCount: 0, lowFpsCount: 0, mislabeledCount: 0 },
    emptyStatusCounts(),
    0,
  );
}

/**
 * Builds an initialized `ScanResultCollections` from arbitrary source items
 * in a single pass (flat array, 256-chunks, position map, metrics, statusCounts).
 */
export function buildResultCollectionsFrom<T>(
  source: readonly T[],
  mapItem: (item: T) => ChannelResult,
  version = 0,
): ScanResultCollections {
  const length = source.length;
  const flatResults = new Array<ChannelResult>(length);
  const positions = new Map<number, number>();
  const statusCounts = emptyStatusCounts();
  let lowFpsCount = 0;

  const chunkCount = Math.ceil(length / CHUNK_SIZE);
  const chunks: ChannelResult[][] = new Array(chunkCount);
  for (let c = 0; c < chunkCount; c += 1) {
    const start = c << CHUNK_SHIFT;
    const end = Math.min(length, start + CHUNK_SIZE);
    const chunk: ChannelResult[] = new Array(end - start);
    for (let i = start; i < end; i += 1) {
      const result = mapItem(source[i]);
      flatResults[i] = result;
      chunk[i - start] = result;
      positions.set(result.index, i);
      if (result.low_framerate) {
        lowFpsCount += 1;
      }
      applyStatusDelta(statusCounts, result, 1);
    }
    chunks[c] = chunk;
  }

  return createChunkedCollections(
    {
      chunks,
      length,
      cachedFlat: flatResults,
      baseFlat: null,
      patches: null,
    },
    positions,
    {
      presentCount: length,
      lowFpsCount,
      mislabeledCount: statusCounts.mislabeled,
    },
    statusCounts,
    version,
  );
}

/**
 * Builds an initialized `ScanResultCollections` (including 256-chunked
 * backing, position map, UI metrics, and status counts) in a single pass.
 */
export function buildResultCollections(
  source: ChannelResult[],
  version = 0,
): ScanResultCollections {
  const length = source.length;
  const positions = new Map<number, number>();
  const statusCounts = emptyStatusCounts();
  let lowFpsCount = 0;

  const chunkCount = Math.ceil(length / CHUNK_SIZE);
  const chunks: ChannelResult[][] = new Array(chunkCount);
  for (let c = 0; c < chunkCount; c += 1) {
    const start = c << CHUNK_SHIFT;
    const end = Math.min(length, start + CHUNK_SIZE);
    const chunk: ChannelResult[] = new Array(end - start);
    for (let i = start; i < end; i += 1) {
      const result = source[i];
      chunk[i - start] = result;
      positions.set(result.index, i);
      if (result.low_framerate) {
        lowFpsCount += 1;
      }
      applyStatusDelta(statusCounts, result, 1);
    }
    chunks[c] = chunk;
  }

  return createChunkedCollections(
    {
      chunks,
      length,
      cachedFlat: source,
      baseFlat: null,
      patches: null,
    },
    positions,
    {
      presentCount: length,
      lowFpsCount,
      mislabeledCount: statusCounts.mislabeled,
    },
    statusCounts,
    version,
  );
}

/** Returns the underlying immutable 256-element chunks for a collection. */
export function getResultChunks(
  collections: ScanResultCollections,
): readonly (readonly ChannelResult[])[] {
  return CHUNK_STATE.get(collections)?.chunks ?? chunksFromFlat(collections.flatResults);
}

/** The result for a channel index, or null if it has not been checked yet. */
export function resultAtIndex(
  collections: Pick<ScanResultCollections, "flatResults" | "positions">,
  index: number,
): ChannelResult | null {
  const position = collections.positions.get(index);
  if (position == null) return null;
  const chunkState = CHUNK_STATE.get(collections as ScanResultCollections);
  if (chunkState) {
    return chunkState.chunks[position >> CHUNK_SHIFT]?.[position & CHUNK_MASK] ?? null;
  }
  return collections.flatResults[position] ?? null;
}

export function isRunScopedEventForActiveRun(
  activeRunId: string | null,
  eventRunId: string,
): boolean {
  return activeRunId != null && activeRunId === eventRunId;
}

export function applyResultUpdates(
  previous: ScanResultCollections,
  batch: ChannelResult[],
): ScanResultCollections {
  if (batch.length === 0) {
    return previous;
  }

  let prevState = CHUNK_STATE.get(previous);
  if (!prevState) {
    const prevFlat = previous.flatResults;
    prevState = {
      chunks: chunksFromFlat(prevFlat),
      length: prevFlat.length,
      cachedFlat: prevFlat,
      baseFlat: null,
      patches: null,
    };
    CHUNK_STATE.set(previous, prevState);
  }

  const prevChunks = prevState.chunks;
  const prevChunkCount = prevChunks.length;
  const positions = previous.positions;
  const prevStatusCounts = previous.statusCounts ?? computeStatusCounts(previous.flatResults);

  let chunks = prevChunks;
  let length = prevState.length;
  let presentCount = previous.metrics.presentCount;
  let lowFpsCount = previous.metrics.lowFpsCount;
  let mislabeledCount = previous.metrics.mislabeledCount;
  let metricsChanged = false;
  let statusCounts: ScanStatusCounts | null = null;
  let patches: FlatPatch[] | null = null;
  const canUseFlatPatch = prevState.cachedFlat !== null;

  const ensureOwnChunks = () => {
    if (chunks === prevChunks) {
      chunks = prevChunks.slice();
    }
    return chunks;
  };

  const ensureOwnChunk = (chunkIndex: number): ChannelResult[] => {
    const owned = ensureOwnChunks();
    if (chunkIndex < prevChunkCount && owned[chunkIndex] === prevChunks[chunkIndex]) {
      owned[chunkIndex] = prevChunks[chunkIndex].slice();
    }
    return owned[chunkIndex];
  };

  const ensureOwnStatusCounts = (): ScanStatusCounts => {
    if (statusCounts === null) {
      statusCounts = { ...prevStatusCounts };
    }
    return statusCounts;
  };

  const recordPatch = (position: number, result: ChannelResult) => {
    if (!canUseFlatPatch) return;
    if (patches === null) {
      patches = [];
    }
    patches.push({ position, result });
  };

  for (let i = 0; i < batch.length; i += 1) {
    const result = batch[i];
    const position = positions.get(result.index);
    // Read through the working chunks, not `previous`: an index first seen
    // earlier in this same batch already has a position past the end of the
    // old vector, and reading there would count it as new twice.
    const previousResult =
      position == null ? null : (chunks[position >> CHUNK_SHIFT]?.[position & CHUNK_MASK] ?? null);

    if (previousResult === result) {
      continue;
    }

    if (!previousResult) {
      presentCount += 1;
      metricsChanged = true;
    }

    const previousLowFps = previousResult?.low_framerate ?? false;
    if (previousLowFps !== result.low_framerate) {
      lowFpsCount += result.low_framerate ? 1 : -1;
      metricsChanged = true;
    }

    const previousMislabeled = (previousResult?.label_mismatches.length ?? 0) > 0;
    const nextMislabeled = result.label_mismatches.length > 0;
    if (previousMislabeled !== nextMislabeled) {
      mislabeledCount += nextMislabeled ? 1 : -1;
      metricsChanged = true;
    }

    const nextCounts = ensureOwnStatusCounts();
    if (previousResult) {
      applyStatusDelta(nextCounts, previousResult, -1);
    }
    applyStatusDelta(nextCounts, result, 1);

    if (position == null) {
      const nextPos = length;
      const chunkIndex = nextPos >> CHUNK_SHIFT;
      const owned = ensureOwnChunks();
      if (chunkIndex >= owned.length) {
        owned.push([result]);
      } else {
        ensureOwnChunk(chunkIndex).push(result);
      }
      positions.set(result.index, nextPos);
      length += 1;
      recordPatch(nextPos, result);
      continue;
    }

    const chunkIndex = position >> CHUNK_SHIFT;
    ensureOwnChunk(chunkIndex)[position & CHUNK_MASK] = result;
    recordPatch(position, result);
  }

  if (chunks === prevChunks && !metricsChanged && statusCounts === null) {
    return previous;
  }

  return createChunkedCollections(
    {
      chunks,
      length,
      cachedFlat: null,
      baseFlat: canUseFlatPatch ? prevState.cachedFlat : null,
      patches,
    },
    positions,
    metricsChanged ? { presentCount, lowFpsCount, mislabeledCount } : previous.metrics,
    statusCounts ?? prevStatusCounts,
    (previous.version ?? 0) + 1,
  );
}
