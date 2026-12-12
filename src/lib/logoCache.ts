import { useCallback, useSyncExternalStore } from "react";

export type LogoCacheStatus = "idle" | "loading" | "ready" | "error";

interface LogoCacheEntry {
  status: LogoCacheStatus;
  listeners: Set<() => void>;
  inFlight: boolean;
  queued: boolean;
  coolingDown: boolean;
  retried: boolean;
}

const LOGO_CACHE_LIMIT = 4096;
export const MAX_CONCURRENT_LOGO_LOADS = 6;
const DEFAULT_LOGO_LOAD_TIMEOUT_MS = 12_000;
const DEFAULT_LOGO_RETRY_COOLDOWN_MS = 15_000;

const logoCache = new Map<string, LogoCacheEntry>();
const pendingQueue = new Set<string>();
let activeLoadCount = 0;
let scrollDeferCount = 0;
let logoLoadTimeoutMs = DEFAULT_LOGO_LOAD_TIMEOUT_MS;
let logoRetryCooldownMs = DEFAULT_LOGO_RETRY_COOLDOWN_MS;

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
    coolingDown: false,
    retried: false,
  };
  logoCache.set(url, next);
  evictLogoCacheEntries();
  return next;
}

function startLogoCooldown(url: string, entry: LogoCacheEntry): void {
  entry.coolingDown = true;
  setTimeout(() => {
    entry.coolingDown = false;
    // Allow one automatic retry per continuous subscription, through the same
    // concurrency and scrolling limits as a cold load.
    if (logoCache.get(url) !== entry || !entry.listeners.size || entry.retried) return;
    entry.retried = true;
    enqueueLogoEntry(url, entry);
  }, logoRetryCooldownMs);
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

  let settled = false;
  let loadTriggered = false;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const settle = (
    nextStatus: "idle" | "ready" | "error",
    abortImage = false,
    shouldNotify = true,
  ) => {
    if (settled) return;
    settled = true;
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    image.onload = null;
    image.onerror = null;
    if (abortImage) {
      image.src = "";
    }
    entry.status = nextStatus;
    entry.inFlight = false;
    activeLoadCount = Math.max(0, activeLoadCount - 1);
    if (shouldNotify) {
      notify(entry);
    }
    evictLogoCacheEntries();
    pumpLogoQueue();
  };

  timeoutId = setTimeout(() => {
    if (loadTriggered) {
      // Image already loaded; treat a hung decode() like a rejected decode().
      settle("ready", false, true);
      return;
    }
    startLogoCooldown(url, entry);
    settle("idle", true, false);
  }, logoLoadTimeoutMs);

  const onLoaded = async () => {
    if (loadTriggered || settled) return;
    loadTriggered = true;
    image.onload = null;
    image.onerror = null;
    try {
      if (typeof image.decode === "function") {
        await image.decode();
      }
    } catch {
      // Browsers can reject decode() for already-decoded or SVG images.
    }
    settle("ready", false, true);
  };

  image.onload = () => {
    void onLoaded();
  };
  image.onerror = () => {
    settle("error", false, true);
  };
  image.src = url;
  if (!settled && image.complete && image.naturalWidth > 0) {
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

function enqueueLogoEntry(url: string, entry: LogoCacheEntry): void {
  if (
    entry.status === "ready" ||
    entry.status === "error" ||
    entry.inFlight ||
    entry.queued ||
    entry.listeners.size === 0 ||
    entry.coolingDown
  ) {
    return;
  }

  entry.queued = true;
  pendingQueue.add(url);
  pumpLogoQueue();
}

export function requestLogoLoad(url: string): void {
  const entry = getOrCreateLogoEntry(url);
  enqueueLogoEntry(url, entry);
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
  // Enqueue immediately upon subscription so cold logos always start once
  // mounted (avoids racing a separate useEffect against useSyncExternalStore).
  enqueueLogoEntry(url, entry);
  return () => {
    entry.listeners.delete(onStoreChange);
    if (entry.listeners.size > 0) return;
    entry.retried = false;
    if (entry.queued) {
      entry.queued = false;
      pendingQueue.delete(url);
    }
  };
}

/** Pure read-only cache inspection. */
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
  const getSnapshot = useCallback(() => {
    // React rechecks the snapshot immediately after subscribing, even without a notification.
    const status = getLogoStatus(url);
    return status === "loading" ? "idle" : status;
  }, [url]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Test-only timeout configuration for deterministic stall tests. */
export function setLogoLoadTimeoutMsForTests(ms: number): void {
  logoLoadTimeoutMs = ms;
}

/** Test-only retry cooldown configuration for deterministic recovery tests. */
export function setLogoRetryCooldownMsForTests(ms: number): void {
  logoRetryCooldownMs = ms;
}

/** Test-only reset for isolating unit tests and benchmarks. */
export function resetLogoCacheForTests(): void {
  logoCache.clear();
  pendingQueue.clear();
  activeLoadCount = 0;
  scrollDeferCount = 0;
  logoLoadTimeoutMs = DEFAULT_LOGO_LOAD_TIMEOUT_MS;
  logoRetryCooldownMs = DEFAULT_LOGO_RETRY_COOLDOWN_MS;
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
