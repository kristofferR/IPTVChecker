import type { StateCreator } from "zustand";
import { clearPlaybackTelemetry } from "../../lib/playbackTelemetryBridge";
import type { AppStore, PlaylistSlice } from "../types";

/** Invalidate source-bound work even when a fresh open reuses the same identity. */
export function playlistSourcePatch(
  state: Pick<PlaylistSlice, "playlist" | "playlistSourceGeneration">,
  playlist: PlaylistSlice["playlist"],
  freshOpen = false,
) {
  const previousIdentity = state.playlist?.source_identity ?? state.playlist?.file_path;
  const nextIdentity = playlist?.source_identity ?? playlist?.file_path;
  if (previousIdentity !== nextIdentity) clearPlaybackTelemetry();
  else if (!freshOpen) return { playlist };
  return {
    playlist,
    playlistSourceGeneration: state.playlistSourceGeneration + 1,
    menuExportRequest: null,
  };
}

export const createPlaylistSlice: StateCreator<AppStore, [], [], PlaylistSlice> = (set) => ({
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

  setPlaylist: (playlist) => set((state) => playlistSourcePatch(state, playlist)),
  setCachedSourcePreview: (cachedSourcePreview) => set({ cachedSourcePreview }),
  setPlaylistLoading: (playlistLoading) => set({ playlistLoading }),
  setPlaylistLoadProgress: (playlistLoadProgress) => set({ playlistLoadProgress }),
  setPlaylistOpenError: (playlistOpenError) => set({ playlistOpenError }),
  setRecentPlaylists: (recentPlaylists) => set({ recentPlaylists }),
  setSavedPlaylists: (savedPlaylists) => set({ savedPlaylists }),
  setCurrentSourceDescriptor: (currentSourceDescriptor) => set({ currentSourceDescriptor }),
  setLastAppliedSourceFilter: (lastAppliedSourceFilter) => set({ lastAppliedSourceFilter }),
});
