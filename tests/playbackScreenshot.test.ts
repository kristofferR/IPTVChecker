import { describe, expect, test } from "bun:test";
import {
  captureVideoFrame,
  computeThumbnailDimensions,
  enqueueFallbackCapture,
  isLocalhostHttpUrl,
  isSampledRgbaNearlyBlank,
  type PendingFallbackCapture,
  parseCanvasDataUrl,
} from "../src/lib/playbackScreenshot";
import type { ChannelResult } from "../src/lib/types";

describe("playbackScreenshot", () => {
  test("computes thumbnail dimensions bounded to 1280px width", () => {
    expect(computeThumbnailDimensions(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(computeThumbnailDimensions(3840, 2160)).toEqual({ width: 1280, height: 720 });
    expect(computeThumbnailDimensions(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeThumbnailDimensions(640, 360)).toEqual({ width: 640, height: 360 });
    expect(computeThumbnailDimensions(0, 720)).toBeNull();
    expect(computeThumbnailDimensions(Number.NaN, 720)).toBeNull();
  });

  test("identifies localhost HTTP proxy URLs for safe anonymous CORS", () => {
    expect(isLocalhostHttpUrl("http://127.0.0.1:45123/stream?url=foo")).toBe(true);
    expect(isLocalhostHttpUrl("http://localhost:8080/live.m3u8")).toBe(true);
    expect(isLocalhostHttpUrl("https://example.com/live/1.m3u8")).toBe(false);
    expect(isLocalhostHttpUrl("file:///tmp/video.mp4")).toBe(false);
    expect(isLocalhostHttpUrl("not-a-url")).toBe(false);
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
