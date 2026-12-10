import { useCallback, useEffect, useSyncExternalStore } from "react";

export type LogoCacheStatus = "idle" | "loading" | "ready" | "error";

interface LogoCacheEntry {
  status: LogoCacheStatus;
  listeners: Set<() => void>;
  inFlight: boolean;
  queued: boolean;
}

const LOGO_CACHE_LIMIT = 4096;
export const MAX_CONCURRENT_LOGO_LOADS = 6;

const logoCache = new Map<string, LogoCacheEntry>();
const pendingQueue = new Set<string>();
let activeLoadCount = 0;
let scrollDeferCount = 0;

function notify(entry: LogoCacheEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function evictLogoCacheEntries(): void {
  if (logoCache.size <= LOGO_CACHE_LIMIT) {
    return;
  }

  for (const [url, entry] of logoCache) {
    if (logoCache.size <= LOGO_CACHE_LIMIT) {
      return;
    }
    if (entry.listeners.size > 0 || entry.inFlight || entry.queued) {
      continue;
    }
    logoCache.delete(url);
  }
}

function getOrCreateLogoEntry(url: string): LogoCacheEntry {
  const existing = logoCache.get(url);
  if (existing) {
    logoCache.delete(url);
    logoCache.set(url, existing);
    return existing;
  }

  const next: LogoCacheEntry = {
    status: "idle",
    listeners: new Set(),
    inFlight: false,
    queued: false,
  };
  logoCache.set(url, next);
  evictLogoCacheEntries();
  return next;
}

function finishLogoLoad(entry: LogoCacheEntry): void {
  entry.inFlight = false;
  activeLoadCount = Math.max(0, activeLoadCount - 1);
  evictLogoCacheEntries();
  pumpLogoQueue();
}

function startLogoLoad(url: string, entry: LogoCacheEntry): void {
  if (entry.status === "ready" || entry.status === "error" || entry.inFlight) {
    return;
  }

  // Transition silently to "loading": ChannelLogo renders the identical fallback
  // for "idle" and "loading", so notifying here would cause a redundant render.
  entry.status = "loading";
  entry.inFlight = true;
  activeLoadCount += 1;

  const image = new Image();
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";

  const onLoaded = async () => {
    image.onload = null;
    image.onerror = null;
    try {
      if (typeof image.decode === "function") {
        await image.decode();
      }
    } catch {
      // Browsers can reject decode() for already-decoded or SVG images.
    }
    entry.status = "ready";
    notify(entry);
    finishLogoLoad(entry);
  };

  const onFailed = () => {
    image.onload = null;
    image.onerror = null;
    entry.status = "error";
    notify(entry);
    finishLogoLoad(entry);
  };

  let settled = false;
  image.onload = () => {
    if (settled) return;
    settled = true;
    void onLoaded();
  };
  image.onerror = () => {
    if (settled) return;
    settled = true;
    onFailed();
  };
  image.src = url;
  if (!settled && image.complete && image.naturalWidth > 0) {
    settled = true;
    void onLoaded();
  }
}

function pumpLogoQueue(): void {
  if (scrollDeferCount > 0) {
    return;
  }

  while (activeLoadCount < MAX_CONCURRENT_LOGO_LOADS && pendingQueue.size > 0) {
    const nextUrl = pendingQueue.values().next().value;
    if (nextUrl === undefined) {
      break;
    }
    pendingQueue.delete(nextUrl);

    const entry = logoCache.get(nextUrl);
    if (!entry) {
      continue;
    }
    entry.queued = false;
    if (
      entry.listeners.size === 0 ||
      entry.status === "ready" ||
      entry.status === "error" ||
      entry.inFlight
    ) {
      continue;
    }
    startLogoLoad(nextUrl, entry);
  }
}

export function requestLogoLoad(url: string): void {
  const entry = getOrCreateLogoEntry(url);
  if (
    entry.status === "ready" ||
    entry.status === "error" ||
    entry.inFlight ||
    entry.queued ||
    entry.listeners.size === 0
  ) {
    return;
  }

  entry.queued = true;
  pendingQueue.add(url);
  pumpLogoQueue();
}

export function setLogoScrolling(scrolling: boolean): void {
  if (scrolling) {
    scrollDeferCount += 1;
    return;
  }
  scrollDeferCount = Math.max(0, scrollDeferCount - 1);
  if (scrollDeferCount === 0) {
    pumpLogoQueue();
  }
}

export function subscribeToLogo(url: string, onStoreChange: () => void): () => void {
  const entry = getOrCreateLogoEntry(url);
  entry.listeners.add(onStoreChange);
  return () => {
    entry.listeners.delete(onStoreChange);
    if (entry.listeners.size === 0 && entry.queued) {
      entry.queued = false;
      pendingQueue.delete(url);
    }
  };
}

/** Pure read-only snapshot for `useSyncExternalStore` (never mutates the cache). */
export function getLogoStatus(url: string | null): LogoCacheStatus {
  if (!url) {
    return "idle";
  }
  return logoCache.get(url)?.status ?? "idle";
}

export function useLogoCacheStatus(url: string | null): LogoCacheStatus {
  const subscribe = useCallback(
    (onStoreChange: () => void) => (url ? subscribeToLogo(url, onStoreChange) : () => {}),
    [url],
  );
  const getSnapshot = useCallback(() => getLogoStatus(url), [url]);

  useEffect(() => {
    if (!url) {
      return;
    }
    requestLogoLoad(url);
  }, [url]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Test-only reset for isolating unit tests and benchmarks. */
export function resetLogoCacheForTests(): void {
  logoCache.clear();
  pendingQueue.clear();
  activeLoadCount = 0;
  scrollDeferCount = 0;
}

/** Test-only inspection helper. */
export function getLogoCacheStateForTests(): {
  cacheSize: number;
  queuedCount: number;
  activeLoadCount: number;
  scrollDeferCount: number;
} {
  return {
    cacheSize: logoCache.size,
    queuedCount: pendingQueue.size,
    activeLoadCount,
    scrollDeferCount,
  };
}
