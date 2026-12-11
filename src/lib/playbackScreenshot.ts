import type { ChannelResult, ScreenshotFormat } from "./types";

const MAX_THUMBNAIL_WIDTH = 1280;
const WEBP_QUALITY = 0.85;
const BLANK_LUMA_THRESHOLD = 8;
export const MAX_PENDING_FALLBACK_CAPTURES = 25;

export interface PendingFallbackCapture {
  result: ChannelResult;
  sourceKey: string;
}

/**
 * Adds a channel to the bounded fallback screenshot queue, moving an already-
 * queued entry for the same source/channel/URL to the top (most recently viewed)
 * so LIFO draining captures the channel currently on screen first.
 */
export function enqueueFallbackCapture(
  queue: PendingFallbackCapture[],
  entry: PendingFallbackCapture,
  maxSize = MAX_PENDING_FALLBACK_CAPTURES,
): void {
  const existingIdx = queue.findIndex(
    (item) =>
      item.sourceKey === entry.sourceKey &&
      item.result.index === entry.result.index &&
      item.result.url === entry.result.url,
  );
  if (existingIdx !== -1) {
    queue.splice(existingIdx, 1);
  }
  queue.push(entry);
  if (queue.length > maxSize) {
    queue.splice(0, queue.length - maxSize);
  }
}

export type PlaybackFrameCaptureResult =
  | { kind: "not_ready" }
  | { kind: "tainted" }
  | { kind: "blank" }
  | { kind: "unsupported" }
  | { kind: "captured"; format: "webp" | "png"; dataBase64: string };

export function matchesPlaybackCaptureTarget(
  playerSourceKey: string | null,
  playerChannelUrl: string | null,
  resultSourceKey: string | null,
  resultChannelUrl: string,
): boolean {
  return (
    playerSourceKey !== null &&
    resultSourceKey !== null &&
    playerChannelUrl !== null &&
    playerSourceKey === resultSourceKey &&
    playerChannelUrl === resultChannelUrl
  );
}

export function computeThumbnailDimensions(
  videoWidth: number,
  videoHeight: number,
  maxWidth = MAX_THUMBNAIL_WIDTH,
): { width: number; height: number } | null {
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return null;
  }
  if (videoWidth <= maxWidth) {
    return { width: Math.round(videoWidth), height: Math.round(videoHeight) };
  }
  const scale = maxWidth / videoWidth;
  return {
    width: Math.max(1, Math.round(maxWidth)),
    height: Math.max(1, Math.round(videoHeight * scale)),
  };
}

export function parseCanvasDataUrl(
  dataUrl: string,
): { format: "webp" | "png"; dataBase64: string } | null {
  if (dataUrl.startsWith("data:image/webp;base64,")) {
    const dataBase64 = dataUrl.slice("data:image/webp;base64,".length);
    return dataBase64.length > 0 ? { format: "webp", dataBase64 } : null;
  }
  if (dataUrl.startsWith("data:image/png;base64,")) {
    const dataBase64 = dataUrl.slice("data:image/png;base64,".length);
    return dataBase64.length > 0 ? { format: "png", dataBase64 } : null;
  }
  return null;
}

export function isSampledRgbaNearlyBlank(rgba: Uint8ClampedArray): boolean {
  if (rgba.length < 4) return true;
  const pixelCount = Math.floor(rgba.length / 4);
  const step = pixelCount <= 256 ? 1 : Math.floor(pixelCount / 128);
  let maxLuma = 0;
  for (let px = 0; px < pixelCount; px += step) {
    const offset = px * 4;
    const alpha = rgba[offset + 3];
    if (alpha === 0) continue;
    const luma = 0.2126 * rgba[offset] + 0.7152 * rgba[offset + 1] + 0.0722 * rgba[offset + 2];
    if (luma > maxLuma) {
      maxLuma = luma;
      if (maxLuma >= BLANK_LUMA_THRESHOLD) {
        return false;
      }
    }
  }
  return true;
}

function isSecurityError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "SecurityError") return true;
  if (
    error instanceof Error &&
    /SecurityError|tainted|insecure/i.test(`${error.name} ${error.message}`)
  ) {
    return true;
  }
  return false;
}

/**
 * Captures the currently decoded frame from `videoElement` via an offscreen
 * `<canvas>` without opening any extra network connection.
 *
 * Returns `"tainted"` when the browser blocks pixel readback for a cross-origin
 * direct media URL (e.g. native HLS on macOS without CORS headers), so the
 * caller can schedule a cancellable backend fallback when the connection is free.
 */
export function captureVideoFrame(
  videoElement: HTMLVideoElement,
  preferredFormat: ScreenshotFormat,
): PlaybackFrameCaptureResult {
  if (videoElement.readyState < 2) {
    return { kind: "not_ready" };
  }
  const dims = computeThumbnailDimensions(videoElement.videoWidth, videoElement.videoHeight);
  if (!dims) {
    return { kind: "not_ready" };
  }

  const canvas = document.createElement("canvas");
  canvas.width = dims.width;
  canvas.height = dims.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    return { kind: "unsupported" };
  }

  try {
    ctx.drawImage(videoElement, 0, 0, dims.width, dims.height);
    // Probe a small downscaled sample first to detect both CORS taint and
    // pure-black preroll frames without allocating a full-frame ImageData.
    const probeCanvas = document.createElement("canvas");
    probeCanvas.width = 16;
    probeCanvas.height = 9;
    const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });
    if (probeCtx) {
      probeCtx.drawImage(canvas, 0, 0, 16, 9);
      const sample = probeCtx.getImageData(0, 0, 16, 9).data;
      if (isSampledRgbaNearlyBlank(sample)) {
        return { kind: "blank" };
      }
    }

    const mime = preferredFormat === "png" ? "image/png" : "image/webp";
    const dataUrl =
      mime === "image/webp" ? canvas.toDataURL(mime, WEBP_QUALITY) : canvas.toDataURL(mime);
    const parsed = parseCanvasDataUrl(dataUrl);
    if (!parsed) {
      return { kind: "unsupported" };
    }
    return { kind: "captured", ...parsed };
  } catch (error) {
    if (isSecurityError(error)) {
      return { kind: "tainted" };
    }
    return { kind: "unsupported" };
  }
}
