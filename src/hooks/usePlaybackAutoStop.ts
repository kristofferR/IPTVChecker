import { useEffect } from "react";
import { getLoadedDispatcharrModule } from "../lib/dispatcharrMeta";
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
    const state = useAppStore.getState();
    const view = getLoadedDispatcharrModule()?.getDispatcharrView(
      state.resultChunks,
      state.dispatcharrOrders,
    );
    // Guide can play a channel's catch-up stream while its primary stays selected.
    const selectedPrimary =
      selectedChannelIndex === null
        ? null
        : (view?.byStreamIndex.get(selectedChannelIndex)?.primary.index ?? selectedChannelIndex);
    const playbackPrimary =
      view?.byStreamIndex.get(playbackChannelIndex)?.primary.index ?? playbackChannelIndex;
    if (selectedPrimary === null || selectedPrimary !== playbackPrimary) {
      useAppStore.getState().setPlayIntentActive(false);
      stopStream();
    }
  }, [selectedChannelIndex, playbackChannelIndex, stopStream]);
}
