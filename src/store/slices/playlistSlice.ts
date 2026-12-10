import type { StateCreator } from "zustand";
import { clearPlaybackTelemetry } from "../../lib/playbackTelemetryBridge";
import type { AppStore, PlaylistSlice } from "../types";

export const createPlaylistSlice: StateCreator<AppStore, [], [], PlaylistSlice> = (set, get) => ({
  playlist: null,
  playlistSourceGeneration: 0,
  cachedSourcePreview: null,
  playlistLoading: false,
  playlistLoadProgress: null,
  playlistOpenError: null,
  recentPlaylists: [],
  savedPlaylists: [],
  currentSourceDescriptor: null,
  lastAppliedSourceFilter: "",

  setPlaylist: (playlist) => {
    const previous = get().playlist;
    const previousIdentity = previous?.source_identity ?? previous?.file_path;
    const nextIdentity = playlist?.source_identity ?? playlist?.file_path;
    if (previousIdentity !== nextIdentity) {
      clearPlaybackTelemetry();
      set((state) => ({
        playlist,
        playlistSourceGeneration: state.playlistSourceGeneration + 1,
        menuExportRequest: null,
      }));
      return;
    }
    set({ playlist });
  },
  setCachedSourcePreview: (cachedSourcePreview) => set({ cachedSourcePreview }),
  setPlaylistLoading: (playlistLoading) => set({ playlistLoading }),
  setPlaylistLoadProgress: (playlistLoadProgress) => set({ playlistLoadProgress }),
  setPlaylistOpenError: (playlistOpenError) => set({ playlistOpenError }),
  setRecentPlaylists: (recentPlaylists) => set({ recentPlaylists }),
  setSavedPlaylists: (savedPlaylists) => set({ savedPlaylists }),
  setCurrentSourceDescriptor: (currentSourceDescriptor) => set({ currentSourceDescriptor }),
  setLastAppliedSourceFilter: (lastAppliedSourceFilter) => set({ lastAppliedSourceFilter }),
});
