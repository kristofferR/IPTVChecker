import type { StateCreator } from "zustand";
import type { AppStore, PlayerSlice } from "../types";

export const createPlayerSlice: StateCreator<AppStore, [], [], PlayerSlice> = (set) => ({
  playIntentActive: false,
  castActive: false,
  checkNativeCastActiveForConnection: null,
  externalPlaybackActive: false,
  externalLaunchPendingCount: 0,
  pendingPlaybackChannel: null,
  sampleCaptureActive: false,

  setPlayIntentActive: (playIntentActive) => set({ playIntentActive }),
  setCastActive: (castActive) => set({ castActive }),
  setExternalPlaybackActive: (externalPlaybackActive) => set({ externalPlaybackActive }),
  beginExternalLaunch: () =>
    set((state) => ({ externalLaunchPendingCount: state.externalLaunchPendingCount + 1 })),
  endExternalLaunch: () =>
    set((state) => ({
      externalLaunchPendingCount: Math.max(0, state.externalLaunchPendingCount - 1),
    })),
  setPendingPlaybackChannel: (pendingPlaybackChannel) => set({ pendingPlaybackChannel }),
  setSampleCaptureActive: (sampleCaptureActive) => set({ sampleCaptureActive }),
});
