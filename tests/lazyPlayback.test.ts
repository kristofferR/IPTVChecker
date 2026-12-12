import { describe, expect, mock, spyOn, test } from "bun:test";
import { dirname, join, normalize } from "node:path";
import * as tauriEvents from "@tauri-apps/api/event";
import React, { act, StrictMode, useEffect, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { CastSessionBanner } from "../src/components/AppBanners";
import { DispatcharrFindPanel } from "../src/components/DispatcharrFindPanel";
import { ExportMenu, shouldExecuteMenuExportRequest } from "../src/components/ExportMenu";
import { LazyFeature } from "../src/components/FeatureErrorBoundary";
import { SampleClipRow } from "../src/components/SampleClipRow";
import SelectedChannelSidebar from "../src/components/SelectedChannelSidebar";
import ToolbarFull, { preloadExportMenu, runVerifyArchives } from "../src/components/ToolbarFull";
import {
  type UseChromecastDeps,
  type UseChromecastResult,
  useChromecast,
} from "../src/hooks/useChromecast";
import { useDispatcharrModule } from "../src/hooks/useDispatcharrModule";
import { type UseLazyPlaybackOptions, useLazyPlayback } from "../src/hooks/useLazyPlayback";
import { usePlaybackAutoStop } from "../src/hooks/usePlaybackAutoStop";
import type { UseStreamPlayerReturn } from "../src/hooks/useStreamPlayer";
import { useStrictModeSafeDrain } from "../src/hooks/useStrictModeSafeDrain";
import { t } from "../src/i18n";
import { checkArchiveCast } from "../src/lib/archiveConnection";
import {
  cancelArchiveVerificationBridge,
  registerArchiveVerifyCancelHandler,
} from "../src/lib/archiveVerifyCancelBridge";
import {
  archiveVerifyBlockedReason,
  verifyAllArchives,
  verifyArchives,
} from "../src/lib/archiveVerifyRun";
import * as dispatcharrMeta from "../src/lib/dispatcharrMeta";
import {
  type DispatcharrModule,
  finalizeScanLaunch,
  hasDispatcharrExtinf,
  hasDispatcharrSource,
  isDispatcharrPlaceholderFast,
  loadDispatcharrModule,
  resolveDispatcharrLinkedForScan,
} from "../src/lib/dispatcharrMeta";
import { hasPendingExternalLaunch, openExternalWithGuards } from "../src/lib/externalPlayback";
import {
  type ConnectionCastCheckOutcome,
  LazyCastActionQueue,
  LazyPlaybackCommandQueue,
  NativeCastReadinessController,
} from "../src/lib/lazyPlaybackQueue";
import { createRetryableLazy, handleVitePreloadError } from "../src/lib/lazyWithRetry";
import type { ArchiveSession } from "../src/lib/playbackMeta";
import {
  clearPlaybackTelemetry,
  registerPlaybackTelemetryReset,
} from "../src/lib/playbackTelemetryBridge";
import { isScanActive } from "../src/lib/scanState";
import {
  cacheScreenshot,
  clearScreenshotCache,
  getCachedScreenshot,
} from "../src/lib/screenshotCache";
import type {
  CastMediaRequest,
  CastSession,
  ChannelResult,
  ChromecastDevice,
  PlaylistPreview,
} from "../src/lib/types";
import { useAppStore } from "../src/store";
import { playlistSourcePatch } from "../src/store/slices/playlistSlice";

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
    screenshot_error_reason: null,
    probe_error_reason: null,
    sample_clip_path: null,
    sample_clip_format: null,
    label_mismatches: [],
    low_framerate: false,
    frozen_video: false,
    low_bitrate: false,
    error_message: null,
    channel_id: String(index),
    extinf_line: extinfLine,
    metadata_lines: [],
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
    audio_channel_layout: null,
    hdr_format: null,
    catchup: null,
    catchup_days: null,
    catchup_source: null,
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
      options: [],
      setAttribute() {},
      setAttributeNS() {},
      removeAttribute() {},
      removeAttributeNS() {},
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      contains: () => false,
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
    createElementNS: (_ns: string, tag: string) => makeNode(1, tag.toUpperCase(), doc),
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

// Invoke a rendered button through React's props because the minimal DOM has no event dispatch.
function clickButton(container: Node, label: string): void {
  const visit = (node: Node): boolean => {
    if (node.nodeName === "BUTTON" && node.textContent === label) {
      const key = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
      const props = key
        ? (node as unknown as Record<string, { onClick?: () => void; disabled?: boolean }>)[key]
        : undefined;
      if (props?.onClick) {
        expect(props.disabled).not.toBe(true);
        props.onClick();
        return true;
      }
    }
    return Array.from(node.childNodes).some(visit);
  };
  expect(visit(container)).toBe(true);
}

function changeAccount(container: Node, value: string): void {
  const visit = (node: Node): boolean => {
    if (node.nodeName === "SELECT") {
      const key = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
      const props = key
        ? (
            node as unknown as Record<
              string,
              {
                "aria-label"?: string;
                onChange: (event: { target: { value: string } }) => void;
              }
            >
          )[key]
        : undefined;
      if (props?.["aria-label"] === t("dispatcharr.find.accountLabel")) {
        props.onChange({ target: { value } });
        return true;
      }
    }
    return Array.from(node.childNodes).some(visit);
  };
  expect(visit(container)).toBe(true);
}

test("a surviving cast can be stopped without selecting a channel", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const stop = mock(async () => {});
    try {
      useAppStore.setState({ selectedChannel: null, sidebarHidden: true });
      await act(async () => {
        root.render(
          React.createElement(CastSessionBanner, {
            chromecast: {
              devices: [],
              discovering: false,
              session: null,
              error: null,
              refreshDevices: async () => {},
              cast: async () => {},
              stop,
            },
          }),
        );
      });
      await act(async () => clickButton(container, t("cast.stopCasting")));
      expect(stop).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().selectedChannel).toBeNull();
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
    }
  });
});

test("Find streams checks native casts and rejects stale or newly busy probe requests", async () => {
  for (const scenario of [
    "active",
    "ready",
    "source",
    "target",
    "busy",
    "unknown",
    "candidate",
    "unlimited",
    "mixed-filtered",
    "mixed-running",
  ] as const) {
    await withMinimalDom(async (container) => {
      const previous = useAppStore.getState();
      const root = createRoot(container);
      const status = makeDeferred<ConnectionCastCheckOutcome>();
      const probeDone = makeDeferred<void>();
      const mixed = scenario === "mixed-filtered" || scenario === "mixed-running";
      const check = mock(() => status.promise);
      const row = makeChannel(
        1,
        '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="1",Test',
      );
      const candidate = makeChannel(
        2,
        scenario === "candidate" || mixed
          ? '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="2" x-dispatcharr-account="Limited" x-dispatcharr-account-id="20" x-dispatcharr-max-streams="1",Test'
          : "#EXTINF:-1,Test",
      );
      const calls: string[] = [];
      const win = window as unknown as Record<string, unknown>;
      const internals = win.__TAURI_INTERNALS__;
      const eventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;
      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
      win.__TAURI_INTERNALS__ = {
        invoke: async (cmd: string) => {
          calls.push(cmd);
          if (cmd === "dispatcharr_find_streams") {
            const found = [
              {
                channel: candidate,
                stream_id: 2,
                epg: false,
                similarity: 100,
                other_country: null,
              },
            ];
            if (mixed)
              found.push({
                ...found[0],
                stream_id: 3,
                channel: makeChannel(
                  3,
                  '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="3" x-dispatcharr-account="Unlimited",Test',
                ),
              });
            return found;
          }
          if (cmd === "dispatcharr_probe_streams" && scenario === "mixed-running")
            return probeDone.promise;
          return null;
        },
        transformCallback: () => 0,
      };
      try {
        useAppStore.setState({
          playlist: {
            file_path: "/tmp/test.m3u",
            source_identity: "test-source",
            channels: [row],
            dispatcharr_connection: { server: "https://example.com", username: "test" },
            dispatcharr_limited_accounts:
              !mixed && scenario !== "candidate" && scenario !== "unlimited",
          } as unknown as PlaylistPreview,
          resultChunks: [[row]],
          dispatcharrOrders: {},
          dispatcharrFind: { channelId: 10, queue: false },
          scanState: "idle",
          playIntentActive: false,
          castActive: false,
          externalPlaybackActive: false,
          externalLaunchPendingCount: 0,
          checkNativeCastActiveForConnection: check,
        });
        await act(async () => root.render(React.createElement(DispatcharrFindPanel)));
        if (scenario === "mixed-filtered")
          await act(async () => {
            useAppStore.setState({ playIntentActive: true });
            changeAccount(container, "Unlimited");
          });
        await act(async () =>
          clickButton(
            container,
            t("dispatcharr.find.scanCount", { count: scenario === "mixed-running" ? 2 : 1 }),
          ),
        );
        const unrestricted = scenario === "unlimited" || scenario === "mixed-filtered";
        expect(check).toHaveBeenCalledTimes(unrestricted ? 0 : 1);
        if (!unrestricted) expect(calls).not.toContain("dispatcharr_probe_streams");
        await act(async () => {
          if (scenario === "source")
            useAppStore.setState({
              playlistSourceGeneration: previous.playlistSourceGeneration + 1,
            });
          if (scenario === "target") useAppStore.getState().setDispatcharrFind(null);
          if (scenario === "busy") useAppStore.setState({ externalLaunchPendingCount: 1 });
          status.resolve(
            scenario === "active" || scenario === "candidate"
              ? { kind: "active" }
              : scenario === "unknown"
                ? { kind: "unknown", error: new Error("Unavailable") }
                : { kind: "ready" },
          );
        });
        expect(calls.filter((cmd) => cmd === "dispatcharr_probe_streams")).toHaveLength(
          scenario === "ready" || unrestricted || scenario === "mixed-running" ? 1 : 0,
        );
        if (scenario === "active" || scenario === "candidate")
          expect(useAppStore.getState().menuInfo).toBe(t("dispatcharr.find.stopPlaybackFirst"));
        if (scenario === "mixed-running") {
          await act(async () => changeAccount(container, "Unlimited"));
          await act(async () => useAppStore.setState({ playIntentActive: true }));
          expect(calls).toContain("cancel_quick_check");
          await act(async () => probeDone.resolve());
        } else expect(calls).not.toContain("cancel_quick_check");
      } finally {
        await act(async () => root.unmount());
        useAppStore.setState(previous);
        win.__TAURI_INTERNALS__ = internals;
        win.__TAURI_EVENT_PLUGIN_INTERNALS__ = eventInternals;
      }
    });
  }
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

    const readiness = new NativeCastReadinessController();
    const action = { getCastStatus, stopCast, isStillCurrent: () => true };
    expect(await readiness.ensureStoppedForAction(action)).toEqual({ kind: "ready" });
    expect(readiness.state).toBe("stopped");
    expect(await readiness.ensureStoppedForAction(action)).toEqual({ kind: "ready" });
    expect(stopCast).toHaveBeenCalledTimes(1);
    expect(getCastStatus).toHaveBeenCalledTimes(1);
  });
});

describe("S1: Menu export request consumption & source scoping", () => {
  test("mounted ExportMenu runs a pre-queued request once, consumes it, and does not replay on remount", async () => {
    await withMinimalDom(async (container) => {
      const store = useAppStore.getState();
      const ch0 = makeChannel(0);
      const playlistA = {
        file_path: "/tmp/a.m3u",
        file_name: "a.m3u",
        source_identity: "source-a",
        channels: [ch0],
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

      const tauriCalls: Array<{ cmd: string; args: unknown }> = [];
      const globalAny = globalThis as unknown as {
        window: Record<string, unknown>;
      };
      const prevInternals = globalAny.window.__TAURI_INTERNALS__;
      globalAny.window.__TAURI_INTERNALS__ = {
        invoke: async (cmd: string, args: unknown) => {
          tauriCalls.push({ cmd, args });
          if (cmd === "plugin:dialog|save") return "/tmp/exported.csv";
          return null;
        },
        transformCallback: () => 0,
      };

      const renderMenu = () => {
        const current = useAppStore.getState();
        return React.createElement(ExportMenu, {
          scopeCounts: { all: 1, filtered: 1, selected: 0 },
          defaultScope: "all",
          resolveScopeResults: () => [ch0],
          playlistName: "a.m3u",
          playlistPath: "/tmp/a.m3u",
          sourceIdentity: "source-a",
          disabled: false,
          menuRequest: current.menuExportRequest,
          onConsumeMenuRequest: (id: number) => current.consumeMenuExportRequest(id),
          scanState: "idle",
        });
      };

      const root = createRoot(container);
      try {
        store.setPlaylist(playlistA);
        store.queueMenuExportRequest("csv");
        const req = useAppStore.getState().menuExportRequest;
        expect(req?.action).toBe("csv");
        expect(req?.sourceIdentity).toBe("source-a");

        // Mount ExportMenu while request is already queued -> runs once and consumes.
        await act(async () => {
          root.render(renderMenu());
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(useAppStore.getState().menuExportRequest).toBeNull();
        expect(tauriCalls.filter((c) => c.cmd === "export_csv")).toHaveLength(1);

        // Unmount and remount ExportMenu -> must NOT replay the consumed request.
        await act(async () => {
          root.unmount();
        });
        const root2 = createRoot(container);
        try {
          await act(async () => {
            root2.render(renderMenu());
            await Promise.resolve();
            await Promise.resolve();
          });
          expect(tauriCalls.filter((c) => c.cmd === "export_csv")).toHaveLength(1);
        } finally {
          await act(async () => {
            root2.unmount();
          });
        }

        // Stale request from source-a must not execute when source-b is active.
        expect(shouldExecuteMenuExportRequest(req, null, "source-b", false, false)).toBe(false);

        // Switching playlist clears any pending export request in the store.
        store.queueMenuExportRequest("m3u");
        expect(useAppStore.getState().menuExportRequest).not.toBeNull();
        store.setPlaylist(playlistB);
        expect(useAppStore.getState().menuExportRequest).toBeNull();
      } finally {
        store.setPlaylist(null);
        globalAny.window.__TAURI_INTERNALS__ = prevInternals;
      }
    });
  });

  test("isDispatcharrPlaceholderFast honors first-match empty flag before module loads", () => {
    expect(
      isDispatcharrPlaceholderFast(
        makeChannel(
          0,
          '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="100" x-dispatcharr-empty="0" x-dispatcharr-empty="1",Channel',
        ),
      ),
    ).toBe(false);
    expect(
      isDispatcharrPlaceholderFast(
        makeChannel(
          0,
          '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="0" x-dispatcharr-empty="1",Channel',
        ),
      ),
    ).toBe(true);
  });

  test("fast Dispatcharr checks agree with the full parser", () => {
    // Signed IDs parse in the full parser, so the fast path must also treat the row as a placeholder.
    expect(
      isDispatcharrPlaceholderFast(
        makeChannel(
          0,
          '#EXTINF:-1 x-dispatcharr-channel-id="+5" x-dispatcharr-stream-id="0" x-dispatcharr-empty="1",Channel',
        ),
      ),
    ).toBe(true);
    // Attribute-like text in a title is not a Dispatcharr attribute.
    expect(hasDispatcharrExtinf("#EXTINF:-1,About x-dispatcharr-streams")).toBe(false);
    expect(hasDispatcharrExtinf('#EXTINF:-1 x-dispatcharr-channel-id="1",Feed')).toBe(true);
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

  // Real production StrictMode-safe microtask drain hook used by PlaybackRuntime.tsx.
  useStrictModeSafeDrain(onDrain);

  return null;
}

function DeferredPlaybackHarness({
  sourceIdentity,
  options,
  onHandle,
  livePlayer,
}: {
  sourceIdentity: string | null;
  options: UseLazyPlaybackOptions;
  onHandle: (handle: ReturnType<typeof useLazyPlayback>) => void;
  livePlayer?: UseStreamPlayerReturn;
}) {
  const handle = useLazyPlayback(sourceIdentity, options);
  const { activated, syncRuntime } = handle;
  onHandle(handle);
  useLayoutEffect(() => {
    if (livePlayer && activated) {
      syncRuntime({
        streamPlayer: livePlayer,
        chromecast: {
          devices: [],
          discovering: false,
          session: null,
          error: null,
          statusSynced: false,
          refreshDevices: async () => {},
          cast: async () => {},
          stop: async () => {},
        },
      });
    }
  }, [activated, syncRuntime, livePlayer]);
  return null;
}

function DispatcharrLoaderProbe({
  active,
  loader,
  onMod,
}: {
  active: boolean;
  loader: () => Promise<DispatcharrModule>;
  onMod: (mod: DispatcharrModule | null) => void;
}) {
  const mod = useDispatcharrModule(active, loader);
  onMod(mod);
  return null;
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("cast-ended archive cleanup", () => {
  for (const scenario of ["cast archive", "replacement archive", "recovered live cast"] as const) {
    test(`only clears the cast-owned session: ${scenario}`, async () => {
      await withMinimalDom(async (container) => {
        const castArchive: ArchiveSession = {
          baseResult: makeChannel(1),
          url: "https://example.com/archive.m3u8",
          startEpochS: 100,
          windowStartEpochS: 100,
          windowEndEpochS: 200,
          title: null,
        };
        // Identical values still represent a new local playback session.
        const localArchive = { ...castArchive };
        const { player, calls } = makeMockPlayer();
        const chromecast: UseChromecastResult = {
          devices: [],
          discovering: false,
          session: {
            deviceId: "dev-1",
            deviceName: "TV",
            state: "playing",
            streamUrl: "https://example.com/live.m3u8",
            channelName: null,
            channelLogo: null,
            errorMessage: null,
          },
          error: null,
          statusSynced: true,
          statusListenerActive: true,
          refreshDevices: async () => {},
          cast: async () => {},
          stop: async () => {},
        };
        let handle!: ReturnType<typeof useLazyPlayback>;
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              React.createElement(DeferredPlaybackHarness, {
                sourceIdentity: "playlist-cast-archive",
                options: {},
                onHandle: (next) => {
                  handle = next;
                },
              }),
            );
          });
          await act(async () => {
            handle.syncRuntime({
              streamPlayer: {
                ...player,
                archiveSession: scenario === "recovered live cast" ? null : castArchive,
              },
              chromecast,
            });
          });
          await act(async () => {
            // The cast ending and local archive starting arrive in one snapshot,
            // like PlaybackRuntime's layout-effect sync during Guide fallback.
            handle.syncRuntime({
              streamPlayer: {
                ...player,
                archiveSession: scenario === "cast archive" ? castArchive : localArchive,
              },
              chromecast: { ...chromecast, session: null },
            });
          });
          expect(calls).toEqual(
            scenario === "cast archive" ? [{ method: "setArchiveSession", args: [null] }] : [],
          );
        } finally {
          await act(async () => root.unmount());
        }
      });
    });
  }
});

function StrictModePlaybackHost({
  counters,
  runtimeReady,
  onHandle,
}: {
  counters: StrictModeCounters;
  runtimeReady: boolean;
  onHandle: (handle: ReturnType<typeof useLazyPlayback>) => void;
}) {
  const lazyPlayback = useLazyPlayback("playlist-strict", {
    getCastStatus: async () => null,
    stopCast: async () => {},
  });
  onHandle(lazyPlayback);
  return lazyPlayback.activated && runtimeReady
    ? React.createElement(SimulatedPlaybackRuntime, {
        onSync: lazyPlayback.syncRuntime,
        onDrain: lazyPlayback.drainQueuedCommands,
        counters,
      })
    : null;
}

function ChromecastProbe({
  deps,
  onResult,
}: {
  deps: UseChromecastDeps;
  onResult: (result: UseChromecastResult) => void;
}) {
  const result = useChromecast(deps);
  onResult(result);
  return null;
}

function RecoveredView({ label }: { label: string }) {
  return React.createElement("span", null, `Loaded: ${label}`);
}

describe("S4: StrictMode double-mount preserves first queued play", () => {
  test("drains queued play once onto the surviving <video> element under React.StrictMode (non-vacuous)", async () => {
    await withMinimalDom(async (container) => {
      const targetChannel = makeChannel(7);
      const counters: StrictModeCounters = {
        activeVideoSrc: null,
        playCalls: 0,
        teardownCalls: 0,
      };
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      // Step 1: Mount host while lazy PlaybackRuntime chunk is still loading (runtimeReady = false).
      await act(async () => {
        root.render(
          React.createElement(
            StrictMode,
            null,
            React.createElement(StrictModePlaybackHost, {
              counters,
              runtimeReady: false,
              onHandle: (h) => {
                handle = h;
              },
            }),
          ),
        );
      });

      // Step 2: Trigger cold first play and let getCastStatus() settle BEFORE PlaybackRuntime mounts.
      // Because runtime is unmounted, the play command is genuinely enqueued in LazyPlaybackCommandQueue.
      await act(async () => {
        handle.streamPlayer.play(targetChannel);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(handle.activated).toBe(true);
      expect(counters.playCalls).toBe(0);
      expect(counters.teardownCalls).toBe(0);
      expect(counters.activeVideoSrc).toBeNull();

      // Step 3: Lazy PlaybackRuntime finishes loading and mounts inside StrictMode
      // (mount #1 -> teardown -> mount #2). Only useStrictModeSafeDrain(onDrain) can drain the queue.
      await act(async () => {
        root.render(
          React.createElement(
            StrictMode,
            null,
            React.createElement(StrictModePlaybackHost, {
              counters,
              runtimeReady: true,
              onHandle: (h) => {
                handle = h;
              },
            }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(counters.teardownCalls).toBe(1);
      expect(counters.playCalls).toBe(1);
      expect(counters.activeVideoSrc).toBe(targetChannel.url);

      await act(async () => {
        root.unmount();
      });
    });
  });
});

const suspenseFallbackRenders = { count: 0 };
function CountingSuspenseFallback() {
  suspenseFallbackRenders.count += 1;
  return null;
}

describe("S5: Retryable lazy chunk recovery & reload fallback", () => {
  test("a preloaded lazy component renders without suspending", async () => {
    await withMinimalDom(async (container) => {
      let factoryCalls = 0;
      const loader = createRetryableLazy(async () => {
        factoryCalls += 1;
        return { default: RecoveredView };
      });
      await loader.preload();
      suspenseFallbackRenders.count = 0;
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            React.createElement(
              React.Suspense,
              { fallback: React.createElement(CountingSuspenseFallback) },
              React.createElement(loader.getComponent(), { label: "OK" }),
            ),
          );
        });
        expect(container.textContent).toBe("Loaded: OK");
        expect(suspenseFallbackRenders.count).toBe(0);
        expect(factoryCalls).toBe(1);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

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

  test("escalates to reload recovery after a failed retry for older webviews caching failed ESM URLs", async () => {
    await withMinimalDom(async (container) => {
      let attempts = 0;
      const loader = createRetryableLazy(async () => {
        attempts += 1;
        throw new Error(`Persistent chunk failure #${attempts}`);
      });

      let lastRetry: (() => void) | null = null;
      let lastReload: (() => void) | null = null;
      let lastAttempt = -1;
      const onReload = mock(() => {});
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
              featureName: "PersistentFailFeature",
              componentProps: { label: "Never" },
              onReload,
              errorFallback: (
                retry: () => void,
                _err: Error | null,
                recovery: { attempt: number; reload: () => void },
              ) => {
                lastRetry = retry;
                lastReload = recovery.reload;
                lastAttempt = recovery.attempt;
                return React.createElement("div", null, `Attempt ${recovery.attempt}`);
              },
            }),
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(attempts).toBe(1);
        expect(lastAttempt).toBe(0);
        expect(onReload).not.toHaveBeenCalled();

        // First retry swaps in a fresh React.lazy wrapper and fails again.
        await act(async () => {
          lastRetry!();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(attempts).toBe(2);
        expect(lastAttempt).toBe(1);
        expect(onReload).not.toHaveBeenCalled();

        // Second recovery exposes explicit reload AND escalates retry() to reload.
        lastRetry!();
        expect(onReload).toHaveBeenCalledTimes(1);
        lastReload!();
        expect(onReload).toHaveBeenCalledTimes(2);

        await act(async () => {
          root.unmount();
        });
      } finally {
        console.error = prevConsoleError;
        console.warn = prevConsoleWarn;
      }
    });
  });

  test("handleVitePreloadError enforces global cooldown across alternating chunks and fails closed without storage", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    const reload = mock(() => {});
    let now = 1_000;

    // Missing storage fails closed without reloading.
    const noStoragePrevent = mock(() => {});
    expect(
      handleVitePreloadError(
        { preventDefault: noStoragePrevent, payload: new Error("Failed to load chunk A") },
        { storage: null, reload, now: () => now },
      ),
    ).toBe(false);
    expect(noStoragePrevent).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    const firstPrevent = mock(() => {});
    expect(
      handleVitePreloadError(
        { preventDefault: firstPrevent, payload: new Error("Failed to load chunk A") },
        { storage, reload, now: () => now },
      ),
    ).toBe(true);
    expect(firstPrevent).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);

    // Alternating chunk signatures (B -> A -> B) within the same cooldown are all suppressed.
    for (const chunkName of ["chunk B", "chunk A", "chunk B"]) {
      const repeatPrevent = mock(() => {});
      now += 2_000;
      expect(
        handleVitePreloadError(
          { preventDefault: repeatPrevent, payload: new Error(`Failed to load ${chunkName}`) },
          { storage, reload, now: () => now },
        ),
      ).toBe(false);
      expect(repeatPrevent).not.toHaveBeenCalled();
    }
    expect(reload).toHaveBeenCalledTimes(1);

    // After the cooldown expires, recovery can trigger again.
    const laterPrevent = mock(() => {});
    now += 31_000;
    expect(
      handleVitePreloadError(
        { preventDefault: laterPrevent, payload: new Error("Failed to load chunk A") },
        { storage, reload, now: () => now },
      ),
    ).toBe(true);
    expect(laterPrevent).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(2);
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
    // Missing stream-id or channel-id must NOT be classified as a placeholder (matches full parser).
    expect(
      isDispatcharrPlaceholderFast({
        extinf_line: '#EXTINF:-1 x-dispatcharr-channel-id="42" x-dispatcharr-empty="1",Partial',
      }),
    ).toBe(false);
    expect(
      isDispatcharrPlaceholderFast({
        extinf_line: '#EXTINF:-1 x-dispatcharr-empty="1",NoIds',
      }),
    ).toBe(false);
    expect(
      isDispatcharrPlaceholderFast({
        extinf_line:
          '#EXTINF:-1 x-dispatcharr-channel-id="42" x-dispatcharr-stream-id="0" x-dispatcharr-empty="1",Empty',
      }),
    ).toBe(true);
  });
});

describe("S3 + S6 + S10 + S13: Deferred-IPC play-action token & native cast readiness", () => {
  const activeCast: CastSession = {
    deviceId: "dev-1",
    deviceName: "TV",
    channelName: "Live",
    state: "playing",
    errorMessage: null,
  };

  test("(a) Play on A -> switch to B before getCastStatus resolves: stopCast NOT called, playback NOT started", async () => {
    await withMinimalDom(async (container) => {
      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      const onActionSuperseded = mock(() => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast, onActionSuperseded },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });

      await act(async () => {
        handle.streamPlayer.play(makeChannel(1));
      });
      expect(getCastStatus).toHaveBeenCalledTimes(1);

      // Switch to playlist B before getCastStatus resolves.
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-B",
            options: { getCastStatus, stopCast, onActionSuperseded },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });
      expect(onActionSuperseded).toHaveBeenCalledTimes(1);

      // Resolve the deferred cast probe as active — stale A must NOT call stopCast or play!
      await act(async () => {
        probe.resolve(activeCast);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(stopCast).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("(b) Play -> Stop during pending cast probe: stopCast NOT called, playback NOT started", async () => {
    await withMinimalDom(async (container) => {
      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });

      await act(async () => {
        handle.streamPlayer.play(makeChannel(1));
        handle.streamPlayer.stop();
        probe.resolve(activeCast);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(stopCast).not.toHaveBeenCalled();
      expect(calls.filter((c) => c.method === "play")).toEqual([]);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("(c) Play ch1 -> Play ch2 during pending probe coalesces getCastStatus and starts only ch2", async () => {
    await withMinimalDom(async (container) => {
      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });

      const ch1 = makeChannel(1);
      const ch2 = makeChannel(2);
      await act(async () => {
        handle.streamPlayer.play(ch1);
        handle.streamPlayer.play(ch2);
        probe.resolve(activeCast);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getCastStatus).toHaveBeenCalledTimes(1);
      expect(stopCast).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([{ method: "play", args: [ch2] }]);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("(d) Play -> runtime load failure during pending probe invalidates token and never plays", async () => {
    await withMinimalDom(async (container) => {
      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });

      await act(async () => {
        handle.streamPlayer.play(makeChannel(1));
        handle.failPendingCommands(new Error("chunk failed"));
        probe.resolve(activeCast);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(stopCast).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("(a2) Synchronous store commit setPlaylist(B) before React effect flush aborts A's play & external cast stop", async () => {
    await withMinimalDom(async (container) => {
      const playlistA = {
        file_path: "/tmp/sync-a.m3u",
        file_name: "sync-a.m3u",
        source_identity: "sync-source-A",
        channels: [makeChannel(1)],
        groups: ["News"],
        total_channels: 1,
        single_provider: true,
      } as unknown as PlaylistPreview;
      const playlistB = {
        ...playlistA,
        file_path: "/tmp/sync-b.m3u",
        file_name: "sync-b.m3u",
        source_identity: "sync-source-B",
      } as unknown as PlaylistPreview;

      useAppStore.getState().setPlaylist(playlistA);

      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "sync-source-A",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });

      // Start local play AND external playback prep on A while getCastStatus() is pending.
      let externalPrepPromise!: ReturnType<typeof handle.prepareExternalPlayback>;
      await act(async () => {
        handle.streamPlayer.play(makeChannel(1));
        externalPrepPromise = handle.prepareExternalPlayback();
      });
      expect(getCastStatus).toHaveBeenCalledTimes(1);

      // Commit playlist B directly into Zustand WITHOUT re-rendering React or flushing effects!
      useAppStore.getState().setPlaylist(playlistB);

      // Resolve deferred cast status as active; synchronous generation check must abort BOTH.
      probe.resolve(activeCast);
      const externalPrep = await externalPrepPromise;
      await Promise.resolve();
      await Promise.resolve();

      expect(stopCast).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(externalPrep.outcome.kind).toBe("aborted_stale");
      expect(externalPrep.isStillCurrent()).toBe(false);

      useAppStore.getState().setPlaylist(null);
      await act(async () => {
        root.unmount();
      });
    });
  });

  test("(e) getCastStatus rejection fails closed and keeps readiness 'unknown' so a later probe retries", async () => {
    const controller = new NativeCastReadinessController();
    let attempt = 0;
    const probeErr = new Error("IPC temporarily unavailable");
    const getCastStatus = mock(async () => {
      attempt += 1;
      if (attempt === 1) throw probeErr;
      return activeCast;
    });
    const stopCast = mock(async () => {});

    // Rejected cold probe MUST fail closed in ensureStoppedForAction (NOT "ready")!
    const failedAction = await controller.ensureStoppedForAction({
      getCastStatus,
      stopCast,
      isStillCurrent: () => true,
    });
    expect(failedAction.kind).toBe("failed");
    if (failedAction.kind === "failed") {
      expect(failedAction.error).toBe(probeErr);
    }
    expect(controller.state).toBe("unknown");
    expect(stopCast).not.toHaveBeenCalled();

    // Rejected cold probe MUST NOT return "ready" in checkActiveForConnection!
    const failController = new NativeCastReadinessController();
    const unknownConn = await failController.checkActiveForConnection({
      getCastStatus: async () => {
        throw probeErr;
      },
      isStillCurrent: () => true,
    });
    expect(unknownConn.kind).toBe("unknown");
    if (unknownConn.kind === "unknown") {
      expect(unknownConn.error).toBe(probeErr);
    }
    expect(failController.state).toBe("unknown");

    // Subsequent probe retries and observes active session.
    const second = await controller.probe(getCastStatus);
    expect(second).toEqual({ status: "active" });
    expect(controller.state).toBe("active");
    expect(getCastStatus).toHaveBeenCalledTimes(2);
  });

  test("S6a: useChromecast keeps statusSynced false when initial getCastStatus rejects", async () => {
    await withMinimalDom(async (container) => {
      let observedFail!: UseChromecastResult;
      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(ChromecastProbe, {
            deps: {
              getCastStatus: async () => {
                throw new Error("cast backend unreachable");
              },
              listen: (async () => () => {}) as unknown as UseChromecastDeps["listen"],
            },
            onResult: (r) => {
              observedFail = r;
            },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(observedFail.statusSynced).toBe(false);
      await act(async () => {
        root.unmount();
      });

      // Contrast: successful getCastStatus marks statusSynced true.
      let observedOk!: UseChromecastResult;
      const root2 = createRoot(container);
      await act(async () => {
        root2.render(
          React.createElement(ChromecastProbe, {
            deps: {
              getCastStatus: async () => null,
              listen: (async () => () => {}) as unknown as UseChromecastDeps["listen"],
            },
            onResult: (r) => {
              observedOk = r;
            },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(observedOk.statusSynced).toBe(true);
      await act(async () => {
        root2.unmount();
      });
    });
  });

  test("S10: stop after live handle sync cancels still-queued play before microtask drain", async () => {
    await withMinimalDom(async (container) => {
      const getCastStatus = mock(async () => null);
      const stopCast = mock(async () => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
          }),
        );
      });

      // Queue a play while runtime is not yet synced.
      await act(async () => {
        handle.streamPlayer.play(makeChannel(1));
        await Promise.resolve();
        await Promise.resolve();
      });

      // Runtime publishes live handle (as in useLayoutEffect), then user clicks Stop BEFORE drain runs.
      handle.syncRuntime({
        streamPlayer: player,
        chromecast: {
          devices: [],
          discovering: false,
          session: null,
          error: null,
          statusSynced: true,
          statusListenerActive: true,
          refreshDevices: async () => {},
          cast: async () => {},
          stop: async () => {},
        },
      });
      handle.streamPlayer.stop();
      // Now microtask drain fires: the cancelled queued play must NOT execute after stop!
      handle.drainQueuedCommands();

      expect(calls).toEqual([{ method: "stop", args: [undefined] }]);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("single-connection scan starting during pending cast probe or lazy drain cancels delayed playback", async () => {
    await withMinimalDom(async (container) => {
      const playlist = {
        file_path: "/tmp/xtream.m3u",
        file_name: "xtream.m3u",
        source_identity: "xtream-single",
        channels: [makeChannel(1)],
        groups: ["News"],
        total_channels: 1,
        single_provider: true,
        xtream_connection: { server: "http://example.invalid", username: "u" },
      } as unknown as PlaylistPreview;
      const store = useAppStore.getState();
      store.setPlaylist(playlist);
      store.applyScanRuntime({ scanState: "idle" });
      store.setPlayIntentActive(true);

      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            React.createElement(DeferredPlaybackHarness, {
              sourceIdentity: "xtream-single",
              options: { getCastStatus, stopCast },
              onHandle: (h) => {
                handle = h;
              },
            }),
          );
        });

        // Case 1: Scan starts while getCastStatus() is still in flight -> aborts cast stop & play.
        await act(async () => {
          handle.streamPlayer.play(makeChannel(1));
          useAppStore.getState().applyScanRuntime({ scanState: "scanning" });
          probe.resolve(activeCast);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(stopCast).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(useAppStore.getState().playIntentActive).toBe(false);

        // Case 2: Play queues before runtime mounts, then scan starts before microtask drain fires.
        useAppStore.getState().applyScanRuntime({ scanState: "idle" });
        useAppStore.getState().setPlayIntentActive(true);
        handle.syncRuntime({
          streamPlayer: player,
          chromecast: {
            devices: [],
            discovering: false,
            session: null,
            error: null,
            statusSynced: true,
            statusListenerActive: true,
            refreshDevices: async () => {},
            cast: async () => {},
            stop: async () => {},
          },
        });
        handle.syncRuntime(null);
        await act(async () => {
          handle.streamPlayer.play(makeChannel(1));
          await Promise.resolve();
        });
        useAppStore.getState().applyScanRuntime({ scanState: "scanning" });
        handle.syncRuntime({
          streamPlayer: player,
          chromecast: {
            devices: [],
            discovering: false,
            session: null,
            error: null,
            statusSynced: true,
            statusListenerActive: true,
            refreshDevices: async () => {},
            cast: async () => {},
            stop: async () => {},
          },
        });
        handle.drainQueuedCommands();
        expect(calls).toEqual([]);
        expect(useAppStore.getState().playIntentActive).toBe(false);

        // Case 3: Play queues, then a scan starts and fails back to idle before the drain.
        useAppStore.getState().applyScanRuntime({ scanState: "idle" });
        useAppStore.getState().setPlayIntentActive(true);
        handle.syncRuntime(null);
        await act(async () => {
          handle.streamPlayer.play(makeChannel(1));
          await Promise.resolve();
        });
        useAppStore.getState().applyScanRuntime({ scanState: "scanning" });
        useAppStore.getState().applyScanRuntime({ scanState: "idle" });
        handle.syncRuntime({
          streamPlayer: player,
          chromecast: {
            devices: [],
            discovering: false,
            session: null,
            error: null,
            statusSynced: true,
            statusListenerActive: true,
            refreshDevices: async () => {},
            cast: async () => {},
            stop: async () => {},
          },
        });
        handle.drainQueuedCommands();
        expect(calls).toEqual([]);
      } finally {
        useAppStore.getState().applyScanRuntime({ scanState: "idle" });
        useAppStore.getState().setPlayIntentActive(false);
        useAppStore.getState().setPlaylist(null);
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  test("S14: delayed null probe reply cannot overwrite markActive() and consumers inspect live readiness", async () => {
    const controller = new NativeCastReadinessController();
    const delayedProbe = makeDeferred<CastSession | null>();
    const pending = controller.probe(() => delayedProbe.promise);

    // While the initial probe is still in flight, a cast starts and marks active.
    controller.markActive();
    expect(controller.state).toBe("active");

    // Older delayed probe resolves with null (stopped) — version mismatch must preserve "active"!
    delayedProbe.resolve(null);
    const result = await pending;
    expect(result).toEqual({ status: "active" });
    expect(controller.state).toBe("active");

    // Consumer case: probe resolves null ("stopped"), then markActive() fires before consumer resumes.
    const controller2 = new NativeCastReadinessController();
    const raceProbe = makeDeferred<CastSession | null>();
    const stopCast = mock(async () => {});
    const checkPromise = controller2.checkActiveForConnection({
      getCastStatus: () => raceProbe.promise,
      isStillCurrent: () => true,
    });
    const ensurePromise = controller2.ensureStoppedForAction({
      getCastStatus: () => raceProbe.promise,
      stopCast,
      isStillCurrent: () => true,
    });
    raceProbe.resolve(null);
    // Queue markActive() right after probe's .then() runs and before consumers resume.
    await raceProbe.promise;
    controller2.markActive();

    expect(await checkPromise).toEqual({ kind: "active" });
    expect(await ensurePromise).toEqual({ kind: "ready" });
    expect(stopCast).toHaveBeenCalledTimes(1);
  });

  test("S14: useChromecast ignores delayed initial null getCastStatus after a newer cast() succeeds", async () => {
    await withMinimalDom(async (container) => {
      const initialProbe = makeDeferred<CastSession | null>();
      const device: ChromecastDevice = { id: "d1", name: "TV", host: "127.0.0.1", port: 8009 };
      const req: CastMediaRequest = {
        originalUrl: "https://example.com/live.m3u8",
        channelName: "Live 1",
        channelLogo: null,
        streamKind: "hls",
        isFinite: false,
      };
      let observed!: UseChromecastResult;
      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(ChromecastProbe, {
            deps: {
              getCastStatus: () => initialProbe.promise,
              castToDevice: async () => activeCast,
              listen: (async () => () => {}) as unknown as UseChromecastDeps["listen"],
            },
            onResult: (r) => {
              observed = r;
            },
          }),
        );
      });

      // Succeed a new cast while initial getCastStatus() is still in flight.
      await act(async () => {
        await observed.cast(device, req);
      });
      expect(observed.session).toEqual(activeCast);
      expect(observed.statusSynced).toBe(true);

      // Delayed initial null arrives later: must NOT overwrite the active cast session.
      await act(async () => {
        initialProbe.resolve(null);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(observed.session).toEqual(activeCast);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("S14: useChromecast registers cast://status listener before initial getCastStatus() so mid-probe events are kept", async () => {
    await withMinimalDom(async (container) => {
      const initialProbe = makeDeferred<CastSession | null>();
      let emitStatus: ((event: { payload: CastSession }) => void) | null = null;
      let observed!: UseChromecastResult;
      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(ChromecastProbe, {
            deps: {
              getCastStatus: () => initialProbe.promise,
              listen: (async (
                _eventName: string,
                cb: (event: { payload: CastSession }) => void,
              ) => {
                emitStatus = cb;
                return () => {};
              }) as unknown as UseChromecastDeps["listen"],
            },
            onResult: (r) => {
              observed = r;
            },
          }),
        );
        await Promise.resolve();
      });

      // Listener must already be registered while getCastStatus() is still pending.
      expect(emitStatus).not.toBeNull();
      await act(async () => {
        emitStatus!({ payload: activeCast });
      });
      expect(observed.session).toEqual(activeCast);
      expect(observed.statusSynced).toBe(true);

      // Delayed initial null resolves afterwards and must NOT overwrite the live event.
      await act(async () => {
        initialProbe.resolve(null);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(observed.session).toEqual(activeCast);

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("(f) active cast where stopCast rejects aborts playback, keeps readiness active, and reports error", async () => {
    await withMinimalDom(async (container) => {
      const getCastStatus = mock(async () => activeCast);
      const stopCast = mock(async () => {
        throw new Error("Receiver refused stop");
      });
      const onCastStopFailed = mock(() => {});
      const { player, calls } = makeMockPlayer();
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast, onCastStopFailed },
            onHandle: (h) => {
              handle = h;
            },
            livePlayer: player,
          }),
        );
      });

      await act(async () => {
        handle.streamPlayer.play(makeChannel(1));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(stopCast).toHaveBeenCalledTimes(1);
      expect(onCastStopFailed).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([]);

      // Subsequent connection check still sees active cast (readiness stayed "active").
      const scanCheck = await handle.checkNativeCastActiveForConnection();
      expect(scanCheck).toEqual({ kind: "active" });

      await act(async () => {
        root.unmount();
      });
    });
  });

  test("S13: openExternalWithGuards tracks pending launches separately and clears cleanly when overlapping opens fail", async () => {
    const playlist = {
      file_path: "/tmp/ext.m3u",
      file_name: "ext.m3u",
      source_identity: "ext-source",
      channels: [makeChannel(0)],
      groups: ["News"],
      total_channels: 1,
      single_provider: true,
      dispatcharr_limited_accounts: true,
    } as unknown as PlaylistPreview;
    const store = useAppStore.getState();
    store.setPlaylist(playlist);
    store.setExternalPlaybackActive(false);
    store.setPlaybackError(null);
    store.applyScanRuntime({ scanState: "idle" });

    // Case 1: Pending launch is tracked separately while IPC is in flight, and
    // confirmed externalPlaybackActive only becomes true after IPC resolves.
    const launchOk = makeDeferred<void>();
    const launchPromise = openExternalWithGuards({
      result: makeChannel(0),
      handleStopPlayer: () => {},
      prepareExternalPlayback: async () => ({
        outcome: { kind: "ready" },
        isStillCurrent: () => true,
      }),
      openPlayer: () => launchOk.promise,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(hasPendingExternalLaunch()).toBe(true);
    expect(useAppStore.getState().externalPlaybackActive).toBe(false);
    launchOk.resolve();
    expect(await launchPromise).toBe(true);
    expect(hasPendingExternalLaunch()).toBe(false);
    expect(useAppStore.getState().externalPlaybackActive).toBe(true);

    // Case 2: Two overlapping launches that both fail leave neither pending nor active.
    useAppStore.getState().setExternalPlaybackActive(false);
    const launchFail1 = makeDeferred<void>();
    const launchFail2 = makeDeferred<void>();
    const prevError = console.error;
    console.error = () => {};
    try {
      const failPromise1 = openExternalWithGuards({
        result: makeChannel(0),
        handleStopPlayer: () => {},
        prepareExternalPlayback: async () => ({
          outcome: { kind: "ready" },
          isStillCurrent: () => true,
        }),
        openPlayer: () => launchFail1.promise,
      });
      const failPromise2 = openExternalWithGuards({
        result: makeChannel(0),
        handleStopPlayer: () => {},
        prepareExternalPlayback: async () => ({
          outcome: { kind: "ready" },
          isStillCurrent: () => true,
        }),
        openPlayer: () => launchFail2.promise,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(hasPendingExternalLaunch()).toBe(true);
      expect(useAppStore.getState().externalPlaybackActive).toBe(false);
      launchFail1.reject(new Error("External player failed 1"));
      expect(await failPromise1).toBe(false);
      // Second launch is still in flight, so occupancy must stay pending until it settles.
      expect(hasPendingExternalLaunch()).toBe(true);
      expect(useAppStore.getState().externalPlaybackActive).toBe(false);

      launchFail2.reject(new Error("External player failed 2"));
      expect(await failPromise2).toBe(false);
      expect(hasPendingExternalLaunch()).toBe(false);
      expect(useAppStore.getState().externalPlaybackActive).toBe(false);
      expect(useAppStore.getState().playbackError).toContain("External player failed");
    } finally {
      console.error = prevError;
      useAppStore.getState().setPlaylist(null);
      useAppStore.getState().setExternalPlaybackActive(false);
      useAppStore.getState().setPlaybackError(null);
    }
  });

  test("S13: prepareExternalPlayback aborts stale external launch when source switches during cast check", async () => {
    await withMinimalDom(async (container) => {
      const probe = makeDeferred<CastSession | null>();
      const getCastStatus = mock(() => probe.promise);
      const stopCast = mock(async () => {});
      let handle!: ReturnType<typeof useLazyPlayback>;

      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-A",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
          }),
        );
      });

      let preparedPromise!: ReturnType<typeof handle.prepareExternalPlayback>;
      await act(async () => {
        preparedPromise = handle.prepareExternalPlayback();
      });

      // Switch to source-B before cast probe resolves.
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "source-B",
            options: { getCastStatus, stopCast },
            onHandle: (h) => {
              handle = h;
            },
          }),
        );
        probe.resolve(activeCast);
      });

      const prepared = await preparedPromise;
      expect(prepared.outcome.kind).toBe("aborted_stale");
      expect(prepared.isStillCurrent()).toBe(false);
      expect(stopCast).not.toHaveBeenCalled();

      await act(async () => {
        root.unmount();
      });
    });
  });
});

describe("S5 + S11 + S12: Dispatcharr module recovery, scan revalidation, and same-source scanToken", () => {
  test("S5: useDispatcharrModule catches load failure without unhandled rejection and succeeds on retry", async () => {
    await withMinimalDom(async (container) => {
      let attempt = 0;
      const fakeMod = { getDispatcharrView: () => null } as unknown as DispatcharrModule;
      const loader = mock(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("Simulated dispatcharr chunk error");
        return fakeMod;
      });
      const prevWarn = console.warn;
      console.warn = () => {};
      let observed: DispatcharrModule | null = null;
      const root = createRoot(container);
      // Exercise a cold load even when another component test warmed the cache.
      const cachedModule = spyOn(dispatcharrMeta, "getLoadedDispatcharrModule").mockReturnValue(
        null,
      );
      try {
        await act(async () => {
          root.render(
            React.createElement(DispatcharrLoaderProbe, {
              active: true,
              loader,
              onMod: (m) => {
                observed = m;
              },
            }),
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(attempt).toBe(1);
        expect(observed).toBeNull();

        // Remount retries cleanly and loads the module.
        await act(async () => {
          root.render(
            React.createElement(DispatcharrLoaderProbe, {
              active: false,
              loader,
              onMod: (m) => {
                observed = m;
              },
            }),
          );
        });
        await act(async () => {
          root.render(
            React.createElement(DispatcharrLoaderProbe, {
              active: true,
              loader,
              onMod: (m) => {
                observed = m;
              },
            }),
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(attempt).toBe(2);
        expect(observed).toBe(fakeMod);
      } finally {
        cachedModule.mockRestore();
        console.warn = prevWarn;
        await act(async () => root.unmount());
      }
    });
  });

  test("S11: resolveDispatcharrLinkedForScan and finalizeScanLaunch abort on source switch or Dispatcharr write in flight", async () => {
    const previewA = {
      file_path: "/tmp/a.m3u",
      file_name: "a.m3u",
      source_identity: "dispatcharr:a",
      channels: [makeChannel(0)],
      groups: ["News"],
      total_channels: 1,
      single_provider: false,
      dispatcharr_connection: { server: "http://127.0.0.1:9191", auth_mode: "api_key" },
    } as unknown as PlaylistPreview;
    const previewB = {
      ...previewA,
      source_identity: "dispatcharr:b",
    } as unknown as PlaylistPreview;

    const store = useAppStore.getState();
    store.setPlaylist(previewA);
    store.resetDispatcharrEdits();
    store.applyScanRuntime({ scanState: "idle" });
    store.setExternalPlaybackActive(false);
    const genA = useAppStore.getState().playlistSourceGeneration;

    // (a1) Source B committed during async Dispatcharr import aborts resolveDispatcharrLinkedForScan.
    const deferred = makeDeferred<{ dispatcharrLinkedIndices: () => number[] | null }>();
    const pendingStale = resolveDispatcharrLinkedForScan({
      initialSourceGeneration: genA,
      initialSourceIdentity: "dispatcharr:a",
      getState: () => useAppStore.getState(),
      isScanActive,
      loadModule: () => deferred.promise,
    });
    useAppStore.getState().setPlaylist(previewB);
    deferred.resolve({ dispatcharrLinkedIndices: () => [0] });
    expect((await pendingStale).kind).toBe("stale");

    // (a2) Source switched right before caller resumes into finalizeScanLaunch -> returns "stale".
    const genB = useAppStore.getState().playlistSourceGeneration;
    const modStub = { dispatcharrLinkedIndices: () => [0] };
    useAppStore.getState().setPlaylist(previewA);
    const finalizedStale = finalizeScanLaunch({
      initialSourceGeneration: genB,
      initialSourceIdentity: "dispatcharr:b",
      explicitSelection: [],
      selectionSourceFilter: useAppStore.getState().lastAppliedSourceFilter,
      dispatcharrMod: modStub,
      getState: () => useAppStore.getState(),
      isScanActive,
      playbackHoldsProvider: () => false,
    });
    expect(finalizedStale.kind).toBe("stale");

    // (b) Dispatcharr order write starting during async import aborts both resolve and finalizeScanLaunch.
    const genA2 = useAppStore.getState().playlistSourceGeneration;
    const writingDeferred = makeDeferred<{ dispatcharrLinkedIndices: () => number[] | null }>();
    const pendingWriting = resolveDispatcharrLinkedForScan({
      initialSourceGeneration: genA2,
      initialSourceIdentity: "dispatcharr:a",
      getState: () => useAppStore.getState(),
      isScanActive,
      loadModule: () => writingDeferred.promise,
    });
    useAppStore.getState().setDispatcharrRowState(42, { kind: "writing" });
    writingDeferred.resolve(modStub);
    expect((await pendingWriting).kind).toBe("writing");

    const finalizedWriting = finalizeScanLaunch({
      initialSourceGeneration: genA2,
      initialSourceIdentity: "dispatcharr:a",
      explicitSelection: [],
      selectionSourceFilter: useAppStore.getState().lastAppliedSourceFilter,
      dispatcharrMod: modStub,
      getState: () => useAppStore.getState(),
      isScanActive,
      playbackHoldsProvider: () => false,
    });
    expect(finalizedWriting.kind).toBe("writing");
    useAppStore.getState().setDispatcharrRowState(42, null);

    // (c) External playback reserved before finalizeScanLaunch blocks scan start.
    useAppStore.getState().setExternalPlaybackActive(true);
    const finalizedBlockedPlayback = finalizeScanLaunch({
      initialSourceGeneration: genA2,
      initialSourceIdentity: "dispatcharr:a",
      explicitSelection: [],
      selectionSourceFilter: useAppStore.getState().lastAppliedSourceFilter,
      dispatcharrMod: modStub,
      getState: () => useAppStore.getState(),
      isScanActive,
      playbackHoldsProvider: () => useAppStore.getState().externalPlaybackActive,
    });
    expect(finalizedBlockedPlayback.kind).toBe("blocked_playback");
    useAppStore.getState().setExternalPlaybackActive(false);

    // Failed dynamic import returns load_failed cleanly.
    const failed = await resolveDispatcharrLinkedForScan({
      initialSourceGeneration: genA2,
      initialSourceIdentity: "dispatcharr:a",
      getState: () => useAppStore.getState(),
      isScanActive,
      loadModule: async () => {
        throw new Error("chunk 404");
      },
    });
    expect(failed.kind).toBe("load_failed");

    // Same source with clean guards reads fresh resultChunks/orders synchronously.
    const freshChunks = [[makeChannel(0), makeChannel(1)]];
    const seenArgs: unknown[] = [];
    const freshMod = {
      dispatcharrLinkedIndices: (chunks: unknown) => {
        seenArgs.push(chunks);
        return [1];
      },
    };
    useAppStore.setState({ resultChunks: freshChunks });
    const finalizedOk = finalizeScanLaunch({
      initialSourceGeneration: genA2,
      initialSourceIdentity: "dispatcharr:a",
      explicitSelection: [],
      selectionSourceFilter: useAppStore.getState().lastAppliedSourceFilter,
      dispatcharrMod: freshMod,
      getState: () => useAppStore.getState(),
      isScanActive,
      playbackHoldsProvider: () => false,
    });
    expect(finalizedOk.kind).toBe("ready");
    if (finalizedOk.kind === "ready") {
      expect(finalizedOk.effectiveSelection).toEqual([1]);
      expect(seenArgs[0]).toBe(freshChunks);
    }

    // An explicit selection from a view another action replaced during launch is rejected.
    const selectionFilter = useAppStore.getState().lastAppliedSourceFilter;
    useAppStore.setState({ lastAppliedSourceFilter: `${selectionFilter}|other` });
    const finalizedReplacedView = finalizeScanLaunch({
      initialSourceGeneration: genA2,
      initialSourceIdentity: "dispatcharr:a",
      explicitSelection: [0],
      selectionSourceFilter: selectionFilter,
      dispatcharrMod: freshMod,
      getState: () => useAppStore.getState(),
      isScanActive,
      playbackHoldsProvider: () => false,
    });
    expect(finalizedReplacedView.kind).toBe("stale");
    useAppStore.setState({ lastAppliedSourceFilter: selectionFilter });
    useAppStore.getState().setPlaylist(null);
  });

  test("S12: delayed verifier import from Scan #1 cannot attach to Scan #2 on the same playlist", async () => {
    const store = useAppStore.getState();
    const archiveChannel = {
      ...makeChannel(0),
      catchup: "default",
      catchup_days: 3,
    };
    store.clearArchiveProbes();
    const sameGeneration = useAppStore.getState().archiveProbeGeneration;

    // Scan #1 starts and completes (with Verify Catch-up).
    store.applyScanRuntime({ scanState: "scanning" });
    store.applyScanRuntime({ scanState: "complete" });
    const scan1Token = useAppStore.getState().scanRunToken;

    // Scan #2 (plain scan, same playlist & same archiveProbeGeneration) starts and completes.
    store.applyScanRuntime({ scanState: "scanning" });
    store.applyScanRuntime({ scanState: "complete" });
    const scan2Token = useAppStore.getState().scanRunToken;
    expect(scan2Token).toBeGreaterThan(scan1Token);

    // Delayed verifier from Scan #1 must bail out on scanRunToken mismatch even though generation matches.
    await verifyAllArchives("quick", sameGeneration, scan1Token);
    await verifyArchives([archiveChannel], "quick", sameGeneration, scan1Token);

    expect(useAppStore.getState().archiveVerifyRun).toBeNull();
    expect(useAppStore.getState().archiveProbes).toEqual({});

    store.applyScanRuntime({ scanState: "idle" });
  });

  test("CodeRabbit fixes: storage getter throw, same-source external occupancy, and fresh cast probe", async () => {
    // 1. Throwing sessionStorage getter fails closed without escaping.
    const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
    const fakeWin = {};
    Object.defineProperty(fakeWin, "sessionStorage", {
      get() {
        throw new Error("SecurityError: storage denied");
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, "window", { value: fakeWin, configurable: true });
    let prevented = false;
    try {
      expect(
        handleVitePreloadError({
          preventDefault: () => {
            prevented = true;
          },
        }),
      ).toBe(false);
      expect(prevented).toBe(false);
    } finally {
      if (originalDesc) Object.defineProperty(globalThis, "window", originalDesc);
      else Reflect.deleteProperty(globalThis, "window");
    }

    // 2. NativeCastReadinessController forceFreshProbe queries native status even after cached "stopped".
    const ctrl = new NativeCastReadinessController();
    let calls = 0;
    const first = await ctrl.checkActiveForConnection({
      getCastStatus: async () => {
        calls += 1;
        return null;
      },
      isStillCurrent: () => true,
      forceFreshProbe: true,
    });
    expect(first).toEqual({ kind: "ready" });
    expect(calls).toBe(1);
    const second = await ctrl.checkActiveForConnection({
      getCastStatus: async () => {
        calls += 1;
        return {
          deviceId: "d1",
          deviceName: "TV",
          channelName: "Live",
          state: "playing",
          errorMessage: null,
        };
      },
      isStillCurrent: () => true,
      forceFreshProbe: true,
    });
    expect(second).toEqual({ kind: "active" });
    expect(calls).toBe(2);

    // 3. Same-source reload while openExternalWithGuards is pending retains externalPlaybackActive.
    const sameSourcePreview = {
      file_path: "/tmp/disp.m3u8",
      file_name: "disp.m3u8",
      source_identity: "dispatcharr:same",
      channels: [],
      groups: [],
      total_channels: 1,
      live_count: 1,
      movie_count: 0,
      series_count: 0,
      single_provider: true,
      xtream_max_connections: 1,
      dispatcharr_limited_accounts: true,
    } as unknown as PlaylistPreview;
    const initialGen = useAppStore.getState().playlistSourceGeneration;
    useAppStore.setState({
      playlist: sameSourcePreview,
      externalPlaybackActive: false,
      externalLaunchPendingCount: 0,
      scanState: "idle",
      sampleCaptureActive: false,
      archiveVerifyRun: null,
      archiveGuideTestRunning: false,
      runningArchiveProbeCount: 0,
    });
    const launchDeferred = makeDeferred<void>();
    const launchPromise = openExternalWithGuards({
      result: makeChannel(0),
      handleStopPlayer: () => {},
      prepareExternalPlayback: async () => ({
        outcome: { kind: "ready" },
        isStillCurrent: () => true,
      }),
      openPlayer: () => launchDeferred.promise,
    });
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.setState({
      playlist: { ...sameSourcePreview },
      playlistSourceGeneration: initialGen + 1,
    });
    launchDeferred.resolve(undefined);
    expect(await launchPromise).toBe(true);
    expect(useAppStore.getState().externalPlaybackActive).toBe(true);
    expect(useAppStore.getState().externalLaunchPendingCount).toBe(0);
    useAppStore.setState({ playlist: null, externalPlaybackActive: false });
  });

  test("arrow-key channel switch while playing keeps new stream playing instead of triggering App auto-stop", async () => {
    const ch0 = makeChannel(0);
    const ch1 = makeChannel(1);
    const ch2 = makeChannel(2);
    const calls: string[] = [];
    const playingSnapshots: Array<{ idx: number; width: number | null }> = [];
    const apiBox: { current: ReturnType<typeof useLazyPlayback> | null } = { current: null };

    useAppStore.setState({
      playlist: null,
      selectedChannel: ch0,
      playIntentActive: true,
      scanState: "idle",
      sampleCaptureActive: false,
      archiveVerifyRun: null,
    });

    await withMinimalDom(async (container) => {
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            React.createElement(ArrowSurfAppHarness, {
              calls,
              playingSnapshots,
              apiBox,
            }),
          );
        });
        expect(apiBox.current?.streamPlayer.activeChannelIndex).toBe(0);
        expect(apiBox.current?.streamPlayer.playerState).toBe("playing");

        // ArrowDown from ch0 -> ch1 (ChannelTable.moveFocusBy calls select + play together).
        await act(async () => {
          useAppStore.getState().setSelectedChannel(ch1);
          useAppStore.getState().setPlayIntentActive(true);
          apiBox.current?.streamPlayer.play(ch1);
        });
        // The runtime still reports channel 0's playing snapshot; the facade
        // publishes channel 1 as loading without that stale metadata.
        expect(calls).toEqual(["play:1"]);
        expect(apiBox.current?.streamPlayer.activeChannelIndex).toBe(1);
        expect(apiBox.current?.streamPlayer.playerState).toBe("loading");
        expect(apiBox.current?.streamPlayer.streamMetadata).toBeNull();
        expect(useAppStore.getState().playIntentActive).toBe(true);

        // Rapid ArrowDown from ch1 -> ch2 while still loading.
        await act(async () => {
          useAppStore.getState().setSelectedChannel(ch2);
          useAppStore.getState().setPlayIntentActive(true);
          apiBox.current?.streamPlayer.play(ch2);
        });
        expect(calls).toEqual(["play:1", "play:2"]);
        expect(apiBox.current?.streamPlayer.activeChannelIndex).toBe(2);
        expect(useAppStore.getState().playIntentActive).toBe(true);

        // The runtime catches up; channel 2's own snapshot is accepted.
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        });
        expect(apiBox.current?.streamPlayer.activeChannelIndex).toBe(2);
        expect(apiBox.current?.streamPlayer.playerState).toBe("playing");
        expect(apiBox.current?.streamPlayer.streamMetadata).toEqual({ width: 1280 });
        expect(calls).toEqual(["play:1", "play:2"]);
        expect(playingSnapshots.filter((snap) => snap.idx !== 0 && snap.width === 1920)).toEqual(
          [],
        );
        expect(playingSnapshots).toContainEqual({ idx: 2, width: 1280 });

        // Plain single-click onto ch0 (no play call) still triggers App auto-stop.
        await act(async () => {
          useAppStore.getState().setSelectedChannel(ch0);
        });
        expect(calls).toEqual(["play:1", "play:2", "stop"]);
        expect(apiBox.current?.streamPlayer.activeChannelIndex).toBeNull();
        expect(apiBox.current?.streamPlayer.playerState).toBe("idle");
        expect(useAppStore.getState().playIntentActive).toBe(false);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });

    useAppStore.setState({ selectedChannel: null, playIntentActive: false });
  });
});

function MockArrowSurfRuntime({
  calls,
  onSync,
  onDrain,
}: {
  calls: string[];
  onSync: ReturnType<typeof useLazyPlayback>["syncRuntime"];
  onDrain: ReturnType<typeof useLazyPlayback>["drainQueuedCommands"];
}) {
  const [activeChannelIndex, setActiveChannelIndex] = React.useState<number | null>(0);
  const [playerState, setPlayerState] = React.useState<"idle" | "loading" | "playing">("playing");
  const [streamMetadata, setStreamMetadata] = React.useState<{
    width: number | null;
  } | null>({ width: 1920 });

  // Like the real runtime, keep reporting the previous stream's snapshot
  // (channel 0, playing, 1920 wide) until the new stream reports its own.
  const play = React.useCallback(
    (result: ChannelResult) => {
      calls.push(`play:${result.index}`);
      setTimeout(() => {
        setActiveChannelIndex(result.index);
        setPlayerState("playing");
        setStreamMetadata({ width: 1280 });
      }, 0);
    },
    [calls],
  );

  const stop = React.useCallback(() => {
    calls.push("stop");
    setStreamMetadata(null);
    setPlayerState("idle");
    setActiveChannelIndex(null);
  }, [calls]);

  const mockPlayer = React.useMemo(
    () =>
      ({
        ...makeMockPlayer().player,
        playerState,
        activeChannelIndex,
        streamMetadata,
        play,
        stop,
      }) as unknown as UseStreamPlayerReturn,
    [playerState, activeChannelIndex, streamMetadata, play, stop],
  );

  const mockCast = React.useMemo<UseChromecastResult>(
    () => ({
      devices: [],
      discovering: false,
      session: null,
      error: null,
      statusSynced: true,
      statusListenerActive: true,
      refreshDevices: async () => {},
      cast: async () => {},
      stop: async () => {},
    }),
    [],
  );

  useLayoutEffect(() => {
    onSync({ streamPlayer: mockPlayer, chromecast: mockCast });
  }, [onSync, mockPlayer, mockCast]);

  useStrictModeSafeDrain(onDrain);
  return null;
}

function ArrowSurfAppHarness({
  calls,
  playingSnapshots,
  apiBox,
}: {
  calls: string[];
  playingSnapshots: Array<{ idx: number; width: number | null }>;
  apiBox: { current: ReturnType<typeof useLazyPlayback> | null };
}) {
  const selectedChannelIndex = useAppStore((s) => s.selectedChannel?.index ?? null);
  const api = useLazyPlayback("playlist-arrow-surf", {
    getCastStatus: async () => null,
    stopCast: async () => {},
  });
  apiBox.current = api;
  const { activeChannelIndex: playbackChannelIndex, stop: stopStream } = api.streamPlayer;

  // Every "playing" snapshot App's playback-result sync would merge.
  useEffect(() => {
    const idx = api.streamPlayer.activeChannelIndex;
    if (idx === null || api.streamPlayer.playerState !== "playing") return;
    playingSnapshots.push({ idx, width: api.streamPlayer.streamMetadata?.width ?? null });
  }, [
    api.streamPlayer.activeChannelIndex,
    api.streamPlayer.playerState,
    api.streamPlayer.streamMetadata,
    playingSnapshots,
  ]);

  usePlaybackAutoStop(selectedChannelIndex, playbackChannelIndex, stopStream);

  return React.createElement(MockArrowSurfRuntime, {
    calls,
    onSync: api.syncRuntime,
    onDrain: api.drainQueuedCommands,
  });
}

function ListenerDegradedHarness({
  onGetCastStatus,
  apiBox,
}: {
  onGetCastStatus: () => Promise<CastSession | null>;
  apiBox: { current: ReturnType<typeof useLazyPlayback> | null };
}) {
  const api = useLazyPlayback("playlist-listener-down", {
    getCastStatus: onGetCastStatus,
    stopCast: async () => {},
  });
  apiBox.current = api;
  useLayoutEffect(() => {
    api.syncRuntime({
      streamPlayer: makeMockPlayer().player,
      chromecast: {
        devices: [],
        discovering: false,
        session: null,
        error: null,
        statusSynced: true,
        statusListenerActive: false,
        hasActiveSession: () => false,
        refreshDevices: async () => {},
        cast: async () => {},
        stop: async () => {},
      },
    });
  }, [api.syncRuntime]);
  return null;
}

function ChromecastHookHarness({
  deps,
  hookBox,
}: {
  deps: UseChromecastDeps;
  hookBox: { current: UseChromecastResult | null };
}) {
  hookBox.current = useChromecast(deps);
  return null;
}

describe("Review feedback regressions", () => {
  test("useLazyPlayback re-probes getCastStatus when statusListenerActive is false", async () => {
    await withMinimalDom(async (container) => {
      let getCastStatusCalls = 0;
      const apiBox: { current: ReturnType<typeof useLazyPlayback> | null } = { current: null };
      // The first check finds no session, which primes readiness to "stopped".
      // A forced refresh must still re-probe while the listener is inactive.
      const onGetCastStatus = async (): Promise<CastSession | null> => {
        getCastStatusCalls += 1;
        if (getCastStatusCalls === 1) return null;
        return {
          deviceId: "cc-1",
          deviceName: "Living Room",
          state: "playing",
          streamUrl: "https://example.com/1.m3u8",
          channelName: "Channel 1",
          channelLogo: null,
          errorMessage: null,
        };
      };

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(ListenerDegradedHarness, { onGetCastStatus, apiBox }));
        });
        const first = await apiBox.current!.checkNativeCastActiveForConnection();
        expect(getCastStatusCalls).toBe(1);
        expect(first.kind).not.toBe("active");
        const second = await apiBox.current!.checkNativeCastActiveForConnection();
        expect(getCastStatusCalls).toBe(2);
        expect(second.kind).toBe("active");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  test("useChromecast preserves hasActiveSession() when a second cast fails", async () => {
    await withMinimalDom(async (container) => {
      const device: ChromecastDevice = {
        id: "cc-1",
        friendlyName: "Living Room",
        model: "Chromecast",
        host: "192.168.1.50",
        port: 8009,
      };
      const liveSession: CastSession = {
        deviceId: device.id,
        deviceName: device.friendlyName,
        state: "playing",
        streamUrl: "https://example.com/1.m3u8",
        channelName: "Channel 1",
        channelLogo: null,
        errorMessage: null,
      };
      // Reconciliation after the failed redirect reads a distinct session, so
      // the test sees whether the hook publishes it rather than the mount one.
      const restoredSession: CastSession = { ...liveSession, channelName: "Channel 1 (restored)" };
      let statusReads = 0;
      const hookBox: { current: UseChromecastResult | null } = { current: null };
      const deps: UseChromecastDeps = {
        castToDevice: async () => {
          throw new Error("redirect failed");
        },
        stopCast: async () => {},
        getCastStatus: async () => {
          statusReads += 1;
          return statusReads === 1 ? liveSession : restoredSession;
        },
        listen: (async () => () => {}) as unknown as UseChromecastDeps["listen"],
      };

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(ChromecastHookHarness, { deps, hookBox }));
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(hookBox.current?.hasActiveSession?.()).toBe(true);
        await expect(
          hookBox.current!.cast(device, {
            originalUrl: "https://example.com/2.m3u8",
            channelName: "Channel 2",
            channelLogo: null,
            streamKind: "hls",
            isFinite: false,
          } satisfies CastMediaRequest),
        ).rejects.toThrow("redirect failed");
        await act(async () => {
          await Promise.resolve();
        });
        expect(statusReads).toBe(2);
        expect(hookBox.current?.session?.channelName).toBe("Channel 1 (restored)");
        expect(hookBox.current?.hasActiveSession?.()).toBe(true);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  test("archiveVerifyCancelBridge invokes registered cancel callback synchronously", () => {
    const onCancel = mock(() => {});
    const unregister = registerArchiveVerifyCancelHandler(onCancel);
    try {
      cancelArchiveVerificationBridge();
      expect(onCancel).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
    cancelArchiveVerificationBridge();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

test("idle channel table excludes Dispatcharr editing and cell code", async () => {
  const build = await Bun.build({
    entrypoints: ["src/components/ChannelTable.tsx"],
    splitting: true,
    packages: "external",
    metafile: true,
  });
  const outputs = new Map(
    Object.entries(build.metafile.outputs).map(([path, output]) => [normalize(path), output]),
  );
  const inputs = new Set<string>();
  const visited = new Set<string>();
  const pending = ["ChannelTable.js"];
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (visited.has(path)) continue;
    visited.add(path);
    const output = outputs.get(path);
    expect(output).toBeDefined();
    for (const input of Object.keys(output!.inputs)) inputs.add(input);
    for (const edge of output!.imports) {
      if (edge.kind === "import-statement" && !edge.external)
        pending.push(normalize(join(dirname(path), edge.path)));
    }
  }
  expect(inputs.has("src/components/ChannelRow.tsx")).toBe(true);
  for (const file of [
    "src/lib/dispatcharr.ts",
    "src/lib/dispatcharrEdits.ts",
    "src/components/DispatcharrCells.tsx",
  ]) {
    expect(inputs.has(file)).toBe(false);
  }
});

test("a fresh open of the same source invalidates both queued and already rendered File exports", () => {
  const previous = useAppStore.getState();
  try {
    const row = makeChannel(1);
    previous.setPlaylist({
      file_path: "/tmp/test.m3u",
      channels: [row],
    } as unknown as PlaylistPreview);
    previous.queueMenuExportRequest("csv");
    const queued = useAppStore.getState().menuExportRequest;
    expect(shouldExecuteMenuExportRequest(queued, null, "/tmp/test.m3u", false, false)).toBe(true);
    const replacement = {
      ...useAppStore.getState().playlist!,
      channels: [makeChannel(2)],
    } as unknown as PlaylistPreview;
    previous.setPlaylist(replacement);
    expect(useAppStore.getState().menuExportRequest).toBe(queued);
    useAppStore.setState((state) => playlistSourcePatch(state, replacement, true));
    expect(useAppStore.getState().menuExportRequest).toBeNull();
    expect(shouldExecuteMenuExportRequest(queued, null, "/tmp/test.m3u", false, false)).toBe(false);
  } finally {
    useAppStore.setState(previous);
  }
});

test("a queued File export uses the newly loaded Dispatcharr view before the menu consumes it", async () => {
  await withMinimalDom(async (container) => {
    const realModule = await import("../src/lib/dispatcharr");
    const loaded = makeDeferred<DispatcharrModule>();
    const loader = spyOn(dispatcharrMeta, "loadDispatcharrModule").mockReturnValue(loaded.promise);
    const cached = spyOn(dispatcharrMeta, "getLoadedDispatcharrModule").mockReturnValue(null);
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const rows = [1, 2].map((id) =>
      makeChannel(
        id,
        `#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="${id}",Test`,
      ),
    );
    const exported: ChannelResult[][] = [];
    const win = window as unknown as Record<string, unknown>;
    const internals = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: { results: ChannelResult[] }) => {
        if (cmd === "plugin:dialog|save") return "/tmp/test.csv";
        if (cmd === "export_csv") exported.push(args.results);
        return null;
      },
      transformCallback: () => 0,
    };
    const noop = () => {};
    try {
      await preloadExportMenu();
      useAppStore.setState({
        playlist: {
          file_name: "test.m3u",
          file_path: "/tmp/test.m3u",
          groups: [],
          channels: rows,
        } as unknown as PlaylistPreview,
        resultChunks: [rows],
        resultCount: rows.length,
        dispatcharrOrders: { 10: [2] },
        selectedRowCount: 0,
        selectedChannelIndices: [],
        scanState: "idle",
      });
      previous.queueMenuExportRequest("csv");
      await act(async () => {
        root.render(
          React.createElement(ToolbarFull, {
            onOpen: noop,
            onOpenFolder: noop,
            onOpenUrl: noop,
            onOpenXtream: noop,
            onOpenDispatcharr: noop,
            onSavePlaylist: noop,
            onManageSavedPlaylists: noop,
            onStartScan: noop,
            onPauseScan: noop,
            onResumeScan: noop,
            onStopScan: noop,
            onOpenSettings: noop,
            onToggleReport: noop,
          }),
        );
      });
      expect(useAppStore.getState().menuExportRequest).not.toBeNull();
      expect(exported).toEqual([]);
      expect(loader).toHaveBeenCalled();
      await act(async () => {
        cached.mockReturnValue(realModule);
        loaded.resolve(realModule);
      });
      expect(useAppStore.getState().menuExportRequest).toBeNull();
      expect(exported.map((items) => items.map((item) => item.index))).toEqual([[2]]);
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
      win.__TAURI_INTERNALS__ = internals;
      loader.mockRestore();
      cached.mockRestore();
    }
  });
});

test("Verify All checks a surviving native cast before runtime mount and rechecks occupancy after IPC", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const row = { ...makeChannel(1), catchup_days: 1 };
    const probe = makeDeferred<CastSession | null>();
    const getCastStatus = mock(() => probe.promise);
    let activated = false;
    try {
      useAppStore.setState({
        playlist: {
          file_path: "/tmp/test.m3u",
          channels: [row],
          single_provider: true,
        } as unknown as PlaylistPreview,
        resultChunks: [[row]],
        scanState: "idle",
        castActive: false,
        playIntentActive: false,
        externalLaunchPendingCount: 0,
        externalPlaybackActive: false,
      });
      await act(async () => {
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "/tmp/test.m3u",
            options: { getCastStatus },
            onHandle: (handle) => {
              activated = handle.activated;
            },
          }),
        );
      });
      const verify = verifyAllArchives("quick");
      expect(getCastStatus).toHaveBeenCalledTimes(1);
      expect(activated).toBe(false);
      await act(async () => {
        probe.resolve({
          deviceId: "test",
          deviceName: "Test",
          state: "playing",
          channelName: "Test",
          errorMessage: null,
        });
        const outcome = await verify;
        expect(outcome).toEqual({ kind: "blocked", reason: "playback" });
        expect(archiveVerifyBlockedReason(outcome)).toBe(t("report.catchup.stopPlaybackFirst"));
      });
      expect(activated).toBe(true);
      expect(useAppStore.getState().castActive).toBe(false);
      const next = makeDeferred<CastSession | null>();
      getCastStatus.mockImplementation(() => next.promise);
      const retry = verifyAllArchives("quick");
      previous.beginExternalLaunch();
      next.resolve(null);
      expect(await retry).toEqual({ kind: "blocked", reason: "playback" });
      previous.endExternalLaunch();
      getCastStatus.mockImplementation(async () => {
        throw new Error("Unavailable");
      });
      const failure = await verifyAllArchives("quick");
      expect(failure).toBe("castError");
      expect(archiveVerifyBlockedReason(failure)).toBe(t("cast.sessionError"));
      expect(getCastStatus).toHaveBeenCalledTimes(3);
      expect(useAppStore.getState().archiveVerifyRun).toBeNull();
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
    }
  });
});

test("filtered verification rejects targets unlinked while the verifier loaded, including on retry", async () => {
  const previous = useAppStore.getState();
  const row = { ...makeChannel(1), catchup_days: 1 };
  const orders = { 10: [1, 2] };
  try {
    const status = makeDeferred<{ kind: "ready" }>();
    const checkCast = mock(() => status.promise);
    useAppStore.setState({
      playlist: { single_provider: true } as PlaylistPreview,
      dispatcharrOrders: orders,
      checkNativeCastActiveForConnection: checkCast,
      scanState: "idle",
      castActive: false,
      playIntentActive: false,
      externalLaunchPendingCount: 0,
    });
    const launch = () =>
      verifyArchives(
        [row],
        "quick",
        previous.archiveProbeGeneration,
        previous.scanRunToken,
        orders,
      );
    const pending = launch();
    expect(checkCast).toHaveBeenCalledTimes(1);
    useAppStore.setState({ dispatcharrOrders: { 10: [2] } });
    status.resolve({ kind: "ready" });
    expect(await pending).toBe("stale");
    expect(await launch()).toBe("stale");
    expect(checkCast).toHaveBeenCalledTimes(1);
  } finally {
    useAppStore.setState(previous);
  }
});

test("overlapping native cast checks never admit an older stopped snapshot", async () => {
  const active: CastSession = {
    deviceId: "test",
    deviceName: "Test",
    channelName: "Synthetic",
    state: "playing",
    errorMessage: null,
  };
  for (const olderSettlesFirst of [false, true]) {
    const controller = new NativeCastReadinessController();
    controller.markStopped();
    const older = makeDeferred<CastSession | null>();
    const newer = makeDeferred<CastSession | null>();
    const check = (promise: Promise<CastSession | null>) =>
      controller.checkActiveForConnection({
        getCastStatus: () => promise,
        isStillCurrent: () => true,
        forceFreshProbe: true,
      });
    const first = check(older.promise);
    const second = check(newer.promise);
    if (olderSettlesFirst) {
      older.resolve(null);
      expect((await first).kind).toBe("unknown");
      newer.resolve(active);
    } else {
      newer.resolve(active);
      expect(await second).toEqual({ kind: "active" });
      older.resolve(null);
      expect(await first).toEqual({ kind: "active" });
    }
    expect(await second).toEqual({ kind: "active" });
    expect(controller.state).toBe("active");
  }
});

test("archive cast feedback distinguishes unknown status and discards stale requests", async () => {
  const previous = useAppStore.getState();
  try {
    useAppStore.setState({
      castActive: false,
      menuInfo: null,
      checkNativeCastActiveForConnection: async () => ({
        kind: "unknown",
        error: new Error("Unavailable"),
      }),
    });
    expect(await checkArchiveCast(useAppStore.getState())).toBe(false);
    expect(useAppStore.getState().menuInfo).toBe(t("cast.sessionError"));
    const pending = makeDeferred<ConnectionCastCheckOutcome>();
    useAppStore.setState({
      menuInfo: null,
      checkNativeCastActiveForConnection: () => pending.promise,
    });
    const result = checkArchiveCast(useAppStore.getState());
    useAppStore.setState({ playlistSourceGeneration: previous.playlistSourceGeneration + 1 });
    pending.resolve({ kind: "active" });
    expect(await result).toBe(false);
    expect(useAppStore.getState().menuInfo).toBeNull();
  } finally {
    useAppStore.setState(previous);
  }
});

test("verification retains the original blocker after provider occupancy changes", async () => {
  const previous = useAppStore.getState();
  try {
    useAppStore.setState({
      playlist: { single_provider: true } as PlaylistPreview,
      scanState: "idle",
      archiveVerifyRun: null,
      archiveGuideTestRunning: false,
      runningArchiveProbeCount: 0,
      sampleCaptureActive: true,
    });
    const outcome = await verifyArchives([], "quick");
    useAppStore.setState({ sampleCaptureActive: false });
    expect(outcome).toEqual({ kind: "blocked", reason: "capture" });
    expect(archiveVerifyBlockedReason(outcome)).toBe(t("toolbar.verify.busyCapturing"));
  } finally {
    useAppStore.setState(previous);
  }
});

test("a rejected Dispatcharr import from a replaced source stays silent", async () => {
  const previous = useAppStore.getState();
  const pending = makeDeferred<Pick<DispatcharrModule, "dispatcharrLinkedIndices">>();
  try {
    const result = resolveDispatcharrLinkedForScan({
      initialSourceGeneration: previous.playlistSourceGeneration,
      initialSourceIdentity: previous.playlist
        ? (previous.playlist.source_identity ?? previous.playlist.file_path)
        : null,
      getState: () => useAppStore.getState(),
      isScanActive,
      loadModule: () => pending.promise,
    });
    useAppStore.setState({ playlistSourceGeneration: previous.playlistSourceGeneration + 1 });
    pending.reject(new Error("chunk unavailable"));
    expect(await result).toEqual({ kind: "stale" });
  } finally {
    useAppStore.setState(previous);
  }
});

test("a scan interruption stays visible after the sample row is reset to pending", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const capture = makeDeferred<void>();
    const requestFrame = globalThis.requestAnimationFrame;
    const cancelFrame = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    const render = (scanActive: boolean) =>
      root.render(
        React.createElement(SampleClipRow, {
          result: { ...makeChannel(0), status: scanActive ? "pending" : "alive" },
          scanActive,
          durationSecs: 5,
          onCapture: () => capture.promise,
        }),
      );
    try {
      await act(async () => render(false));
      await act(async () => clickButton(container, t("player.sample.capture", { duration: "5" })));
      await act(async () => {
        useAppStore.setState({ scanRunToken: previous.scanRunToken + 1 });
        render(true);
      });
      await act(async () => capture.reject(new Error(t("toolbar.verify.busyScanning"))));
      expect(container.textContent).toContain(t("toolbar.verify.busyScanning"));
      expect(container.textContent).not.toContain(t("player.sample.none"));
    } finally {
      await act(async () => root.unmount());
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      useAppStore.setState(previous);
    }
  });
});

test("sidebar invalidates a remotely published frame and releases its native listener", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const stop = mock(() => {});
    let onSaved: tauriEvents.EventCallback<string> | undefined;
    const listen = spyOn(tauriEvents, "listen").mockImplementation((event, handler) => {
      expect(event).toBe("playback-screenshot://saved");
      onSaved = handler as tauriEvents.EventCallback<string>;
      return Promise.resolve(stop);
    });
    const noop = () => {};
    try {
      useAppStore.setState({ selectedChannel: null });
      await act(async () => {
        root.render(
          React.createElement(SelectedChannelSidebar, {
            sidebarWidth: 300,
            onResizeStart: noop,
            streamPlayer: {
              ...makeMockPlayer().player,
              activeChannelUrl: null,
              activeSourceKey: null,
            },
            chromecast: {
              devices: [],
              discovering: false,
              session: null,
              error: null,
              refreshDevices: async () => {},
              cast: async () => {},
              stop: async () => {},
            },
            onPlayChannel: noop,
            onPlayArchive: noop,
            onScanChannel: noop,
            onCaptureSample: async () => {},
            onStopPlayer: noop,
            onCastStart: async () => {},
            onOpenExternal: noop,
          }),
        );
      });
      cacheScreenshot("stable.png", "old frame");
      cacheScreenshot("unrelated.png", "keep frame");
      await act(async () => {
        onSaved!({ event: "playback-screenshot://saved", id: 1, payload: "stable.png" });
      });
      expect(getCachedScreenshot("stable.png")).toBeUndefined();
      expect(getCachedScreenshot("unrelated.png")).toBe("keep frame");
    } finally {
      await act(async () => root.unmount());
      expect(stop).toHaveBeenCalledTimes(1);
      listen.mockRestore();
      clearScreenshotCache();
      useAppStore.setState(previous);
    }
  });
});

test("Dispatcharr detection and candidate limits ignore attribute-like titles after quoted commas", async () => {
  const { hasDispatcharrConnectionLimit } = await import("../src/lib/dispatcharr");
  const titleOnly = '#EXTINF:-1 tvg-name="Synthetic, news",News x-dispatcharr-extra="1"';
  expect(hasDispatcharrExtinf(titleOnly)).toBe(false);
  expect(
    hasDispatcharrExtinf('#EXTINF:-1 tvg-name="Synthetic, news" x-dispatcharr-extra="1",News'),
  ).toBe(true);
  expect(
    hasDispatcharrConnectionLimit(
      '#EXTINF:-1 x-dispatcharr-account-id="20",News x-dispatcharr-max-streams="1"',
    ),
  ).toBe(false);
  expect(
    hasDispatcharrConnectionLimit(
      '#EXTINF:-1 x-dispatcharr-max-streams="1",News x-dispatcharr-account-id="20"',
    ),
  ).toBe(false);
  expect(
    hasDispatcharrConnectionLimit(
      '#EXTINF:-1 tvg-name="Synthetic, news" x-dispatcharr-account-id="20" x-dispatcharr-max-streams="1",News',
    ),
  ).toBe(true);
});

test("Scan Selected drops hidden or removed rows without widening to the whole playlist", () => {
  const previous = useAppStore.getState();
  const live = makeChannel(0);
  const movie = { ...makeChannel(1), content_type: "movie" as const };
  let state = {
    ...previous,
    playlist: { file_path: "/tmp/test.m3u", channels: [live, movie] } as unknown as PlaylistPreview,
    resultChunks: [[live, movie]],
    settings: { ...previous.settings, hide_vod_content: true },
    groupFilter: "all",
    scanState: "idle",
    archiveVerifyRun: null,
    archiveGuideTestRunning: false,
    runningArchiveProbeCount: 0,
    sampleCaptureActive: false,
  };
  const finalize = (selection: number[]) =>
    finalizeScanLaunch({
      initialSourceGeneration: state.playlistSourceGeneration,
      initialSourceIdentity: "/tmp/test.m3u",
      explicitSelection: selection,
      selectionSourceFilter: state.lastAppliedSourceFilter,
      dispatcharrMod: null,
      getState: () => state,
      isScanActive,
      playbackHoldsProvider: () => false,
    });
  expect(finalize([1])).toEqual({ kind: "stale" });
  expect(finalize([0, 1])).toMatchObject({ kind: "ready", effectiveSelection: [0] });
  state = {
    ...state,
    resultChunks: [[live]],
    settings: { ...state.settings, hide_vod_content: false },
  };
  expect(finalize([1])).toEqual({ kind: "stale" });
  expect(finalize([])).toMatchObject({ kind: "ready", effectiveSelection: [] });
});

test("Verify All explains same-source enrichment but stays silent for a replaced source", async () => {
  const previous = useAppStore.getState();
  try {
    for (const replaced of [false, true]) {
      const status = makeDeferred<ConnectionCastCheckOutcome>();
      useAppStore.setState({
        playlist: {
          file_path: "/tmp/test.m3u",
          single_provider: true,
          channels: [],
        } as unknown as PlaylistPreview,
        resultChunks: [],
        scanState: "idle",
        archiveVerifyRun: null,
        archiveGuideTestRunning: false,
        runningArchiveProbeCount: 0,
        sampleCaptureActive: false,
        playIntentActive: false,
        castActive: false,
        externalLaunchPendingCount: 0,
        checkNativeCastActiveForConnection: () => status.promise,
      });
      const pending = verifyAllArchives("quick");
      useAppStore.setState((state) => ({
        playlist: { ...state.playlist! },
        playlistSourceGeneration: state.playlistSourceGeneration + (replaced ? 1 : 0),
      }));
      status.resolve({ kind: "ready" });
      const result = await pending;
      expect(result).toBe(replaced ? "stale" : "changed");
      expect(archiveVerifyBlockedReason(result)).toBe(
        replaced ? null : t("toolbar.verify.scopeChanged"),
      );
    }
  } finally {
    useAppStore.setState(previous);
  }
});

test("cancelled Verify All does not report completion under the retained source scope", async () => {
  const previous = useAppStore.getState();
  const row = { ...makeChannel(1), catchup_days: 1 };
  const unsubscribe = useAppStore.subscribe((state) => {
    if (state.archiveVerifyRun?.running) cancelArchiveVerificationBridge();
  });
  try {
    useAppStore.setState({
      playlist: { single_provider: false } as PlaylistPreview,
      resultChunks: [[row]],
      scanState: "idle",
      archiveVerifyRun: null,
      archiveGuideTestRunning: false,
      runningArchiveProbeCount: 0,
      sampleCaptureActive: false,
    });
    expect(await verifyAllArchives("quick")).toBe("cancelled");
    expect(useAppStore.getState().archiveVerifyRun).toBeNull();
    expect(useAppStore.getState().playlistSourceGeneration).toBe(previous.playlistSourceGeneration);
    expect(useAppStore.getState().scanRunToken).toBe(previous.scanRunToken);
  } finally {
    unsubscribe();
    useAppStore.setState(previous);
  }
});

test("toolbar verification rejects enrichment during import and before retry", async () => {
  const previous = useAppStore.getState();
  const checkCast = mock(async () => ({ kind: "ready" as const }));
  try {
    useAppStore.setState({
      playlist: { single_provider: true } as PlaylistPreview,
      checkNativeCastActiveForConnection: checkCast,
      scanState: "idle",
      archiveVerifyRun: null,
      archiveGuideTestRunning: false,
      runningArchiveProbeCount: 0,
      sampleCaptureActive: false,
      playIntentActive: false,
      castActive: false,
      externalLaunchPendingCount: 0,
    });
    const state = useAppStore.getState();
    const request = {
      scope: "all" as const,
      targets: [],
      mode: "quick" as const,
      expectedGeneration: state.archiveProbeGeneration,
      expectedScanToken: state.scanRunToken,
      expectedSourceGeneration: state.playlistSourceGeneration,
      dispatcharrOrders: state.dispatcharrOrders,
      playlist: state.playlist,
    };
    const pending = runVerifyArchives(request);
    useAppStore.setState({ playlist: { ...state.playlist! } });
    expect(await pending).toEqual({ kind: "stale" });
    expect(await runVerifyArchives(request)).toEqual({ kind: "stale" });
    expect(checkCast).not.toHaveBeenCalled();
  } finally {
    useAppStore.setState(previous);
  }
});

function PlaybackSelectionHarness({
  selected,
  stop,
}: {
  selected: number | null;
  stop: () => void;
}) {
  usePlaybackAutoStop(selected, 2, stop);
  return null;
}

test("auto-stop preserves another stream of the selected Dispatcharr channel, but stops on another channel or cleared selection", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const stop = mock(() => {});
    const rows = [1, 2, 3].map((index) =>
      makeChannel(
        index,
        `#EXTINF:-1 x-dispatcharr-channel-id="${index === 3 ? 20 : 10}" x-dispatcharr-stream-id="${index}" x-dispatcharr-stream-order="${index === 2 ? 1 : 0}",Synthetic`,
      ),
    );
    try {
      await loadDispatcharrModule();
      useAppStore.setState({ resultChunks: [rows], dispatcharrOrders: {} });
      await act(async () =>
        root.render(React.createElement(PlaybackSelectionHarness, { selected: 1, stop })),
      );
      expect(stop).not.toHaveBeenCalled();
      await act(async () =>
        root.render(React.createElement(PlaybackSelectionHarness, { selected: 3, stop })),
      );
      expect(stop).toHaveBeenCalledTimes(1);
      await act(async () =>
        root.render(React.createElement(PlaybackSelectionHarness, { selected: null, stop })),
      );
      expect(stop).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
    }
  });
});

test("new Play removes a queued start before waiting for refreshed cast readiness", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const status = makeDeferred<CastSession | null>();
    const getCastStatus = mock(() => status.promise);
    getCastStatus.mockResolvedValueOnce(null);
    const { player, calls } = makeMockPlayer();
    let handle!: ReturnType<typeof useLazyPlayback>;
    try {
      useAppStore.setState({ playlist: null, scanState: "idle" });
      await act(async () =>
        root.render(
          React.createElement(DeferredPlaybackHarness, {
            sourceIdentity: "synthetic",
            options: { getCastStatus },
            onHandle: (current) => {
              handle = current;
            },
          }),
        ),
      );
      await act(async () => {
        await handle.checkNativeCastActiveForConnection();
      });
      await act(async () => handle.streamPlayer.play(makeChannel(1)));
      let check!: Promise<ConnectionCastCheckOutcome>;
      await act(async () => {
        check = handle.checkNativeCastActiveForConnection();
        handle.streamPlayer.play(makeChannel(2));
        handle.syncRuntime({
          streamPlayer: player,
          chromecast: {
            ...handle.baseChromecast,
            statusSynced: false,
            statusListenerActive: false,
          },
        });
        handle.drainQueuedCommands();
      });
      expect(calls).toEqual([]);
      await act(async () => {
        status.resolve(null);
        await check;
      });
      expect(calls).toEqual([{ method: "play", args: [makeChannel(2)] }]);
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
    }
  });
});

test("a rescan invalidates an already displayed capture failure", async () => {
  await withMinimalDom(async (container) => {
    const previous = useAppStore.getState();
    const root = createRoot(container);
    const render = (scanActive: boolean) =>
      root.render(
        React.createElement(SampleClipRow, {
          result: { ...makeChannel(0), status: scanActive ? "pending" : "alive" },
          scanActive,
          durationSecs: 5,
          onCapture: async () => {
            throw new Error(t("app.sample.stopCasting"));
          },
        }),
      );
    try {
      await act(async () => render(false));
      await act(async () => clickButton(container, t("player.sample.capture", { duration: "5" })));
      expect(container.textContent).toContain(t("app.sample.stopCasting"));
      await act(async () => {
        useAppStore.setState({ scanRunToken: previous.scanRunToken + 1 });
        render(true);
      });
      expect(container.textContent).not.toContain(t("app.sample.stopCasting"));
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
    }
  });
});

test("a surface lifetime guard cancels a ready archive preflight without publishing feedback", async () => {
  const previous = useAppStore.getState();
  const pending = makeDeferred<ConnectionCastCheckOutcome>();
  let mounted = true;
  try {
    useAppStore.setState({
      castActive: false,
      menuInfo: null,
      checkNativeCastActiveForConnection: () => pending.promise,
    });
    const request = checkArchiveCast(useAppStore.getState(), () => mounted);
    mounted = false;
    pending.resolve({ kind: "ready" });
    expect(await request).toBe(false);
    expect(useAppStore.getState().menuInfo).toBeNull();
  } finally {
    useAppStore.setState(previous);
  }
});

test("report Verify All reports completion only for a successful run in its original scope", async () => {
  const verifier = await import("../src/lib/archiveVerifyRun");
  const { PlaylistReportPanel } = await import("../src/components/PlaylistReportPanel");
  for (const scenario of ["ran", "blocked", "new-scan"] as const) {
    await withMinimalDom(async (container) => {
      const previous = useAppStore.getState();
      const root = createRoot(container);
      const pending = makeDeferred<Awaited<ReturnType<typeof verifyAllArchives>>>();
      const verify = spyOn(verifier, "verifyAllArchives").mockReturnValue(pending.promise);
      const completed = mock(() => {});
      const row = { ...makeChannel(0), catchup: "default", catchup_days: 3 };
      try {
        useAppStore.setState({
          playlist: {
            file_path: "/tmp/test.m3u",
            file_name: "test.m3u",
            channels: [row],
            total_channels: 1,
            groups: [],
          } as unknown as PlaylistPreview,
          resultChunks: [[row]],
          resultCount: 1,
          scanState: "complete",
          archiveVerifyRun: null,
          archiveGuideTestRunning: false,
          runningArchiveProbeCount: 0,
          playIntentActive: false,
          castActive: false,
        });
        await act(async () =>
          root.render(
            React.createElement(PlaylistReportPanel, {
              onClose: () => {},
              onVerifyAllCompleted: completed,
            }),
          ),
        );
        await act(async () =>
          clickButton(container, t("report.catchup.verifyAll", { count: "1" })),
        );
        expect(completed).not.toHaveBeenCalled();
        await act(async () => {
          if (scenario === "new-scan")
            useAppStore.setState({ scanRunToken: previous.scanRunToken + 1 });
          pending.resolve(scenario === "blocked" ? { kind: "blocked", reason: "playback" } : "ran");
        });
        expect(completed).toHaveBeenCalledTimes(scenario === "ran" ? 1 : 0);
      } finally {
        await act(async () => root.unmount());
        verify.mockRestore();
        useAppStore.setState(previous);
      }
    });
  }
});
