import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getLogoCacheStateForTests,
  getLogoStatus,
  MAX_CONCURRENT_LOGO_LOADS,
  requestLogoLoad,
  resetLogoCacheForTests,
  setLogoScrolling,
  subscribeToLogo,
} from "../src/lib/logoCache";

interface PendingLoad {
  url: string;
  succeed: () => void;
  fail: () => void;
}

describe("logoCache", () => {
  const prevImage = globalThis.Image;
  let pendingLoads: PendingLoad[] = [];
  let maxConcurrent = 0;
  let activeCount = 0;
  let totalStarted = 0;

  class MockImage {
    decoding = "";
    referrerPolicy = "";
    complete = false;
    naturalWidth = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = "";

    set src(value: string) {
      this._src = value;
      if (!value) return;
      totalStarted += 1;
      activeCount += 1;
      if (activeCount > maxConcurrent) maxConcurrent = activeCount;
      pendingLoads.push({
        url: value,
        succeed: () => {
          this.complete = true;
          this.naturalWidth = 64;
          activeCount = Math.max(0, activeCount - 1);
          this.onload?.();
        },
        fail: () => {
          activeCount = Math.max(0, activeCount - 1);
          this.onerror?.();
        },
      });
    }

    get src() {
      return this._src;
    }

    decode(): Promise<void> {
      return Promise.resolve();
    }
  }

  beforeEach(() => {
    resetLogoCacheForTests();
    pendingLoads = [];
    maxConcurrent = 0;
    activeCount = 0;
    totalStarted = 0;
    (globalThis as unknown as { Image: typeof MockImage }).Image = MockImage;
  });

  afterEach(() => {
    resetLogoCacheForTests();
    (globalThis as unknown as { Image: typeof prevImage }).Image = prevImage;
  });

  test("getLogoStatus is pure read-only and never mutates the cache", () => {
    expect(getLogoStatus(null)).toBe("idle");
    expect(getLogoStatus("https://logos.example.invalid/pure.png")).toBe("idle");
    expect(getLogoCacheStateForTests().cacheSize).toBe(0);
  });

  test("does not notify listeners on idle -> loading, only on ready or error", async () => {
    const urlOk = "https://logos.example.invalid/ok.png";
    const urlErr = "https://logos.example.invalid/err.png";
    let okNotifies = 0;
    let errNotifies = 0;

    const unsubOk = subscribeToLogo(urlOk, () => {
      okNotifies += 1;
    });
    const unsubErr = subscribeToLogo(urlErr, () => {
      errNotifies += 1;
    });

    requestLogoLoad(urlOk);
    requestLogoLoad(urlErr);

    // Loading started without notifying listeners.
    expect(getLogoStatus(urlOk)).toBe("loading");
    expect(getLogoStatus(urlErr)).toBe("loading");
    expect(okNotifies).toBe(0);
    expect(errNotifies).toBe(0);

    pendingLoads[0].succeed();
    pendingLoads[1].fail();
    await Promise.resolve();
    await Promise.resolve();

    expect(getLogoStatus(urlOk)).toBe("ready");
    expect(getLogoStatus(urlErr)).toBe("error");
    expect(okNotifies).toBe(1);
    expect(errNotifies).toBe(1);

    unsubOk();
    unsubErr();
  });

  test("enforces bounded concurrency and drops queued URLs when listeners unmount", async () => {
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < 40; i += 1) {
      const url = `https://logos.example.invalid/item-${i}.png`;
      unsubs.push(subscribeToLogo(url, () => {}));
      requestLogoLoad(url);
    }

    expect(totalStarted).toBe(MAX_CONCURRENT_LOGO_LOADS);
    expect(maxConcurrent).toBe(MAX_CONCURRENT_LOGO_LOADS);
    expect(getLogoCacheStateForTests().queuedCount).toBe(40 - MAX_CONCURRENT_LOGO_LOADS);

    // Unmount middle queued items before they ever start.
    for (let i = MAX_CONCURRENT_LOGO_LOADS; i < 35; i += 1) {
      unsubs[i]();
    }
    expect(getLogoCacheStateForTests().queuedCount).toBe(5);

    // Drain remaining loads.
    for (let pass = 0; pass < 20; pass += 1) {
      const batch = pendingLoads.splice(0, pendingLoads.length);
      if (batch.length === 0) break;
      for (const load of batch) load.succeed();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(maxConcurrent).toBeLessThanOrEqual(MAX_CONCURRENT_LOGO_LOADS);
    // Only the initial 6 + final 5 mounted items ever started.
    expect(totalStarted).toBe(MAX_CONCURRENT_LOGO_LOADS + 5);

    for (const unsub of unsubs) unsub();
  });

  test("defers new loads while scrolling and starts only still-mounted URLs on settle", async () => {
    setLogoScrolling(true);
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < 100; i += 1) {
      const url = `https://logos.example.invalid/scroll-${i}.png`;
      unsubs.push(subscribeToLogo(url, () => {}));
      requestLogoLoad(url);
      if (i >= 10) {
        unsubs[i - 10]();
      }
    }

    // Zero images started while actively scrolling.
    expect(totalStarted).toBe(0);
    expect(getLogoCacheStateForTests().queuedCount).toBe(10);

    setLogoScrolling(false);
    expect(totalStarted).toBe(MAX_CONCURRENT_LOGO_LOADS);

    for (let pass = 0; pass < 20; pass += 1) {
      const batch = pendingLoads.splice(0, pendingLoads.length);
      if (batch.length === 0) break;
      for (const load of batch) load.succeed();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(totalStarted).toBe(10);
    for (let i = 90; i < 100; i += 1) unsubs[i]();
  });
});
