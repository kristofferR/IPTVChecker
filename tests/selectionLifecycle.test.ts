import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import DispatcharrTable from "../src/components/DispatcharrTable";
import { GuideView } from "../src/components/GuideView";
import ToolbarFull from "../src/components/ToolbarFull";
import { runHideVodUpdate } from "../src/hooks/usePlaylistSources";
import {
  applyResultUpdates,
  buildResultCollections,
  buildResultCollectionsFrom,
  getResultChunks,
  getResultCount,
} from "../src/hooks/useScan.helpers";
import { t } from "../src/i18n";
import { toPendingChannelResult } from "../src/lib/channelResults";
import { applyOrderChanges } from "../src/lib/dispatcharrEdits";
import { loadDispatcharrModule } from "../src/lib/dispatcharrMeta";
import type { ConnectionCastCheckOutcome } from "../src/lib/lazyPlaybackQueue";
import type { ChannelResult, PlaylistPreview } from "../src/lib/types";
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
      clientHeight: 600,
      offsetHeight: 600,
      clientWidth: 1200,
      offsetWidth: 1200,
      scrollTop: 0,
      scrollLeft: 0,
      getRootNode: () => doc,
      getAttribute: () => null,
      scrollIntoView() {},
      scrollTo() {},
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

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function props(node: Node): Record<string, unknown> {
  const key = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, Record<string, unknown>>)[key] : {};
}
function find(root: Node, predicate: (node: Node) => boolean): Node | undefined {
  if (predicate(root)) return root;
  for (const child of Array.from(root.childNodes)) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
}
function click(root: Node, predicate: (node: Node) => boolean) {
  const hit = find(root, predicate);
  if (!hit) throw new Error("Cannot find control in " + root.textContent);
  const p = props(hit);
  if (p["data-row-index"] !== undefined)
    (hit as HTMLElement).dataset.rowIndex = String(p["data-row-index"]);
  expect(Boolean(p.disabled)).toBe(false);
  (p.onClick as (e: unknown) => void)({
    target: hit,
    currentTarget: hit,
    stopPropagation() {},
    preventDefault() {},
  });
}

const synthetic = [0, 1].map((index) => ({
  ...makeChannel(
    index,
    `#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="${100 + index}" x-dispatcharr-stream-order="${index}" x-dispatcharr-stream-count="2",Synthetic`,
  ),
  catchup: "default",
  catchup_days: 1,
}));

const noop = () => {};
function AppShell({ toolbarProps }: { toolbarProps: React.ComponentProps<typeof ToolbarFull> }) {
  const viewMode = useAppStore((s) => s.viewMode);
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(ToolbarFull, toolbarProps),
    viewMode === "table"
      ? React.createElement(DispatcharrTable, { toolbarHeight: 0, onSelectChannel: noop })
      : React.createElement(GuideView, { onPlayArchive: noop, onPlayLive: noop }),
  );
}

async function exercise(
  order: number[],
  castSettlesInGuide: boolean,
  child: boolean,
  expected: number[],
  switchView = true,
  openChannel = child,
  selectedStream = 0,
  afterSelection?: (container: HTMLElement) => Promise<void>,
) {
  await withMinimalDom(async (container) => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const globalKeys = [
      "ResizeObserver",
      "addEventListener",
      "removeEventListener",
      "innerHeight",
      "innerWidth",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "__TAURI_INTERNALS__",
    ];
    const previousGlobals = new Map(globalKeys.map((key) => [key, globals[key]]));
    globals.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globals.addEventListener = () => {};
    globals.removeEventListener = () => {};
    globals.innerHeight = 750;
    globals.innerWidth = 1400;
    globals.requestAnimationFrame = () => 1;
    globals.cancelAnimationFrame = () => {};
    const pending = makeDeferred<ConnectionCastCheckOutcome>();
    const pendingOrder = makeDeferred<number[]>();
    const calls: number[] = [];
    const requested: number[] = [];
    const previous = useAppStore.getState();
    const root = createRoot(container);
    globals.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: { channel: ChannelResult }) => {
        if (cmd === "dispatcharr_set_channel_streams") return pendingOrder.promise;
        if (cmd === "quick_check_channel") {
          requested.push(args.channel.index);
          return { ...args.channel, status: "alive", stream_url: args.channel.url };
        }
        return null;
      },
      transformCallback: () => 0,
    };
    const noop = () => {};
    const checkCast = () => {
      calls.push(calls.length + 1);
      return calls.length === 1 ? pending.promise : Promise.resolve({ kind: "ready" as const });
    };
    const toolbarProps = {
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
    };
    const rule = (node: Node) => node.nodeName === "BUTTON";
    const button = (area: Node, label: string) =>
      find(area, (n) => rule(n) && n.textContent?.startsWith(label));
    try {
      await loadDispatcharrModule();
      await import("../src/lib/archiveVerifyRun");
      const { collections } = { collections: buildResultCollections(synthetic) };
      useAppStore.setState({
        playlist: {
          file_name: "synthetic.m3u",
          file_path: "/tmp/synthetic.m3u",
          single_provider: true,
          groups: ["News"],
          channels: synthetic,
          source_identity: "synthetic",
          dispatcharr_connection: "fixture",
          epg_sources: [],
          epg_sources_by_playlist: {},
        } as unknown as PlaylistPreview,
        resultChunks: [synthetic],
        resultCount: synthetic.length,
        resultPositions: collections.positions,
        statusCounts: collections.statusCounts,
        dispatcharrOrders: {},
        selectedChannelIndices: [],
        selectedRowCount: 0,
        selectedTableSelection: null,
        viewMode: "table",
        checkNativeCastActiveForConnection: checkCast,
        scanState: "idle",
      });
      await act(async () => root.render(React.createElement(AppShell, { toolbarProps })));
      if (openChannel) {
        await act(async () =>
          click(
            container,
            (n) =>
              rule(n) &&
              props(n)["aria-expanded"] === false &&
              String(props(n)["aria-label"]).startsWith("Expand"),
          ),
        );
      }
      await act(async () =>
        click(container, (n) => props(n)["data-row-index"] === (child ? selectedStream + 1 : 0)),
      );
      expect(useAppStore.getState().selectedChannelIndices).toEqual(
        child ? [selectedStream] : [0, 1],
      );
      if (afterSelection) {
        await afterSelection(container);
        return;
      }
      await act(async () =>
        click(container, (n) => rule(n) && props(n)["aria-label"] === t("toolbar.verify.label")),
      );
      await act(async () =>
        click(
          document.body,
          (n) => rule(n) && !!n.textContent?.startsWith(t("toolbar.verify.scopeSelected")),
        ),
      );
      await act(async () =>
        click(
          document.body,
          (n) => rule(n) && n.textContent === t("toolbar.verify.start", { count: child ? 1 : 2 }),
        ),
      );
      expect(calls).toEqual([1]);
      let editing: ReturnType<typeof applyOrderChanges>;
      await act(async () => {
        editing = applyOrderChanges([{ channelId: 10, from: [100, 101], to: order }]);
      });
      if (switchView)
        await act(async () =>
          click(container, (n) => rule(n) && n.textContent === t("toolbar.viewGuide")),
        );
      await act(async () => {
        pendingOrder.resolve(order);
        expect((await editing!).applied).toHaveLength(1);
      });
      if (switchView && expected.length === 0) {
        const scanLabel = t("toolbar.scan.scanSelected", {
          count: useAppStore.getState().selectedChannelIndices.length,
        });
        expect(
          find(container, (node) => rule(node) && props(node)["aria-label"] === scanLabel),
        ).toBeDefined();
      }
      const start = () => button(document.body, "Start verification");
      if (castSettlesInGuide) {
        await act(async () => pending.resolve({ kind: "ready" }));
      }
      if (switchView)
        await act(async () =>
          click(container, (n) => rule(n) && n.textContent === t("toolbar.viewTable")),
        );
      if (!castSettlesInGuide) await act(async () => pending.resolve({ kind: "ready" }));

      expect(document.body.textContent).toContain(t("toolbar.verify.scopeChanged"));
      expect(requested).toEqual([]);
      if (expected.length === 0) {
        expect(useAppStore.getState().selectedChannelIndices).toEqual([]);
        expect(Boolean(start() && props(start()!).disabled)).toBe(true);
        return;
      }
      if (!start() || props(start()!).disabled) throw new Error("Reconfirmation unavailable");
      await act(async () => click(document.body, (n) => n === start()));

      expect(requested).toEqual(expected);
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(previous);
      for (const [key, value] of previousGlobals) {
        if (value === undefined) delete globals[key];
        else globals[key] = value;
      }
    }
  });
}

test("secondary unlinked and cast finishes in Guide", async () =>
  await exercise([100], true, false, [0]));
test("secondary unlinked and cast finishes after table remount", async () =>
  await exercise([100], false, false, [0]));
test("channel primary swapped while in Guide", async () =>
  await exercise([101, 100], false, false, [0, 1]));
test("channel primary detached while in Guide", async () =>
  await exercise([101], false, false, [1]));
test("individually selected primary reordered while in Guide with cast finishing there", async () =>
  await exercise([101, 100], true, true, [0]));
test("individually selected primary reordered while in Guide with cast finishing after remount", async () =>
  await exercise([101, 100], false, true, [0]));
test("individually selected primary stays primary across Guide remount and a secondary unlink", async () =>
  await exercise([100], false, true, [0]));
test("whole expanded channel stays whole when its primary changes while the table stays mounted", async () =>
  await exercise([101, 100], false, false, [0, 1], false, true));
test("individually selected secondary stays individual when promoted while the table stays mounted", async () =>
  await exercise([101, 100], false, true, [1], false, true, 1));

test("unlinking the selected secondary never selects its former channel", async () =>
  await exercise([100], false, true, [], true, true, 1));
test("unlinking the selected primary never selects its replacement", async () =>
  await exercise([101], true, true, []));

test.each([true, false])(
  "source reset clears mounted selection (fresh open: %s)",
  async (freshOpen) => {
    await exercise([], false, false, [], false, false, 0, async () => {
      const state = useAppStore.getState();
      const replacement = synthetic.map((row) => ({ ...row, index: row.index + 2 }));
      const collections = buildResultCollections(replacement);
      await act(async () => {
        useAppStore.setState({
          ...playlistSourcePatch(state, { ...state.playlist!, channels: replacement }, freshOpen),
          resultChunks: [replacement],
          resultPositions: collections.positions,
          statusCounts: collections.statusCounts,
          selectedChannelIndices: [],
          selectedRowCount: 0,
          selectedTableSelection: null,
        });
      });
      expect(useAppStore.getState().selectedChannelIndices).toEqual([]);
      expect(useAppStore.getState().selectedTableSelection).toBeNull();
    });
  },
);

test.each([true, false])(
  "Hide VOD preserves selection across table presentation changes (hide: %s)",
  async (hideVodContent) => {
    await exercise([], false, false, [], false, false, 0, async (container) => {
      const state = useAppStore.getState();
      const movie = {
        ...makeChannel(2),
        content_type: "movie" as const,
        playlist: "ordinary.m3u8",
      };
      const mixed = [...synthetic, movie];
      const cached = { ...state.playlist!, channels: mixed };
      await act(async () => {
        state.setCachedSourcePreview(cached);
        if (hideVodContent) {
          const collections = buildResultCollections(mixed);
          useAppStore.setState({
            playlist: cached,
            resultChunks: [mixed],
            resultCount: mixed.length,
            resultPositions: collections.positions,
            selectedChannelIndices: [0],
            selectedRowCount: 1,
            selectedTableSelection: {
              sourceGeneration: state.playlistSourceGeneration,
              rows: [{ kind: "stream", index: 0 }],
            },
          });
        }
      });
      const expected = hideVodContent ? [0] : [0, 1];
      expect(useAppStore.getState().selectedChannelIndices).toEqual(expected);
      await act(async () => {
        expect(
          await runHideVodUpdate({
            hideVodContent,
            isCurrentHideVod: () => true,
            isCurrentSourceLoad: () => true,
            cancelProbes: async () => {},
            syncFromPlaylist: async (input, _preserve, _current, options) => {
              const effective = options?.resolveChannels?.() ?? input;
              let rebuilt = buildResultCollectionsFrom(effective, toPendingChannelResult);
              rebuilt = applyResultUpdates(rebuilt, options?.extraRows?.(rebuilt) ?? []);
              useAppStore.setState((current) => ({
                resultChunks: getResultChunks(rebuilt),
                resultCount: getResultCount(rebuilt),
                resultPositions: rebuilt.positions,
                ...options?.buildCommitPatch?.(current),
              }));
              return true;
            },
          }),
        ).toBe(true);
      });
      expect(useAppStore.getState().selectedChannelIndices).toEqual(expected);
      expect(useAppStore.getState().selectedRowCount).toBe(expected.length);
      expect(useAppStore.getState().selectedTableSelection?.rows).toEqual(
        expected.map((index) => ({ kind: "stream", index })),
      );
      if (hideVodContent) {
        await act(async () =>
          click(
            container,
            (node) => node.nodeName === "BUTTON" && props(node)["aria-expanded"] === true,
          ),
        );
        expect(
          find(
            container,
            (node) => node.nodeName === "BUTTON" && props(node)["aria-expanded"] === false,
          ),
        ).toBeDefined();
      }
    });
  },
);
