import type { StateCreator } from "zustand";
import type { AppStore, ArchiveSlice } from "../types";

export const createArchiveSlice: StateCreator<AppStore, [], [], ArchiveSlice> = (set) => ({
  archiveProbes: {},
  runningArchiveProbeCount: 0,
  archiveProbeGeneration: 0,
  archiveGuideTestRunning: false,
  epgLoadSummary: null,
  archiveVerifyRun: null,
  verifyCatchupAfterScan: false,
  archiveDownloads: {},

  setArchiveProbe: (generation, index, entry) =>
    set((state) => {
      if (state.archiveProbeGeneration !== generation) {
        return state;
      }
      const prevRunning = state.archiveProbes[index]?.running ? 1 : 0;
      const nextRunning = entry.running ? 1 : 0;
      return {
        archiveProbes: { ...state.archiveProbes, [index]: entry },
        runningArchiveProbeCount: Math.max(
          0,
          state.runningArchiveProbeCount - prevRunning + nextRunning,
        ),
      };
    }),
  setArchiveProbesBatch: (generation, updates, verifyRun) =>
    set((state) => {
      if (state.archiveProbeGeneration !== generation) {
        return state;
      }
      if (updates.length === 0) {
        return verifyRun === undefined ? state : { archiveVerifyRun: verifyRun };
      }
      const nextProbes = { ...state.archiveProbes };
      let runningDelta = 0;
      for (let i = 0; i < updates.length; i += 1) {
        const [index, entry] = updates[i];
        const prevRunning = nextProbes[index]?.running ? 1 : 0;
        const nextRunning = entry.running ? 1 : 0;
        runningDelta += nextRunning - prevRunning;
        nextProbes[index] = entry;
      }
      const runningArchiveProbeCount = Math.max(0, state.runningArchiveProbeCount + runningDelta);
      if (verifyRun === undefined) {
        return { archiveProbes: nextProbes, runningArchiveProbeCount };
      }
      return {
        archiveProbes: nextProbes,
        runningArchiveProbeCount,
        archiveVerifyRun: verifyRun,
      };
    }),
  setArchiveGuideTestRunning: (archiveGuideTestRunning) => set({ archiveGuideTestRunning }),
  setEpgLoadSummary: (epgLoadSummary) => set({ epgLoadSummary }),
  setArchiveVerifyRun: (archiveVerifyRun) => set({ archiveVerifyRun }),
  setVerifyCatchupAfterScan: (verifyCatchupAfterScan) => set({ verifyCatchupAfterScan }),
  upsertArchiveDownload: (download) =>
    set((state) => ({
      archiveDownloads: { ...state.archiveDownloads, [download.id]: download },
    })),
  patchArchiveDownload: (id, patch) =>
    set((state) => {
      const current = state.archiveDownloads[id];
      if (!current) return state;
      return { archiveDownloads: { ...state.archiveDownloads, [id]: { ...current, ...patch } } };
    }),
  removeArchiveDownload: (id) =>
    set((state) => {
      if (!(id in state.archiveDownloads)) return state;
      const { [id]: _removed, ...rest } = state.archiveDownloads;
      return { archiveDownloads: rest };
    }),
  clearArchiveProbes: () =>
    set((state) => ({
      archiveProbes: {},
      runningArchiveProbeCount: 0,
      archiveProbeGeneration: state.archiveProbeGeneration + 1,
      epgLoadSummary: null,
    })),
});
