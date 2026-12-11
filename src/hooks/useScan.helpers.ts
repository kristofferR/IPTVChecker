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

export const RESULT_CHUNK_SHIFT = 8;
export const RESULT_CHUNK_SIZE = 1 << RESULT_CHUNK_SHIFT; // 256
export const RESULT_CHUNK_MASK = RESULT_CHUNK_SIZE - 1;

/** Immutable 256-element chunks backing live scan results in the store. */
export type ResultChunks = readonly (readonly ChannelResult[])[];

/** Either a flat result array or immutable 256-element chunks. */
export type ResultList = readonly ChannelResult[] | ResultChunks;

export function isResultChunks(input: ResultList): input is ResultChunks {
  return input.length > 0 && Array.isArray(input[0]);
}

export function countResultList(input: ResultList): number {
  if (!isResultChunks(input)) {
    return input.length;
  }
  const chunkCount = input.length;
  if (chunkCount === 0) return 0;
  let total = 0;
  for (let c = 0; c < chunkCount; c += 1) {
    total += input[c].length;
  }
  return total;
}

export function chunkedResultAt(chunks: ResultChunks, position: number): ChannelResult | null {
  if (position < 0 || chunks.length === 0) return null;
  if (chunks.length === 1) {
    return chunks[0][position] ?? null;
  }
  return chunks[position >> RESULT_CHUNK_SHIFT]?.[position & RESULT_CHUNK_MASK] ?? null;
}

export function firstResultInChunks(chunks: ResultChunks): ChannelResult | null {
  for (let c = 0; c < chunks.length; c += 1) {
    if (chunks[c].length > 0) return chunks[c][0];
  }
  return null;
}

export function flattenResultChunks(chunks: ResultChunks, knownCount?: number): ChannelResult[] {
  const total = knownCount ?? countResultList(chunks);
  if (total === 0) return [];
  const out = new Array<ChannelResult>(total);
  let offset = 0;
  for (let c = 0; c < chunks.length; c += 1) {
    const chunk = chunks[c];
    for (let i = 0; i < chunk.length; i += 1) {
      out[offset] = chunk[i];
      offset += 1;
    }
  }
  return out;
}

export function chunksFromFlat(flat: readonly ChannelResult[]): ChannelResult[][] {
  if (flat.length === 0) return [];
  const chunkCount = Math.ceil(flat.length / RESULT_CHUNK_SIZE);
  const chunks: ChannelResult[][] = new Array(chunkCount);
  for (let c = 0; c < chunkCount; c += 1) {
    const start = c << RESULT_CHUNK_SHIFT;
    chunks[c] = flat.slice(start, Math.min(flat.length, start + RESULT_CHUNK_SIZE));
  }
  return chunks;
}

/**
 * The scan results as the UI holds them.
 *
 * Internally backed by an immutable 256-chunked vector (`CHUNK_STATE`) so
 * `applyResultUpdates` and store commits run in O(batch + N/256) with zero
 * flat-array copying. Accessing `flatResults` materializes and caches a real
 * `ChannelResult[]` lazily on demand.
 */
export interface ScanResultCollections {
  flatResults: ChannelResult[];
  /**
   * Channel index -> position in the result vector.
   *
   * Append-only and mutated in place: a result keeps its position for the
   * lifetime of a scan, so this never needs copying. Readers must therefore
   * depend on `resultChunks` / `resultsVersion` (or `flatResults`) — whose
   * identity/value changes per batch — rather than on this map's identity.
   */
  positions: Map<number, number>;
  metrics: ScanUiMetrics;
  statusCounts?: ScanStatusCounts;
  version?: number;
}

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

export function computeStatusCounts(results: ResultList): ScanStatusCounts {
  const counts = emptyStatusCounts();
  if (isResultChunks(results)) {
    for (let c = 0; c < results.length; c += 1) {
      const chunk = results[c];
      for (let i = 0; i < chunk.length; i += 1) {
        applyStatusDelta(counts, chunk[i], 1);
      }
    }
    return counts;
  }
  for (let i = 0; i < results.length; i += 1) {
    applyStatusDelta(counts, results[i], 1);
  }
  return counts;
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
    out = flattenResultChunks(state.chunks, state.length);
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
 * Wraps existing store `resultChunks` into a `ScanResultCollections` without
 * flattening or copying chunks.
 */
export function collectionsFromStoreChunks(
  chunks: ResultChunks,
  positions: Map<number, number>,
  metrics: ScanUiMetrics,
  statusCounts: ScanStatusCounts,
  version: number,
): ScanResultCollections {
  let validChunkLayout = true;
  let total = 0;
  for (let c = 0; c < chunks.length; c += 1) {
    const len = chunks[c].length;
    total += len;
    if (c < chunks.length - 1 && len !== RESULT_CHUNK_SIZE) {
      validChunkLayout = false;
    } else if (len > RESULT_CHUNK_SIZE) {
      validChunkLayout = false;
    }
  }

  const backingChunks = validChunkLayout
    ? (chunks as ChannelResult[][])
    : chunksFromFlat(flattenResultChunks(chunks, total));

  return createChunkedCollections(
    {
      chunks: backingChunks,
      length: total,
      cachedFlat: null,
      baseFlat: null,
      patches: null,
    },
    positions,
    metrics,
    statusCounts,
    version,
  );
}

/**
 * Builds an initialized `ScanResultCollections` from arbitrary source items
 * in a single pass (256-chunks, position map, metrics, statusCounts) without
 * allocating an extra flat array.
 */
export function buildResultCollectionsFrom<T>(
  source: readonly T[],
  mapItem: (item: T) => ChannelResult,
  version = 0,
): ScanResultCollections {
  const length = source.length;
  const positions = new Map<number, number>();
  const statusCounts = emptyStatusCounts();
  let lowFpsCount = 0;

  const chunkCount = Math.ceil(length / RESULT_CHUNK_SIZE);
  const chunks: ChannelResult[][] = new Array(chunkCount);
  for (let c = 0; c < chunkCount; c += 1) {
    const start = c << RESULT_CHUNK_SHIFT;
    const end = Math.min(length, start + RESULT_CHUNK_SIZE);
    const chunk: ChannelResult[] = new Array(end - start);
    for (let i = start; i < end; i += 1) {
      const result = mapItem(source[i]);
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
      cachedFlat: null,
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
 * Maps an existing chunked vector into a fresh `ScanResultCollections` in one
 * pass without materializing a flat array.
 */
export function buildResultCollectionsFromChunks(
  sourceChunks: ResultChunks,
  mapItem: (item: ChannelResult) => ChannelResult,
  version = 0,
): ScanResultCollections {
  const positions = new Map<number, number>();
  const statusCounts = emptyStatusCounts();
  let lowFpsCount = 0;
  let total = 0;

  const chunks: ChannelResult[][] = [];
  let currentChunk: ChannelResult[] = [];

  for (let c = 0; c < sourceChunks.length; c += 1) {
    const src = sourceChunks[c];
    for (let i = 0; i < src.length; i += 1) {
      const result = mapItem(src[i]);
      if (currentChunk.length === RESULT_CHUNK_SIZE) {
        chunks.push(currentChunk);
        currentChunk = [];
      }
      currentChunk.push(result);
      positions.set(result.index, total);
      total += 1;
      if (result.low_framerate) {
        lowFpsCount += 1;
      }
      applyStatusDelta(statusCounts, result, 1);
    }
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return createChunkedCollections(
    {
      chunks,
      length: total,
      cachedFlat: null,
      baseFlat: null,
      patches: null,
    },
    positions,
    {
      presentCount: total,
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

  const chunkCount = Math.ceil(length / RESULT_CHUNK_SIZE);
  const chunks: ChannelResult[][] = new Array(chunkCount);
  for (let c = 0; c < chunkCount; c += 1) {
    const start = c << RESULT_CHUNK_SHIFT;
    const end = Math.min(length, start + RESULT_CHUNK_SIZE);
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
export function getResultChunks(collections: ScanResultCollections): ResultChunks {
  return CHUNK_STATE.get(collections)?.chunks ?? chunksFromFlat(collections.flatResults);
}

/** Returns the number of tracked results without forcing flat materialization. */
export function getResultCount(collections: ScanResultCollections): number {
  return CHUNK_STATE.get(collections)?.length ?? collections.flatResults.length;
}

export type ResultLookupSource =
  | ScanResultCollections
  | {
      resultChunks: ResultChunks;
      positions: ReadonlyMap<number, number>;
    }
  | {
      flatResults: readonly ChannelResult[];
      positions: ReadonlyMap<number, number>;
    };

/** The result for a channel index, or null if it has not been checked yet. */
export function resultAtIndex(
  collections: ResultLookupSource,
  index: number,
): ChannelResult | null {
  const position = collections.positions.get(index);
  if (position == null) return null;
  const chunkState = CHUNK_STATE.get(collections as ScanResultCollections);
  if (chunkState) {
    return (
      chunkState.chunks[position >> RESULT_CHUNK_SHIFT]?.[position & RESULT_CHUNK_MASK] ?? null
    );
  }
  if ("resultChunks" in collections) {
    return chunkedResultAt(collections.resultChunks, position);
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
  const prevPositions = previous.positions;
  let positions = prevPositions;
  const prevStatusCounts = previous.statusCounts ?? computeStatusCounts(prevChunks);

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

  const ensureOwnPositions = (): Map<number, number> => {
    if (positions === prevPositions) {
      positions = new Map(prevPositions);
    }
    return positions;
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
      position == null
        ? null
        : (chunks[position >> RESULT_CHUNK_SHIFT]?.[position & RESULT_CHUNK_MASK] ?? null);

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
      const chunkIndex = nextPos >> RESULT_CHUNK_SHIFT;
      const owned = ensureOwnChunks();
      if (chunkIndex >= owned.length) {
        owned.push([result]);
      } else {
        ensureOwnChunk(chunkIndex).push(result);
      }
      ensureOwnPositions().set(result.index, nextPos);
      length += 1;
      recordPatch(nextPos, result);
      continue;
    }

    const chunkIndex = position >> RESULT_CHUNK_SHIFT;
    ensureOwnChunk(chunkIndex)[position & RESULT_CHUNK_MASK] = result;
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
