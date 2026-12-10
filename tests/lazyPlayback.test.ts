import { describe, expect, mock, test } from "bun:test";
import React, { act, StrictMode, useEffect, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { shouldExecuteMenuExportRequest } from "../src/components/ExportMenu";
import { LazyFeature } from "../src/components/FeatureErrorBoundary";
import type { UseChromecastResult } from "../src/hooks/useChromecast";
import { useLazyPlayback } from "../src/hooks/useLazyPlayback";
import type { UseStreamPlayerReturn } from "../src/hooks/useStreamPlayer";
import { verifyAllArchives, verifyArchives } from "../src/lib/archiveVerifyRun";
import { hasDispatcharrSource, isDispatcharrPlaceholderFast } from "../src/lib/dispatcharrMeta";
import {
  ensureNativeCastStoppedIfUnknown,
  LazyCastActionQueue,
  LazyPlaybackCommandQueue,
} from "../src/lib/lazyPlaybackQueue";
import { createRetryableLazy } from "../src/lib/lazyWithRetry";
import {
  clearPlaybackTelemetry,
  registerPlaybackTelemetryReset,
} from "../src/lib/playbackTelemetryBridge";
import type {
  CastMediaRequest,
  CastSession,
  ChannelResult,
  ChromecastDevice,
  PlaylistPreview,
} from "../src/lib/types";
import { useAppStore } from "../src/store";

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

/** Minimal DOM shim for running React 19 `createRoot` + `<StrictMode>` tests in Bun. */
function withMinimalDom<T>(fn: (container: HTMLElement) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    document: g.document,
    window: g.window,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Node: g.Node,
  };

  const makeNode = (nodeType: number, nodeName: string, doc: Record<string, unknown>) => {
    const node: Record<string, unknown> = {
      nodeType,
      nodeName,
      tagName: nodeName,
      ownerDocument: doc,
      parentNode: null as Record<string, unknown> | null,
      childNodes: [] as Record<string, unknown>[],
      style: {},
      dataset: {},
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      appendChild(child: Record<string, unknown>) {
        delete node._text;
        child.parentNode = node;
        (node.childNodes as Record<string, unknown>[]).push(child);
        return child;
      },
      removeChild(child: Record<string, unknown>) {
        const list = node.childNodes as Record<string, unknown>[];
        const idx = list.indexOf(child);
        if (idx >= 0) list.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child: Record<string, unknown>, ref: Record<string, unknown> | null) {
        delete node._text;
        child.parentNode = node;
        const list = node.childNodes as Record<string, unknown>[];
        const idx = ref ? list.indexOf(ref) : -1;
        if (idx >= 0) list.splice(idx, 0, child);
        else list.push(child);
        return child;
      },
      get firstChild() {
        return (node.childNodes as Record<string, unknown>[])[0] ?? null;
      },
      get nextSibling() {
        const p = node.parentNode as { childNodes: Record<string, unknown>[] } | null;
        if (!p) return null;
        return p.childNodes[p.childNodes.indexOf(node) + 1] ?? null;
      },
      set textContent(v: string) {
        node.childNodes = [];
        node._text = v;
      },
      get textContent(): string {
        if (typeof node._text === "string") return node._text;
        return (node.childNodes as Array<{ nodeValue?: string; textContent?: string }>)
          .map((c) => c.nodeValue ?? c.textContent ?? "")
          .join("");
      },
    };
    return node;
  };

  const doc: Record<string, unknown> = {
    nodeType: 9,
    createElement: (tag: string) => makeNode(1, tag.toUpperCase(), doc),
    createTextNode: (text: string) => ({ ...makeNode(3, "#text", doc), nodeValue: text }),
    createComment: (text: string) => ({ ...makeNode(8, "#comment", doc), nodeValue: text }),
    addEventListener() {},
    removeEventListener() {},
    defaultView: globalThis,
  };
  doc.documentElement = makeNode(1, "HTML", doc);
  doc.body = makeNode(1, "BODY", doc);

  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.window = globalThis;
  g.Element = function Element() {};
  g.HTMLElement = function HTMLElement() {};
  g.HTMLIFrameElement = function HTMLIFrameElement() {};
  g.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9 };

  const container = (doc.createElement as (tag: string) => unknown)("div") as HTMLElement;
  return fn(container).finally(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
  });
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
    queue.enqueue({ kind: "play", result: ch1, sourceEpoch: 0 });
    queue.enqueue({ kind: "play", result: ch2, sourceEpoch: 0 });

    const { player, calls } = makeMockPlayer();
    queue.flush(player, 0);

    expect(calls).toEqual([{ method: "play", args: [ch2] }]);
    expect(queue.length).toBe(0);
  });

  test("cancels queued play when stop arrives before runtime mounts, preserving volume", () => {
    const queue = new LazyPlaybackCommandQueue();
    queue.enqueue({ kind: "setVolume", value: 0.4 });
    queue.enqueue({ kind: "play", result: makeChannel(1), sourceEpoch: 0 });
    queue.enqueue({ kind: "stop" });

    const { player, calls } = makeMockPlayer();
    queue.flush(player, 0);

    expect(calls).toEqual([
      { method: "setVolume", args: [0.4] },
      { method: "stop", args: [undefined] },
    ]);
  });

  test("flushes archive playback and controls in order", () => {
    const queue = new LazyPlaybackCommandQueue();
    const ch = makeChannel(3);
    queue.enqueue({
      kind: "playArchive",
      result: ch,
      options: { startEpochS: 1_700_000_000 },
      sourceEpoch: 0,
    });
    queue.enqueue({ kind: "seekArchive", toEpochS: 1_700_000_120, sourceEpoch: 0 });
    queue.enqueue({ kind: "toggleMute" });

    const { player, calls } = makeMockPlayer();
    queue.flush(player, 0);

    expect(calls).toEqual([
      { method: "playArchive", args: [ch, { startEpochS: 1_700_000_000 }] },
      { method: "seekArchive", args: [1_700_000_120] },
      { method: "toggleMute", args: [] },
    ]);
  });

  test("S3: invalidates stale source-bound commands on playlist switch while keeping volume/mute", () => {
    const queue = new LazyPlaybackCommandQueue();
    queue.enqueue({ kind: "setVolume", value: 0.65 });
    queue.enqueue({ kind: "play", result: makeChannel(1), sourceEpoch: 1 });
    queue.enqueue({
      kind: "playArchive",
      result: makeChannel(2),
      options: { startEpochS: 1_700_000_000 },
      sourceEpoch: 1,
    });
    queue.enqueue({ kind: "toggleMute" });

    // Playlist switches to epoch 2 before PlaybackRuntime finishes loading.
    queue.invalidateSource(2);

    const { player, calls } = makeMockPlayer();
    queue.flush(player, 2);

    expect(calls).toEqual([
      { method: "setVolume", args: [0.65] },
      { method: "toggleMute", args: [] },
    ]);
  });
});

describe("LazyCastActionQueue & S6 native cast probe", () => {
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
    const castPromise = queue.enqueueCast(device, request, 1);
    const stopPromise = queue.enqueueStop();

    const called: string[] = [];
    const target: UseChromecastResult = {
      devices: [device],
      discovering: false,
      session: null,
      error: null,
      statusSynced: true,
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

    queue.flush(target, 1);
    await Promise.all([refreshPromise, castPromise, stopPromise]);

    expect(called).toEqual(["refresh", "cast:dev-1:https://example.com/1.m3u8", "stop"]);
  });

  test("S3: rejects stale queued cast on playlist switch while preserving refresh/stop", async () => {
    const queue = new LazyCastActionQueue();
    const device: ChromecastDevice = { id: "d1", name: "TV", host: "127.0.0.1", port: 8009 };
    const request: CastMediaRequest = {
      originalUrl: "https://example.com/old.m3u8",
      channelName: "Old",
      channelLogo: null,
      streamKind: "hls",
      isFinite: false,
    };

    const castPromise = queue.enqueueCast(device, request, 1);
    const stopPromise = queue.enqueueStop();

    queue.invalidateSource(2);
    await expect(castPromise).rejects.toThrow("Playlist changed");

    const stopped = mock(async () => {});
    queue.flush(
      {
        devices: [],
        discovering: false,
        session: null,
        error: null,
        refreshDevices: async () => {},
        cast: async () => {
          throw new Error("stale cast should never run");
        },
        stop: stopped,
      },
      2,
    );
    await stopPromise;
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  test("S5: failAll settles queued cast promises when PlaybackRuntime chunk fails to load", async () => {
    const queue = new LazyCastActionQueue();
    const p1 = queue.enqueueRefreshDevices();
    const p2 = queue.enqueueStop();
    queue.failAll(new Error("chunk load failed"));
    await expect(p1).rejects.toThrow("chunk load failed");
    await expect(p2).rejects.toThrow("chunk load failed");
  });

  test("S6: probes native getCastStatus and stops active cast before first play when runtime is not synced", async () => {
    const activeSession: CastSession = {
      deviceId: "dev-1",
      deviceName: "TV",
      channelName: "Live 1",
      state: "playing",
      errorMessage: null,
    };
    const getCastStatus = mock(async () => activeSession);
    const stopCast = mock(async () => {});

    const stopped = await ensureNativeCastStoppedIfUnknown({
      castStatusKnown: false,
      getCastStatus,
      stopCast,
    });
    expect(stopped).toBe(true);
    expect(getCastStatus).toHaveBeenCalledTimes(1);
    expect(stopCast).toHaveBeenCalledTimes(1);

    // Once cast status is known, skip the native probe entirely.
    const skipped = await ensureNativeCastStoppedIfUnknown({
      castStatusKnown: true,
      getCastStatus,
      stopCast,
    });
    expect(skipped).toBe(false);
    expect(getCastStatus).toHaveBeenCalledTimes(1);
  });
});

describe("S1: Menu export request consumption & source scoping", () => {
  test("executes pre-existing request on initial mount, never double-fires, and ignores stale sources", () => {
    const store = useAppStore.getState();
    const playlistA = {
      file_path: "/tmp/a.m3u",
      file_name: "a.m3u",
      source_identity: "source-a",
      channels: [makeChannel(0)],
      groups: ["News"],
      total_channels: 1,
      single_provider: false,
    } as unknown as PlaylistPreview;
    const playlistB = {
      ...playlistA,
      file_path: "/tmp/b.m3u",
      file_name: "b.m3u",
      source_identity: "source-b",
    } as unknown as PlaylistPreview;

    store.setPlaylist(playlistA);
    store.queueMenuExportRequest("csv");
    const req = useAppStore.getState().menuExportRequest;
    expect(req?.action).toBe("csv");
    expect(req?.sourceIdentity).toBe("source-a");

    // Pre-existing request executes on initial mount (lastHandledId starts null).
    expect(shouldExecuteMenuExportRequest(req, null, "source-a", false, false)).toBe(true);
    // Consuming clears it from store and prevents replay.
    store.consumeMenuExportRequest(req!.id);
    expect(useAppStore.getState().menuExportRequest).toBeNull();
    expect(shouldExecuteMenuExportRequest(req, req!.id, "source-a", false, false)).toBe(false);
    // Stale request from source-a must not execute when source-b is active.
    expect(shouldExecuteMenuExportRequest(req, null, "source-b", false, false)).toBe(false);

    // Switching playlist clears any pending export request in the store.
    store.queueMenuExportRequest("m3u");
    expect(useAppStore.getState().menuExportRequest).not.toBeNull();
    store.setPlaylist(playlistB);
    expect(useAppStore.getState().menuExportRequest).toBeNull();
    store.setPlaylist(null);
  });
});

describe("S2: Delayed archive verification generation guard", () => {
  test("refuses to start or write playlist A verdicts into playlist B when generation advances", async () => {
    const store = useAppStore.getState();
    const archiveChannel = {
      ...makeChannel(0),
      catchup: "default",
      catchup_days: 3,
    };
    store.clearArchiveProbes();
    const staleGeneration = useAppStore.getState().archiveProbeGeneration;

    // Simulate playlist switch advancing archiveProbeGeneration before dynamic import resolves.
    store.clearArchiveProbes();
    expect(useAppStore.getState().archiveProbeGeneration).toBe(staleGeneration + 1);

    await verifyArchives([archiveChannel], "quick", staleGeneration);
    await verifyAllArchives("quick", staleGeneration);

    expect(useAppStore.getState().archiveVerifyRun).toBeNull();
    expect(useAppStore.getState().archiveProbes).toEqual({});
  });
});

interface StrictModeCounters {
  activeVideoSrc: string | null;
  playCalls: number;
  teardownCalls: number;
}

function SimulatedPlaybackRuntime({
  onSync,
  onDrain,
  counters,
}: {
  onSync: ReturnType<typeof useLazyPlayback>["syncRuntime"];
  onDrain: ReturnType<typeof useLazyPlayback>["drainQueuedCommands"];
  counters: StrictModeCounters;
}) {
  const videoRef = useRef<{ src: string | null }>({ src: null });
  const playerRef = useRef<UseStreamPlayerReturn | null>(null);
  if (!playerRef.current) {
    const { player } = makeMockPlayer();
    player.play = (ch: ChannelResult) => {
      counters.playCalls += 1;
      videoRef.current.src = ch.url;
      counters.activeVideoSrc = ch.url;
    };
    playerRef.current = player;
  }
  const castRef = useRef<UseChromecastResult>({
    devices: [],
    discovering: false,
    session: null,
    error: null,
    statusSynced: true,
    refreshDevices: async () => {},
    cast: async () => {},
    stop: async () => {},
  });

  // Simulates useStreamPlayer's unmount cleanup tearing down the <video> media source.
  useEffect(() => {
    return () => {
      counters.teardownCalls += 1;
      videoRef.current.src = null;
      counters.activeVideoSrc = null;
    };
  }, [counters]);

  useLayoutEffect(() => {
    onSync({ streamPlayer: playerRef.current!, chromecast: castRef.current });
  }, [onSync]);

  // Exact StrictMode-safe microtask drain pattern from PlaybackRuntime.tsx.
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        onDrain();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [onDrain]);

  return null;
}

function StrictModePlaybackHost({
  counters,
  onReadyPlay,
}: {
  counters: StrictModeCounters;
  onReadyPlay: (play: (ch: ChannelResult) => void) => void;
}) {
  const lazyPlayback = useLazyPlayback("playlist-strict");
  onReadyPlay(lazyPlayback.streamPlayer.play);
  return lazyPlayback.activated
    ? React.createElement(SimulatedPlaybackRuntime, {
        onSync: lazyPlayback.syncRuntime,
        onDrain: lazyPlayback.drainQueuedCommands,
        counters,
      })
    : null;
}

function RecoveredView({ label }: { label: string }) {
  return React.createElement("span", null, `Loaded: ${label}`);
}

describe("S4: StrictMode double-mount preserves first queued play", () => {
  test("drains queued play once onto the surviving <video> element under React.StrictMode", async () => {
    await withMinimalDom(async (container) => {
      const targetChannel = makeChannel(7);
      const counters: StrictModeCounters = {
        activeVideoSrc: null,
        playCalls: 0,
        teardownCalls: 0,
      };
      let triggerPlay: ((ch: ChannelResult) => void) | null = null;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(
            StrictMode,
            null,
            React.createElement(StrictModePlaybackHost, {
              counters,
              onReadyPlay: (fn) => {
                triggerPlay = fn;
              },
            }),
          ),
        );
      });

      // Trigger first play while PlaybackRuntime is not yet mounted (simulating cold first play).
      await act(async () => {
        triggerPlay!(targetChannel);
        await Promise.resolve();
        await Promise.resolve();
      });

      // StrictMode mounted -> tore down -> remounted, and the queued play drained ONCE onto the surviving video.
      expect(counters.teardownCalls).toBe(1);
      expect(counters.playCalls).toBe(1);
      expect(counters.activeVideoSrc).toBe(targetChannel.url);

      await act(async () => {
        root.unmount();
      });
    });
  });
});

describe("S5: Retryable lazy chunk recovery", () => {
  test("contains failed chunk import locally and recovers on retry with a fresh React.lazy instance", async () => {
    await withMinimalDom(async (container) => {
      let attempts = 0;
      const loader = createRetryableLazy(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("Simulated chunk fetch failure");
        }
        return { default: RecoveredView };
      });

      let triggerRetry: (() => void) | null = null;
      const onError = mock(() => {});
      const prevConsoleError = console.error;
      const prevConsoleWarn = console.warn;
      console.error = () => {};
      console.warn = () => {};

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            React.createElement(LazyFeature, {
              loader,
              featureName: "TestFeature",
              componentProps: { label: "OK" },
              onError,
              errorFallback: (retry: () => void, err: Error | null) => {
                triggerRetry = retry;
                return React.createElement("div", null, `Failed: ${err?.message}`);
              },
            }),
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(attempts).toBe(1);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain("Failed: Simulated chunk fetch failure");
        expect(triggerRetry).not.toBeNull();

        await act(async () => {
          triggerRetry!();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(attempts).toBe(2);
        expect(container.textContent).toBe("Loaded: OK");

        await act(async () => {
          root.unmount();
        });
      } finally {
        console.error = prevConsoleError;
        console.warn = prevConsoleWarn;
      }
    });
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
