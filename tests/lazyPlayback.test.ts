import { describe, expect, mock, test } from "bun:test";
import type { UseChromecastResult } from "../src/hooks/useChromecast";
import type { UseStreamPlayerReturn } from "../src/hooks/useStreamPlayer";
import { hasDispatcharrSource, isDispatcharrPlaceholderFast } from "../src/lib/dispatcharrMeta";
import { LazyCastActionQueue, LazyPlaybackCommandQueue } from "../src/lib/lazyPlaybackQueue";
import {
  clearPlaybackTelemetry,
  registerPlaybackTelemetryReset,
} from "../src/lib/playbackTelemetryBridge";
import type {
  CastMediaRequest,
  ChannelResult,
  ChromecastDevice,
  PlaylistPreview,
} from "../src/lib/types";

function makeChannel(index: number, extinfLine = "#EXTINF:-1,Channel"): ChannelResult {
  return {
    index,
    playlist: "test.m3u",
    name: `Channel ${index}`,
    group: "News",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `https://example.com/${index}.m3u8`,
    content_type: "live",
    status: "alive",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
    video_bitrate: null,
    audio_bitrate: null,
    audio_codec: null,
    audio_only: false,
    screenshot_path: null,
    label_mismatches: [],
    low_framerate: false,
    error_message: null,
    channel_id: String(index),
    extinf_line: extinfLine,
    metadata_lines: [],
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
    drm_key_id: null,
    drm_license_url: null,
    audio_channel_layout: null,
    hdr_format: null,
    catchup: null,
    catchup_days: null,
    catchup_source: null,
    timeshift: null,
    sample_clip: null,
    frozen_frame: false,
    low_bitrate: false,
    video_codec_profile: null,
  };
}

function makeMockPlayer(): {
  player: UseStreamPlayerReturn;
  calls: Array<{ method: string; args: unknown[] }>;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
    };
  const player = {
    playerState: "idle",
    errorMessage: null,
    volume: 1,
    muted: false,
    isPaused: false,
    isRecovering: false,
    recoveryAttempt: null,
    recoveryMessage: null,
    activeChannelIndex: null,
    videoElement: {} as HTMLVideoElement,
    streamMetadata: null,
    archiveSession: null,
    setArchiveSession: record("setArchiveSession"),
    resumeArchive: record("resumeArchive"),
    play: record("play"),
    retry: record("retry"),
    playArchive: record("playArchive"),
    seekArchive: record("seekArchive"),
    goLive: record("goLive"),
    stop: record("stop"),
    togglePause: record("togglePause"),
    setVolume: record("setVolume"),
    toggleMute: record("toggleMute"),
  } as unknown as UseStreamPlayerReturn;
  return { player, calls };
}

describe("playbackTelemetryBridge", () => {
  test("notifies registered reset listeners and supports unsubscribe", () => {
    const onReset = mock(() => {});
    const unregister = registerPlaybackTelemetryReset(onReset);

    clearPlaybackTelemetry();
    expect(onReset).toHaveBeenCalledTimes(1);

    unregister();
    clearPlaybackTelemetry();
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  test("clears playbackTelemetry singleton when module is loaded", async () => {
    const { PlaybackRecorder, playbackTelemetry } = await import("../src/lib/playbackTelemetry");
    const recorder = new PlaybackRecorder({
      id: "bridge-test",
      channelIndex: 1,
      channelName: "Test Channel",
      mode: "live",
      streamType: "hls",
      appVersion: "test",
      platform: "linux",
    });
    playbackTelemetry.start(recorder);
    expect(playbackTelemetry.exportRecords().sessions.length).toBeGreaterThan(0);

    clearPlaybackTelemetry();
    expect(playbackTelemetry.exportRecords().sessions).toEqual([]);
  });
});

describe("LazyPlaybackCommandQueue", () => {
  test("coalesces superseding play commands before runtime mounts", () => {
    const queue = new LazyPlaybackCommandQueue();
    const ch1 = makeChannel(1);
    const ch2 = makeChannel(2);
    queue.enqueue({ kind: "play", result: ch1 });
    queue.enqueue({ kind: "play", result: ch2 });

    const { player, calls } = makeMockPlayer();
    queue.flush(player);

    expect(calls).toEqual([{ method: "play", args: [ch2] }]);
    expect(queue.length).toBe(0);
  });

  test("cancels queued play when stop arrives before runtime mounts, preserving volume", () => {
    const queue = new LazyPlaybackCommandQueue();
    queue.enqueue({ kind: "setVolume", value: 0.4 });
    queue.enqueue({ kind: "play", result: makeChannel(1) });
    queue.enqueue({ kind: "stop" });

    const { player, calls } = makeMockPlayer();
    queue.flush(player);

    expect(calls).toEqual([
      { method: "setVolume", args: [0.4] },
      { method: "stop", args: [undefined] },
    ]);
  });

  test("flushes archive playback and controls in order", () => {
    const queue = new LazyPlaybackCommandQueue();
    const ch = makeChannel(3);
    queue.enqueue({ kind: "playArchive", result: ch, options: { startEpochS: 1_700_000_000 } });
    queue.enqueue({ kind: "seekArchive", toEpochS: 1_700_000_120 });
    queue.enqueue({ kind: "toggleMute" });

    const { player, calls } = makeMockPlayer();
    queue.flush(player);

    expect(calls).toEqual([
      { method: "playArchive", args: [ch, { startEpochS: 1_700_000_000 }] },
      { method: "seekArchive", args: [1_700_000_120] },
      { method: "toggleMute", args: [] },
    ]);
  });
});

describe("LazyCastActionQueue", () => {
  test("resolves queued cast actions once live Chromecast hook mounts", async () => {
    const queue = new LazyCastActionQueue();
    const device: ChromecastDevice = {
      id: "dev-1",
      name: "Living Room",
      host: "127.0.0.1",
      port: 8009,
    };
    const request: CastMediaRequest = {
      originalUrl: "https://example.com/1.m3u8",
      channelName: "Channel 1",
      channelLogo: null,
      streamKind: "hls",
      isFinite: false,
    };

    const refreshPromise = queue.enqueueRefreshDevices();
    const castPromise = queue.enqueueCast(device, request);
    const stopPromise = queue.enqueueStop();

    const called: string[] = [];
    const target: UseChromecastResult = {
      devices: [device],
      discovering: false,
      session: null,
      error: null,
      refreshDevices: async () => {
        called.push("refresh");
      },
      cast: async (d, r) => {
        called.push(`cast:${d.id}:${r.originalUrl}`);
      },
      stop: async () => {
        called.push("stop");
      },
    };

    queue.flush(target);
    await Promise.all([refreshPromise, castPromise, stopPromise]);

    expect(called).toEqual(["refresh", "cast:dev-1:https://example.com/1.m3u8", "stop"]);
  });
});

describe("dispatcharrMeta lightweight detection", () => {
  test("detects plain vs native Dispatcharr vs reopened Dispatcharr export", () => {
    const plainPreview = {
      file_path: "/tmp/plain.m3u",
      file_name: "plain.m3u",
      channels: [makeChannel(0)],
      groups: ["News"],
      total_channels: 1,
      single_provider: false,
      dispatcharr_connection: null,
    } as unknown as PlaylistPreview;
    expect(hasDispatcharrSource(plainPreview)).toBe(false);
    // Second call hits WeakMap cache
    expect(hasDispatcharrSource(plainPreview)).toBe(false);

    const nativePreview = {
      ...plainPreview,
      dispatcharr_connection: { server: "http://127.0.0.1:9191", auth_mode: "api_key" },
    } as unknown as PlaylistPreview;
    expect(hasDispatcharrSource(nativePreview)).toBe(true);

    const reopenedExportPreview = {
      ...plainPreview,
      channels: [
        makeChannel(0, '#EXTINF:-1 x-dispatcharr-channel-id="42" x-dispatcharr-stream-id="7",Ch 1'),
      ],
    } as unknown as PlaylistPreview;
    expect(hasDispatcharrSource(reopenedExportPreview)).toBe(true);
  });

  test("identifies empty Dispatcharr placeholder rows without loading full dispatcharr engine", () => {
    expect(isDispatcharrPlaceholderFast({ extinf_line: "#EXTINF:-1,Normal" })).toBe(false);
    expect(
      isDispatcharrPlaceholderFast({
        extinf_line: '#EXTINF:-1 x-dispatcharr-channel-id="42" x-dispatcharr-empty="1",Empty',
      }),
    ).toBe(true);
  });
});
