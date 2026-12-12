import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getLogoCacheStateForTests,
  getLogoStatus,
  MAX_CONCURRENT_LOGO_LOADS,
  resetLogoCacheForTests,
  setLogoLoadTimeoutMsForTests,
  setLogoRetryCooldownMsForTests,
  setLogoScrolling,
  subscribeToLogo,
} from "../src/lib/logoCache";

interface PendingLoad {
  url: string;
  image: MockImage;
  succeed: () => void;
  fail: () => void;
  resolveDecode: () => void;
}

let pendingLoads: PendingLoad[] = [];
let maxConcurrent = 0;
let activeCount = 0;
let totalStarted = 0;
let holdDecode = false;

class MockImage {
  decoding = "";
  referrerPolicy = "";
  complete = false;
  naturalWidth = 0;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private _src = "";
  private _resolveDecode: (() => void) | null = null;

  set src(value: string) {
    this._src = value;
    if (!value) return;
    totalStarted += 1;
    activeCount += 1;
    if (activeCount > maxConcurrent) maxConcurrent = activeCount;
    pendingLoads.push({
      url: value,
      image: this,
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
      resolveDecode: () => {
        this._resolveDecode?.();
      },
    });
  }

  get src() {
    return this._src;
  }

  decode(): Promise<void> {
    if (!holdDecode) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this._resolveDecode = resolve;
    });
  }
}

describe("logoCache", () => {
  const prevImage = globalThis.Image;

  beforeEach(() => {
    resetLogoCacheForTests();
    pendingLoads = [];
    maxConcurrent = 0;
    activeCount = 0;
    totalStarted = 0;
    holdDecode = false;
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

  test("cold mount via useSyncExternalStore subscribe contract loads, handles unmount, and remounts cleanly", async () => {
    const url = "https://logos.example.invalid/cold.png";
    // Simulate useSyncExternalStore mount order:
    // 1. Render calls getSnapshot (pure read -> "idle")
    expect(getLogoStatus(url)).toBe("idle");
    expect(getLogoCacheStateForTests().cacheSize).toBe(0);

    // 2. React subscribes via subscribeToLogo (no separate useEffect needed)
    let notifications = 0;
    const unsub1 = subscribeToLogo(url, () => {
      notifications += 1;
    });

    // Cold URL immediately started loading silently (0 notifications on idle -> loading).
    expect(totalStarted).toBe(1);
    expect(getLogoStatus(url)).toBe("loading");
    expect(notifications).toBe(0);

    // Unmount while in-flight, then remount before load finishes.
    unsub1();
    let notifications2 = 0;
    const unsub2 = subscribeToLogo(url, () => {
      notifications2 += 1;
    });
    expect(totalStarted).toBe(1);

    pendingLoads[0].succeed();
    await Promise.resolve();
    await Promise.resolve();

    expect(getLogoStatus(url)).toBe("ready");
    expect(notifications).toBe(0);
    expect(notifications2).toBe(1);
    unsub2();

    // Remounting an already-ready URL does not re-fetch.
    const unsub3 = subscribeToLogo(url, () => {});
    expect(getLogoStatus(url)).toBe("ready");
    expect(totalStarted).toBe(1);
    unsub3();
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
    }

    expect(totalStarted).toBe(MAX_CONCURRENT_LOGO_LOADS);
    expect(maxConcurrent).toBe(MAX_CONCURRENT_LOGO_LOADS);
    expect(getLogoCacheStateForTests().queuedCount).toBe(40 - MAX_CONCURRENT_LOGO_LOADS);

    // Unmount middle queued items before they ever start.
    for (let i = MAX_CONCURRENT_LOGO_LOADS; i < 35; i += 1) {
      unsubs[i]();
    }
    expect(getLogoCacheStateForTests().queuedCount).toBe(5);

    for (let pass = 0; pass < 20; pass += 1) {
      const batch = pendingLoads.splice(0, pendingLoads.length);
      if (batch.length === 0) break;
      for (const load of batch) load.succeed();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(maxConcurrent).toBeLessThanOrEqual(MAX_CONCURRENT_LOGO_LOADS);
    expect(totalStarted).toBe(MAX_CONCURRENT_LOGO_LOADS + 5);

    for (const unsub of unsubs) unsub();
  });

  test("stalled fetches revert to idle with retry cooldown and hung decode() after onload settles ready", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let now = 1_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const advanceClock = (ms: number) => {
      now += ms;
      while (true) {
        let nextId: number | null = null;
        let nextAt = Number.POSITIVE_INFINITY;
        for (const [id, entry] of timers) {
          if (entry.at <= now && entry.at < nextAt) {
            nextAt = entry.at;
            nextId = id;
          }
        }
        if (nextId === null) break;
        const entry = timers.get(nextId);
        timers.delete(nextId);
        entry?.fn();
      }
    };
    (globalThis as Record<string, unknown>).setTimeout = (fn: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { at: now + delay, fn });
      return id;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (id: number) => {
      timers.delete(id);
    };
    const unsubs: Array<() => void> = [];
    try {
      setLogoLoadTimeoutMsForTests(25);
      setLogoRetryCooldownMsForTests(5_000);
      holdDecode = true;

      let slot0Notifies = 0;
      const total = MAX_CONCURRENT_LOGO_LOADS + 2;
      for (let i = 0; i < total; i += 1) {
        unsubs.push(
          subscribeToLogo(`https://logos.example.invalid/stall-${i}.png`, () => {
            if (i === 0) slot0Notifies += 1;
          }),
        );
      }

      expect(totalStarted).toBe(MAX_CONCURRENT_LOGO_LOADS);
      expect(getLogoCacheStateForTests().activeLoadCount).toBe(MAX_CONCURRENT_LOGO_LOADS);
      expect(getLogoCacheStateForTests().queuedCount).toBe(2);

      // Trigger onload on slot 0 so only its decode() hangs; leave slots 1..5 stalled before onload.
      const stalledBatch = pendingLoads.splice(0, pendingLoads.length);
      stalledBatch[0].succeed();

      // Advance exactly to the 25 ms load timeout so the stalled batch fires and starts the queued 2 URLs.
      advanceClock(25);

      // Slot 0 already completed onload, so decode() timeout resolves it as "ready" and notifies once.
      expect(getLogoStatus("https://logos.example.invalid/stall-0.png")).toBe("ready");
      expect(slot0Notifies).toBe(1);

      // Slots 1..5 timed out during fetch: aborted, reverted to "idle" (not terminal "error"), slots freed.
      for (let i = 1; i < MAX_CONCURRENT_LOGO_LOADS; i += 1) {
        expect(getLogoStatus(`https://logos.example.invalid/stall-${i}.png`)).toBe("idle");
        expect(stalledBatch[i].image.src).toBe("");
      }
      expect(totalStarted).toBe(total);
      expect(pendingLoads.length).toBe(2);

      // Late decode/onload resolutions on timed-out images must be ignored.
      stalledBatch[0].resolveDecode();
      stalledBatch[1].succeed();
      await Promise.resolve();
      expect(slot0Notifies).toBe(1);
      expect(getLogoStatus("https://logos.example.invalid/stall-1.png")).toBe("idle");

      // Finish the 2 unblocked queued loads normally before their own 25 ms timeout.
      holdDecode = false;
      const unblockedBatch = pendingLoads.splice(0, pendingLoads.length);
      for (const load of unblockedBatch) load.succeed();
      await Promise.resolve();
      await Promise.resolve();

      expect(
        getLogoStatus(`https://logos.example.invalid/stall-${MAX_CONCURRENT_LOGO_LOADS}.png`),
      ).toBe("ready");
      expect(
        getLogoStatus(`https://logos.example.invalid/stall-${MAX_CONCURRENT_LOGO_LOADS + 1}.png`),
      ).toBe("ready");
      expect(getLogoCacheStateForTests().activeLoadCount).toBe(0);

      // Remounting slot 1 just before cooldown expires must not start a new fetch yet.
      advanceClock(4_999);
      unsubs[1]();
      const duringCooldownUnsub = subscribeToLogo(
        "https://logos.example.invalid/stall-1.png",
        () => {},
      );
      expect(totalStarted).toBe(total);
      duringCooldownUnsub();

      // Still-mounted URLs retry through the queue. Slot 1 has no subscriber.
      setLogoScrolling(true);
      advanceClock(1);
      expect(getLogoCacheStateForTests().queuedCount).toBe(MAX_CONCURRENT_LOGO_LOADS - 2);
      expect(totalStarted).toBe(total);
      setLogoScrolling(false);
      const retries = pendingLoads.splice(0);
      expect(retries.map((load) => load.url)).toEqual(
        stalledBatch.slice(2).map((load) => load.url),
      );
      retries[0].succeed();
      await Promise.resolve();
      expect(getLogoStatus(retries[0].url)).toBe("ready");

      // A fresh subscription after cooldown still retries cleanly.
      let retryNotifies = 0;
      const afterCooldownUnsub = subscribeToLogo(
        "https://logos.example.invalid/stall-1.png",
        () => {
          retryNotifies += 1;
        },
      );
      expect(totalStarted).toBe(total + retries.length + 1);
      expect(pendingLoads.length).toBe(1);
      pendingLoads.pop()?.succeed();
      await Promise.resolve();
      await Promise.resolve();
      expect(getLogoStatus("https://logos.example.invalid/stall-1.png")).toBe("ready");
      expect(retryNotifies).toBe(1);

      afterCooldownUnsub();

      // The other retries stall again. They must not start an endless retry loop.
      advanceClock(25);
      advanceClock(5_000);
      expect(totalStarted).toBe(total + retries.length + 1);
      expect(getLogoCacheStateForTests().activeLoadCount).toBe(0);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      for (const unsub of unsubs) unsub();
    }
  });

  test("defers new loads while scrolling and starts only still-mounted URLs on settle", async () => {
    setLogoScrolling(true);
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < 100; i += 1) {
      const url = `https://logos.example.invalid/scroll-${i}.png`;
      unsubs.push(subscribeToLogo(url, () => {}));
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
