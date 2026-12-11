import { cancelEpgLoad } from "./tauri";

type CancelEpgHandler = () => Promise<void>;

let registeredCancelEpg: CancelEpgHandler | null = null;
let fallbackCancelQueue: Promise<void> = Promise.resolve();

/**
 * Registers `epgLoader.cancelEpgLoads` once `epgLoader` loads so playlist
 * transitions can cancel outgoing EPG work without pulling `epgLoader` (and
 * `dispatcharr`) into the cold-start bundle.
 */
export function registerEpgCancelHandler(handler: CancelEpgHandler): void {
  registeredCancelEpg = handler;
}

/**
 * Cancellations issued before the loader registered. The loader's first load
 * waits for them so it cannot start ahead of an outgoing playlist's cancel.
 */
export function pendingFallbackEpgCancels(): Promise<void> {
  return fallbackCancelQueue;
}

export function cancelEpgLoadsBridge(): Promise<void> {
  if (registeredCancelEpg) {
    return registeredCancelEpg();
  }
  fallbackCancelQueue = fallbackCancelQueue.then(() => cancelEpgLoad().catch(() => {}));
  return fallbackCancelQueue;
}
