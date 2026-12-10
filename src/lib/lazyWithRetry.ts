import { type ComponentType, type LazyExoticComponent, lazy } from "react";

// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's generic component constraint.
type AnyComponent = ComponentType<any>;

export interface RetryableLazy<T extends AnyComponent> {
  getComponent: () => LazyExoticComponent<T>;
  /** Replaces the cached React.lazy wrapper so a failed chunk load can be retried cleanly. */
  reset: () => LazyExoticComponent<T>;
  /** Triggers the underlying import without rejecting on transient failures. */
  preload: () => Promise<void>;
}

export function createRetryableLazy<T extends AnyComponent>(
  factory: () => Promise<{ default: T }>,
): RetryableLazy<T> {
  let current = lazy(factory);
  return {
    getComponent: () => current,
    reset: () => {
      current = lazy(factory);
      return current;
    },
    preload: () =>
      factory().then(
        () => undefined,
        () => undefined,
      ),
  };
}

const VITE_PRELOAD_RELOAD_KEY = "iptv-checker:vite-preload-reloaded";
const VITE_PRELOAD_RELOAD_COOLDOWN_MS = 30_000;

export interface PreloadErrorEventLike {
  preventDefault: () => void;
  payload?: unknown;
}

export interface PreloadRecoveryEnv {
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  reload: () => void;
  now?: () => number;
}

/**
 * Handles Vite's `vite:preloadError` event by reloading the document once per
 * chunk error signature within a cooldown window (guarded in `sessionStorage`
 * to avoid reload loops), enabling older webviews that cache failed ESM URLs
 * to recover cleanly.
 */
export function handleVitePreloadError(
  event: PreloadErrorEventLike,
  env: PreloadRecoveryEnv = {
    storage: typeof window !== "undefined" ? window.sessionStorage : null,
    reload: () => window.location.reload(),
  },
): boolean {
  const payload = event.payload;
  const signature =
    payload instanceof Error
      ? payload.message
      : typeof payload === "string" && payload.length > 0
        ? payload
        : "preload-error";
  const now = (env.now ?? Date.now)();
  try {
    const raw = env.storage?.getItem(VITE_PRELOAD_RELOAD_KEY);
    if (raw) {
      const separator = raw.lastIndexOf("@");
      if (separator > 0) {
        const previousSignature = raw.slice(0, separator);
        const previousTime = Number(raw.slice(separator + 1));
        if (
          previousSignature === signature &&
          Number.isFinite(previousTime) &&
          now - previousTime < VITE_PRELOAD_RELOAD_COOLDOWN_MS
        ) {
          return false;
        }
      }
    }
    env.storage?.setItem(VITE_PRELOAD_RELOAD_KEY, `${signature}@${now}`);
  } catch {
    // Without sessionStorage we cannot guard against an infinite reload loop.
    return false;
  }
  event.preventDefault();
  env.reload();
  return true;
}
