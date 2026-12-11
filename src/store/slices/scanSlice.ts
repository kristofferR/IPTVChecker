import type { StateCreator } from "zustand";
import {
  computeStatusCounts,
  EMPTY_POSITION_INDEX,
  emptyStatusCounts,
} from "../../hooks/useScan.helpers";
import type {
  AppStore,
  ScanCollectionsUpdate,
  ScanRuntimeUpdate,
  ScanSlice,
  ScanTelemetry,
} from "../types";

export const EMPTY_TELEMETRY: ScanTelemetry = {
  throughputChannelsPerSecond: null,
  etaSeconds: null,
};

function buildCollectionPatch(state: AppStore, update: ScanCollectionsUpdate): Partial<ScanSlice> {
  return {
    resultChunks: update.resultChunks,
    resultCount: update.resultCount,
    resultsVersion: update.resultsVersion ?? state.resultsVersion + 1,
    epgScopeVersion: update.epgScopeVersion ?? state.epgScopeVersion,
    resultPositions: update.resultPositions,
    uiMetrics: update.uiMetrics,
    statusCounts: update.statusCounts ?? computeStatusCounts(update.resultChunks),
  };
}

export const createScanSlice: StateCreator<AppStore, [], [], ScanSlice> = (set) => ({
  resultChunks: [],
  resultCount: 0,
  resultsVersion: 0,
  epgScopeVersion: 0,
  resultPositions: EMPTY_POSITION_INDEX,
  uiMetrics: { presentCount: 0, lowFpsCount: 0, mislabeledCount: 0 },
  statusCounts: emptyStatusCounts(),
  duplicateIndices: new Set(),
  progress: null,
  summary: null,
  scanState: "idle",
  scanError: null,
  telemetry: EMPTY_TELEMETRY,
  screenshotsPaused: false,
  networkPaused: false,
  busyAccounts: [],

  applyScanCollections: (update: ScanCollectionsUpdate) =>
    set((state) => buildCollectionPatch(state, update)),
  applyScanRuntime: (update: ScanRuntimeUpdate) => set(update),
  applyScanFlush: (collections: ScanCollectionsUpdate | null, runtime: ScanRuntimeUpdate | null) =>
    set((state) => {
      if (!collections && !runtime) return state;
      if (!collections) return runtime!;
      if (!runtime) return buildCollectionPatch(state, collections);
      return {
        ...runtime,
        ...buildCollectionPatch(state, collections),
      };
    }),
});
