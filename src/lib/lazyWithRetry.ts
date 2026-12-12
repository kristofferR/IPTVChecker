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
  let loaded: { default: T } | null = null;
  let pending: Promise<{ default: T }> | null = null;
  const load = () => {
    pending ??= factory().then(
      (module) => {
        loaded = module;
        return module;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    );
    return pending;
  };
  // Once the chunk has loaded (e.g. via `preload`), hand React a thenable that
  // resolves synchronously. A plain promise makes React.lazy suspend on first
  // render anyway, and React then holds the fallback for its 300 ms throttle.
  const ctor = (): Promise<{ default: T }> => {
    const module = loaded;
    if (!module) return load();
    return {
      // biome-ignore lint/suspicious/noThenProperty: a synchronous thenable is the point.
      then: (resolve: (value: { default: T }) => unknown) => resolve(module),
    } as Promise<{ default: T }>;
  };
  let current = lazy(ctor);
  return {
    getComponent: () => current,
    reset: () => {
      current = lazy(ctor);
      return current;
    },
    preload: () =>
      load().then(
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
 * Handles Vite's `vite:preloadError` event by reloading the document at most
 * once per cooldown window across all chunk errors (guarded in `sessionStorage`
 * to prevent reload loops even when distinct chunks fail alternately, and
 * failing closed without reloading if storage is unavailable).
 */
export function handleVitePreloadError(
  event: PreloadErrorEventLike,
  env?: PreloadRecoveryEnv,
): boolean {
  const now = (env?.now ?? Date.now)();
  const reload = env?.reload ?? (() => window.location.reload());
  try {
    const storage =
      env && "storage" in env
        ? env.storage
        : typeof window !== "undefined"
          ? window.sessionStorage
          : null;
    if (!storage) {
      // Without sessionStorage we cannot guard against an infinite reload loop.
      return false;
    }
    const raw = storage.getItem(VITE_PRELOAD_RELOAD_KEY);
    if (raw) {
      const previousTime = Number(raw);
      if (Number.isFinite(previousTime) && now - previousTime < VITE_PRELOAD_RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    storage.setItem(VITE_PRELOAD_RELOAD_KEY, String(now));
  } catch {
    // Without working sessionStorage we cannot guard against an infinite reload loop.
    return false;
  }
  event.preventDefault();
  reload();
  return true;
}
