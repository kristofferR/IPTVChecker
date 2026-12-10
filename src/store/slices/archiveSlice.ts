import type { StateCreator } from "zustand";
import type { ArchiveProbeEntry } from "../../lib/archiveProbe";
import type { AppStore, ArchiveSlice } from "../types";

function isRunningAt(
  active: Record<number, ArchiveProbeEntry>,
  committed: Record<number, ArchiveProbeEntry>,
  index: number,
): number {
  return (active[index] ?? committed[index])?.running ? 1 : 0;
}

export const createArchiveSlice: StateCreator<AppStore, [], [], ArchiveSlice> = (set) => ({
  archiveProbes: {},
  activeArchiveProbes: {},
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
      const prevRunning = isRunningAt(state.activeArchiveProbes, state.archiveProbes, index);
      const nextRunning = entry.running ? 1 : 0;
      let nextActive: Record<number, ArchiveProbeEntry> | undefined;
      if (index in state.activeArchiveProbes) {
        const { [index]: _removed, ...rest } = state.activeArchiveProbes;
        nextActive = rest;
      }
      return {
        archiveProbes: { ...state.archiveProbes, [index]: entry },
        ...(nextActive ? { activeArchiveProbes: nextActive } : {}),
        runningArchiveProbeCount: Math.max(
          0,
          state.runningArchiveProbeCount - prevRunning + nextRunning,
        ),
      };
    }),
  setActiveArchiveProbe: (generation, index, entry, verifyRun) =>
    set((state) => {
      if (state.archiveProbeGeneration !== generation) {
        return state;
      }
      const prevRunning = isRunningAt(state.activeArchiveProbes, state.archiveProbes, index);
      let nextActive: Record<number, ArchiveProbeEntry>;
      let nextRunning: number;
      if (entry === null) {
        if (!(index in state.activeArchiveProbes)) {
          return verifyRun === undefined ? state : { archiveVerifyRun: verifyRun };
        }
        const { [index]: _removed, ...rest } = state.activeArchiveProbes;
        nextActive = rest;
        nextRunning = state.archiveProbes[index]?.running ? 1 : 0;
      } else {
        nextActive = { ...state.activeArchiveProbes, [index]: entry };
        nextRunning = entry.running ? 1 : 0;
      }
      const runningArchiveProbeCount = Math.max(
        0,
        state.runningArchiveProbeCount - prevRunning + nextRunning,
      );
      if (verifyRun === undefined) {
        return { activeArchiveProbes: nextActive, runningArchiveProbeCount };
      }
      return {
        activeArchiveProbes: nextActive,
        runningArchiveProbeCount,
        archiveVerifyRun: verifyRun,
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
      let nextActive: Record<number, ArchiveProbeEntry> | null = null;
      let runningDelta = 0;
      for (let i = 0; i < updates.length; i += 1) {
        const [index, entry] = updates[i];
        const currentActive = nextActive ?? state.activeArchiveProbes;
        const prevRunning = isRunningAt(currentActive, nextProbes, index);
        if (index in currentActive) {
          nextActive ??= { ...state.activeArchiveProbes };
          delete nextActive[index];
        }
        const nextRunning = entry.running ? 1 : 0;
        runningDelta += nextRunning - prevRunning;
        nextProbes[index] = entry;
      }
      const runningArchiveProbeCount = Math.max(0, state.runningArchiveProbeCount + runningDelta);
      return {
        archiveProbes: nextProbes,
        ...(nextActive ? { activeArchiveProbes: nextActive } : {}),
        runningArchiveProbeCount,
        ...(verifyRun === undefined ? {} : { archiveVerifyRun: verifyRun }),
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
      activeArchiveProbes: {},
      runningArchiveProbeCount: 0,
      archiveProbeGeneration: state.archiveProbeGeneration + 1,
      epgLoadSummary: null,
    })),
});
