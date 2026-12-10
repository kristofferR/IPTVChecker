/**
 * Tiny decoupling bridge so the Zustand store (`playlistSlice`) and playlist
 * loaders can clear playback telemetry on playlist switch without statically
 * pulling `playbackTelemetry.ts` into the cold-start or secondary-window bundles.
 */
type ResetListener = () => void;

const resetListeners = new Set<ResetListener>();

export function registerPlaybackTelemetryReset(listener: ResetListener): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

export function clearPlaybackTelemetry(): void {
  for (const listener of resetListeners) {
    listener();
  }
}
