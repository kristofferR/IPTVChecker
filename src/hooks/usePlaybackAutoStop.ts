import { useEffect } from "react";
import { useAppStore } from "../store";

/**
 * Stops playback when the selection moves off the playing channel or is
 * cleared. Arrow-key surfing selects and plays together; the playback facade
 * publishes the new channel synchronously so this never stops that stream.
 */
export function usePlaybackAutoStop(
  selectedChannelIndex: number | null,
  playbackChannelIndex: number | null,
  stopStream: () => void,
): void {
  useEffect(() => {
    if (playbackChannelIndex === null) return;
    if (selectedChannelIndex === null || selectedChannelIndex !== playbackChannelIndex) {
      useAppStore.getState().setPlayIntentActive(false);
      stopStream();
    }
  }, [selectedChannelIndex, playbackChannelIndex, stopStream]);
}
