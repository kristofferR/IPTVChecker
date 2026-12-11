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

export function cancelEpgLoadsBridge(): Promise<void> {
  if (registeredCancelEpg) {
    return registeredCancelEpg();
  }
  fallbackCancelQueue = fallbackCancelQueue.then(() => cancelEpgLoad().catch(() => {}));
  return fallbackCancelQueue;
}
