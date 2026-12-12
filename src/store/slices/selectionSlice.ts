import type { StateCreator } from "zustand";
import type { AppStore, SelectionSlice } from "../types";

export const createSelectionSlice: StateCreator<AppStore, [], [], SelectionSlice> = (set) => ({
  selectedChannel: null,
  selectedChannelIndices: [],
  selectedRowCount: 0,
  selectedTableSelection: null,

  setSelectedChannel: (selectedChannel) => set({ selectedChannel }),
  setSelectedChannelIndices: (selectedChannelIndices, selectedRowCount, rows) =>
    set((state) => ({
      selectedChannelIndices,
      selectedRowCount,
      selectedTableSelection: rows
        ? { sourceGeneration: state.playlistSourceGeneration, rows }
        : null,
    })),
});
