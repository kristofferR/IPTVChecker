// LRU-capped: each data URL can retain 50–200 KB. Stable app-cache paths
// are invalidated when a new playback frame replaces their bytes.
const LIMIT = 50;
const cache = new Map<string, string>();
const listeners = new Set<() => void>();
let revision = 0;

export function getCachedScreenshot(path: string) {
  const value = cache.get(path);
  if (value) {
    cache.delete(path);
    cache.set(path, value);
  }
  return value;
}

export function cacheScreenshot(path: string, data: string) {
  cache.delete(path);
  while (cache.size >= LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(path, data);
}

export function clearScreenshotCache() {
  cache.clear();
}

export function invalidateScreenshot(path: string) {
  cache.delete(path);
  revision += 1;
  for (const listener of listeners) listener();
}

export function screenshotCacheRevision() {
  return revision;
}

export function subscribeScreenshotCache(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
