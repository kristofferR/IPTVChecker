import { describe, expect, test } from "bun:test";
import type { ArchiveDownload } from "../src/lib/archiveDownload";
import {
  blocksPlaybackScreenshot,
  blocksPlaybackScreenshotForPlayer,
  captureVideoFrame,
  computeThumbnailDimensions,
  enqueueFallbackCapture,
  fallbackTarget,
  isSampledRgbaNearlyBlank,
  matchesPlaybackCaptureTarget,
  needsPlaybackScreenshot,
  type PendingFallbackCapture,
  PlaybackCaptureQueue,
  parseCanvasDataUrl,
} from "../src/lib/playbackScreenshot";
import {
  cacheScreenshot,
  clearScreenshotCache,
  getCachedScreenshot,
  invalidateScreenshot,
  screenshotCacheRevision,
  subscribeScreenshotCache,
} from "../src/lib/screenshotCache";
import {
  cancelScan,
  captureSampleClip,
  openChannelInPlayer,
  quickCheckChannel,
  resetScan,
  startScan,
} from "../src/lib/tauri";
import type { ChannelResult, PlaylistPreview, ScanConfig } from "../src/lib/types";
import { useAppStore } from "../src/store";

describe("playbackScreenshot", () => {
  const live = {
    index: 1,
    name: "Sample",
    url: "https://example.com/live/1.ts",
    content_type: "live",
    stream_url: null,
    screenshot_path: null,
    audio_only: false,
    extinf_line: "",
    metadata_lines: [],
  } as ChannelResult;

  test("only live video without a thumbnail is eligible", () => {
    expect(needsPlaybackScreenshot(live)).toBe(true);
    expect(needsPlaybackScreenshot({ ...live, content_type: "movie" })).toBe(false);
    expect(needsPlaybackScreenshot({ ...live, content_type: "series" })).toBe(false);
    expect(needsPlaybackScreenshot({ ...live, audio_only: true })).toBe(false);
    expect(needsPlaybackScreenshot({ ...live, screenshot_path: "saved.png" })).toBe(false);
  });

  test("the native HLS route goes to ffmpeg while identity stays on the TS channel", () => {
    const hls = "https://example.com/live/1.m3u8";
    expect(fallbackTarget(live, hls)).toMatchObject({ url: live.url, stream_url: hls });
    expect(fallbackTarget(live, "blob:local")).toBe(live);
  });

  test("pending launches and Guide or batched catch-up checks occupy a limited account", () => {
    const idle = {
      ...useAppStore.getInitialState(),
      playlist: { single_provider: true } as PlaylistPreview,
    };
    expect(blocksPlaybackScreenshot(idle)).toBe(false);
    expect(blocksPlaybackScreenshot({ ...idle, externalLaunchPendingCount: 1 })).toBe(true);
    expect(blocksPlaybackScreenshot({ ...idle, archiveGuideTestRunning: true })).toBe(true);
    expect(blocksPlaybackScreenshot({ ...idle, runningArchiveProbeCount: 1 })).toBe(true);
    expect(
      blocksPlaybackScreenshot({
        ...idle,
        archiveDownloads: {
          recording: { status: "running" } as ArchiveDownload,
        },
      }),
    ).toBe(true);
  });

  test("terminal errors allow queue drain but active playback still blocks it", () => {
    expect(blocksPlaybackScreenshotForPlayer(true, "error")).toBe(false);
    expect(blocksPlaybackScreenshotForPlayer(true, "idle")).toBe(false);
    expect(blocksPlaybackScreenshotForPlayer(true, "loading")).toBe(true);
    expect(blocksPlaybackScreenshotForPlayer(true, "playing")).toBe(true);
    expect(blocksPlaybackScreenshotForPlayer(false, "playing")).toBe(false);
  });

  test("publishing replacement bytes invalidates the stable path and notifies sidebar readers", () => {
    clearScreenshotCache();
    cacheScreenshot("stable.png", "first frame");
    cacheScreenshot("other.png", "other frame");
    let notifications = 0;
    const unsubscribe = subscribeScreenshotCache(() => {
      notifications += 1;
    });
    const before = screenshotCacheRevision();
    invalidateScreenshot("stable.png");
    expect(getCachedScreenshot("stable.png")).toBeUndefined();
    expect(getCachedScreenshot("other.png")).toBe("other frame");
    expect(screenshotCacheRevision()).toBeGreaterThan(before);
    expect(notifications).toBe(1);
    cacheScreenshot("stable.png", "second frame");
    expect(getCachedScreenshot("stable.png")).toBe("second frame");
    unsubscribe();
    clearScreenshotCache();
  });

  test("foreground IPC waits for capture exit and overlapping starts share a reservation", async () => {
    const previous = globalThis.window;
    const calls: string[] = [];
    const exit = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const sample = Promise.withResolvers<void>();
    globalThis.window = {
      __TAURI_INTERNALS__: {
        invoke: (cmd: string, args: { blocked?: boolean }) => {
          if (cmd === "cancel_playback_screenshot") {
            calls.push(args.blocked ? "reserve" : "release");
            if (args.blocked) return exit.promise;
            released.resolve();
          } else {
            calls.push(cmd);
            if (cmd === "capture_sample_clip") return sample.promise;
          }
          return Promise.resolve();
        },
      },
    } as unknown as Window & typeof globalThis;
    try {
      const clip = captureSampleClip(live, "source");
      const others = Promise.all([
        startScan({} as ScanConfig),
        quickCheckChannel(live),
        openChannelInPlayer(live),
      ]);
      await Promise.resolve();
      expect(calls).toEqual(["reserve"]);
      exit.resolve();
      await others;
      expect(calls).toEqual([
        "reserve",
        "capture_sample_clip",
        "start_scan",
        "quick_check_channel",
        "open_channel_in_player",
      ]);
      sample.resolve();
      await clip;
      await released.promise;
      expect(calls.at(-1)).toBe("release");
    } finally {
      globalThis.window = previous;
    }
  });

  test("an interruption wakes an idle drain only after it releases the in-flight entry", async () => {
    const queue = new PlaybackCaptureQueue();
    const target = { result: live, sourceKey: "a" };
    enqueueFallbackCapture(queue.pending, target);
    const ipc = Promise.withResolvers<"interrupted">();
    const wakes: boolean[] = [];
    const drain = queue.runNext(
      () => ipc.promise,
      () => wakes.push(queue.running),
    );
    expect(queue.pending).toHaveLength(0);
    expect(queue.has("a", live)).toBe(true);
    ipc.resolve("interrupted");
    await drain;
    expect(wakes).toEqual([false]);
    expect(queue.pending).toEqual([target]);
  });

  test("Stop and playlist reset cancel scan starts waiting for thumbnail teardown", async () => {
    const previous = globalThis.window;
    try {
      for (const stop of [cancelScan, resetScan]) {
        const exit = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        const calls: string[] = [];
        globalThis.window = {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args: { blocked?: boolean }) => {
              calls.push(cmd);
              if (cmd === "cancel_playback_screenshot") {
                if (args.blocked) {
                  entered.resolve();
                  return exit.promise;
                }
                released.resolve();
              }
              return Promise.resolve("run-id");
            },
          },
        } as unknown as Window & typeof globalThis;
        const scan = startScan({} as ScanConfig);
        await entered.promise;
        await stop();
        exit.resolve();
        expect(await scan).toBeNull();
        await released.promise;
        expect(calls).not.toContain("start_scan");
      }
    } finally {
      globalThis.window = previous;
    }
  });

  test("failed writes, failed captures and queue eviction all permit replay", async () => {
    const queue = new PlaybackCaptureQueue();
    const write = queue.save("a", live, async () => {
      throw new Error("disk full");
    });
    expect(queue.has("a", live)).toBe(true);
    await expect(write).rejects.toThrow("disk full");
    expect(queue.has("a", live)).toBe(false);
    const target = { result: live, sourceKey: "a" };
    enqueueFallbackCapture(queue.pending, target);
    await queue.runNext(
      async () => {
        throw new Error("ffmpeg failed");
      },
      () => {},
    );
    expect(queue.has("a", live)).toBe(false);
    enqueueFallbackCapture(queue.pending, target);
    enqueueFallbackCapture(queue.pending, { ...target, sourceKey: "b" }, 1);
    expect(queue.has("a", live)).toBe(false);
    expect(queue.has("b", live)).toBe(true);
  });

  test("computes thumbnail dimensions bounded to 1280px width", () => {
    expect(computeThumbnailDimensions(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(computeThumbnailDimensions(3840, 2160)).toEqual({ width: 1280, height: 720 });
    expect(computeThumbnailDimensions(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeThumbnailDimensions(640, 360)).toEqual({ width: 640, height: 360 });
    expect(computeThumbnailDimensions(0, 720)).toBeNull();
    expect(computeThumbnailDimensions(Number.NaN, 720)).toBeNull();
  });

  test("matchesPlaybackCaptureTarget requires both player source and URL to match result", () => {
    expect(
      matchesPlaybackCaptureTarget(
        "playlist-a",
        "https://example.com/a.m3u8",
        "playlist-a",
        "https://example.com/a.m3u8",
      ),
    ).toBe(true);
    // Reject cross-playlist index collision before auto-stop clears the player.
    expect(
      matchesPlaybackCaptureTarget(
        "playlist-a",
        "https://example.com/a.m3u8",
        "playlist-b",
        "https://example.com/b.m3u8",
      ),
    ).toBe(false);
    expect(
      matchesPlaybackCaptureTarget(
        "playlist-a",
        "https://example.com/a.m3u8",
        "playlist-b",
        "https://example.com/a.m3u8",
      ),
    ).toBe(false);
    expect(
      matchesPlaybackCaptureTarget(
        null,
        "https://example.com/a.m3u8",
        "playlist-a",
        "https://example.com/a.m3u8",
      ),
    ).toBe(false);
  });

  test("parses WebP and PNG canvas data URLs and rejects other formats", () => {
    expect(parseCanvasDataUrl("data:image/webp;base64,UklGRg==")).toEqual({
      format: "webp",
      dataBase64: "UklGRg==",
    });
    expect(parseCanvasDataUrl("data:image/png;base64,iVBORw==")).toEqual({
      format: "png",
      dataBase64: "iVBORw==",
    });
    expect(parseCanvasDataUrl("data:image/jpeg;base64,/9j/4AAQ")).toBeNull();
    expect(parseCanvasDataUrl("data:image/png;base64,")).toBeNull();
  });

  test("detects blank black preroll frames versus visible video frames", () => {
    const black = new Uint8ClampedArray(16 * 9 * 4);
    for (let i = 3; i < black.length; i += 4) black[i] = 255;
    expect(isSampledRgbaNearlyBlank(black)).toBe(true);

    const lit = new Uint8ClampedArray(black);
    lit[20] = 120;
    lit[21] = 140;
    lit[22] = 160;
    expect(isSampledRgbaNearlyBlank(lit)).toBe(false);
  });

  test("captureVideoFrame handles not_ready, blank, tainted, and captured states", () => {
    const notReadyVideo = {
      readyState: 1,
      videoWidth: 1280,
      videoHeight: 720,
    } as HTMLVideoElement;
    expect(captureVideoFrame(notReadyVideo, "webp")).toEqual({ kind: "not_ready" });

    const origDocument = globalThis.document;
    const makeCanvasMock = (mode: "captured" | "blank" | "tainted") => {
      const pixels = new Uint8ClampedArray(16 * 9 * 4);
      for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
      if (mode === "captured") {
        pixels[0] = 90;
        pixels[1] = 120;
        pixels[2] = 150;
      }
      return {
        createElement() {
          return {
            width: 0,
            height: 0,
            getContext() {
              return {
                drawImage() {},
                getImageData() {
                  if (mode === "tainted") {
                    throw new DOMException("The operation is insecure.", "SecurityError");
                  }
                  return { data: pixels };
                },
              };
            },
            toDataURL() {
              // Simulate WebKit falling back to PNG when image/webp is requested.
              return "data:image/png;base64,iVBORw0KGgo=";
            },
          };
        },
      } as unknown as Document;
    };

    const playingVideo = {
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
    } as HTMLVideoElement;

    try {
      globalThis.document = makeCanvasMock("blank");
      expect(captureVideoFrame(playingVideo, "webp")).toEqual({ kind: "blank" });

      globalThis.document = makeCanvasMock("tainted");
      expect(captureVideoFrame(playingVideo, "webp")).toEqual({ kind: "tainted" });

      globalThis.document = makeCanvasMock("captured");
      expect(captureVideoFrame(playingVideo, "webp")).toEqual({
        kind: "captured",
        format: "png",
        dataBase64: "iVBORw0KGgo=",
      });
    } finally {
      globalThis.document = origDocument;
    }
  });

  test("enqueueFallbackCapture deduplicates, orders most-recent-first for LIFO drain, and bounds size", () => {
    const makeEntry = (index: number): PendingFallbackCapture => ({
      sourceKey: "src-a",
      result: { index, url: `https://example.com/${index}.m3u8` } as ChannelResult,
    });
    const queue: PendingFallbackCapture[] = [];
    for (let i = 1; i <= 5; i += 1) {
      enqueueFallbackCapture(queue, makeEntry(i), 4);
    }
    // Cap of 4 drops the oldest entry (1), keeping [2, 3, 4, 5].
    expect(queue.map((e) => e.result.index)).toEqual([2, 3, 4, 5]);
    // Re-viewing channel 3 promotes it to the top of the LIFO stack.
    enqueueFallbackCapture(queue, makeEntry(3), 4);
    expect(queue.map((e) => e.result.index)).toEqual([2, 4, 5, 3]);
    expect(queue.pop()?.result.index).toBe(3);
  });
});
