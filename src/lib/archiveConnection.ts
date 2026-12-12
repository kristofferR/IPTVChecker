import { useAppStore } from "../store";
import type { AppStore } from "../store/types";
import { isArchiveProbesSuspended } from "./archiveProbe";

/** A native cast can outlive the webview before its status listener mounts. */
export async function checkArchiveCast(state: AppStore): Promise<boolean> {
  if (state.castActive) return false;
  const status = await state.checkNativeCastActiveForConnection?.();
  return status?.kind === "ready";
}

/** Recheck the rows and scan after awaiting native cast status. */
export function archiveRequestIsCurrent(initial: AppStore): boolean {
  const state = useAppStore.getState();
  return (
    !isArchiveProbesSuspended() &&
    state.checkNativeCastActiveForConnection === initial.checkNativeCastActiveForConnection &&
    state.playlist === initial.playlist &&
    state.playlistSourceGeneration === initial.playlistSourceGeneration &&
    state.archiveProbeGeneration === initial.archiveProbeGeneration &&
    state.scanRunToken === initial.scanRunToken &&
    state.dispatcharrOrders === initial.dispatcharrOrders
  );
}
