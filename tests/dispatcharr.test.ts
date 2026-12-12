import { describe, expect, it } from "bun:test";
import { subscribeDispatcharrStatsPush } from "../src/hooks/useDispatcharrStatsPush";
import {
  applyResultUpdates,
  buildResultCollections,
  getResultChunks,
  getResultCount,
} from "../src/hooks/useScan.helpers";
import {
  addedStreamRow,
  apiKeyFingerprint,
  dispatcharrChannelRows,
  dispatcharrLinkedIndices,
  dispatcharrServerOfProxyPlaylist,
  failureCause,
  filterDispatcharrPrimaries,
  fixPreferencesFrom,
  getDispatcharrView,
  isDispatcharrPlaceholder,
  normalizeDispatcharrServer,
  parseDispatcharrIds,
  proposeFixOrder,
  selectedArchiveStream,
  unlinkedStreams,
} from "../src/lib/dispatcharr";
import { planFix } from "../src/lib/dispatcharrEdits";
import type { ChannelResult, DispatcharrTarget, PlaylistPreview } from "../src/lib/types";
import { useAppStore } from "../src/store";

function extinf(
  channel: number,
  stream: number,
  order: number,
  count: number,
  name: string,
  streamName?: string,
) {
  const streamAttr = streamName ? ` x-dispatcharr-stream-name="${streamName}"` : "";
  return `#EXTINF:-1 group-title="News" x-dispatcharr-channel-id="${channel}" x-dispatcharr-stream-id="${stream}" x-dispatcharr-stream-order="${order}" x-dispatcharr-stream-count="${count}"${streamAttr} x-dispatcharr-account="Provider \\"A\\"",${name}`;
}

function makeResult(
  index: number,
  extinfLine: string,
  name: string,
  overrides: Partial<ChannelResult> = {},
): ChannelResult {
  return {
    index,
    playlist: "fixture.m3u8",
    name,
    group: "News",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `http://provider.example/live/${index}.ts`,
    content_type: "live",
    status: "alive",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
    hdr_format: null,
    video_bitrate: null,
    audio_bitrate: null,
    audio_codec: null,
    audio_channel_layout: null,
    audio_only: false,
    screenshot_path: null,
    screenshot_error_reason: null,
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
    ...overrides,
  };
}

/** One row per stream of channel `channel`, in the given failover order. */
function channelRows(
  channel: number,
  name: string,
  streams: Array<{
    id: number;
    status?: ChannelResult["status"];
    height?: number;
    fps?: number;
    kbps?: number;
    latency?: number;
    audioKbps?: number;
    codec?: string;
    catchup?: boolean;
    lowBitrate?: boolean;
    frozen?: boolean;
  }>,
  firstIndex = 0,
): ChannelResult[] {
  return streams.map((stream, order) => {
    return makeResult(
      firstIndex + order,
      extinf(channel, stream.id, order, streams.length, name, `Feed ${stream.id}`),
      name,
      {
        status: stream.status ?? "alive",
        height: stream.height ?? null,
        fps: stream.fps ?? null,
        video_bitrate: stream.kbps == null ? null : `${stream.kbps} kbps`,
        latency_ms: stream.latency ?? null,
        audio_bitrate: stream.audioKbps == null ? null : `${stream.audioKbps}`,
        codec: stream.codec ?? null,
        catchup: stream.catchup ? "xc" : null,
        low_bitrate: stream.lowBitrate ?? false,
        frozen_video: stream.frozen ?? false,
      },
    );
  });
}

const ids = (order: { kind: string; order?: number[] }) => order.order;

describe("dispatcharr helpers", () => {
  it("parses embedded IDs and unescapes attribute values", () => {
    expect(parseDispatcharrIds(extinf(10, 101, 1, 3, "News One [2/3] Feed B"))).toEqual({
      channelId: 10,
      streamId: 101,
      streamOrder: 1,
      streamCount: 3,
      channelUuid: null,
      account: 'Provider "A"',
      accountId: null,
      added: false,
      empty: false,
      streamName: null,
      server: null,
      channelStreams: null,
    });
    expect(parseDispatcharrIds('#EXTINF:-1 tvg-id="a",Plain')).toBeNull();
  });

  it("recovers optional metadata when a quote in another attribute is misread", () => {
    const line =
      '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="101" ' +
      'x-dispatcharr-note="bad x-dispatcharr-account-id="7",Feed';
    expect(parseDispatcharrIds(line)).toMatchObject({ channelId: 10, streamId: 101, accountId: 7 });
  });

  it("builds one channel per Dispatcharr channel, in failover order", () => {
    const results = [
      ...channelRows(10, "News One", [{ id: 101, status: "dead" }, { id: 102 }]),
      ...channelRows(20, "Sports 2", [{ id: 201 }], 2),
    ];
    const view = getDispatcharrView(results, {});
    expect(view?.channels.map((channel) => [channel.channelId, channel.name])).toEqual([
      [10, "News One"],
      [20, "Sports 2"],
    ]);
    const news = view?.byChannelId.get(10);
    expect(news?.primary.index).toBe(0);
    expect([news?.primaryDead, news?.hasDead, news?.allDead, news?.alive]).toEqual([
      true,
      true,
      false,
      1,
    ]);
    expect(getDispatcharrView([makeResult(0, "#EXTINF:-1,Plain", "Plain")], {})).toBeNull();
    // A mixed playlist keeps its plain table rather than hiding other rows.
    expect(
      getDispatcharrView([...results, makeResult(9, "#EXTINF:-1,Plain", "Plain")], {}),
    ).toBeNull();
  });

  it("applies written orders: removed streams disappear and the primary follows", () => {
    const results = channelRows(10, "News One", [{ id: 101, status: "dead" }, { id: 102 }]);
    const news = getDispatcharrView(results, { 10: [102] })?.byChannelId.get(10);
    expect(news?.streams.map((entry) => entry.ref.streamId)).toEqual([102]);
    expect(news?.primary.index).toBe(1);
    expect(news?.primaryDead).toBe(false);
    // The unlinked row still maps to its channel, so a selection can follow it.
    expect(getDispatcharrView(results, { 10: [102] })?.byStreamIndex.get(0)?.channelId).toBe(10);
  });

  it("orders working streams by resolution, then untested, then others; drops dead", () => {
    const results = channelRows(10, "News One", [
      { id: 1, status: "dead" },
      { id: 2, status: "alive", height: 720 },
      { id: 3, status: "pending" },
      { id: 4, status: "geoblocked" },
      { id: 5, status: "alive", height: 1080 },
      { id: 6, status: "alive", height: 720 },
    ]);
    const channel = getDispatcharrView(results, {})?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    expect(ids(proposeFixOrder(channel))).toEqual([5, 2, 6, 3, 4]);
  });

  it("leaves all-dead and already-ordered channels alone", () => {
    const view = getDispatcharrView(
      [
        ...channelRows(10, "News One", [
          { id: 1, status: "dead" },
          { id: 2, status: "dead" },
        ]),
        ...channelRows(
          20,
          "Sports 2",
          [
            { id: 3, height: 1080 },
            { id: 4, height: 720 },
          ],
          2,
        ),
      ],
      {},
    );
    if (!view) throw new Error("missing view");
    const [news, sports] = view.channels;
    expect(proposeFixOrder(news).kind).toBe("all_dead");
    expect(proposeFixOrder(sports).kind).toBe("none");
  });

  it("plans a bulk fix with separate reorder, removal, and skip counts", () => {
    const view = getDispatcharrView(
      [
        // Only a dead stream to drop: removal without reordering.
        ...channelRows(10, "News One", [{ id: 1 }, { id: 2, status: "dead" }]),
        // A better stream behind the primary: reordered.
        ...channelRows(
          20,
          "Sports 2",
          [
            { id: 3, height: 720 },
            { id: 4, height: 1080 },
          ],
          2,
        ),
        ...channelRows(30, "Movies", [{ id: 5, status: "dead" }], 4),
      ],
      {},
    );
    if (!view) throw new Error("missing view");
    const plan = planFix(view, [10, 20, 30]);
    expect(plan.changes.map((change) => [change.channelId, change.to])).toEqual([
      [10, [1]],
      [20, [4, 3]],
    ]);
    expect([plan.reordered, plan.dead, plan.skippedAllDead]).toEqual([1, 1, 1]);
  });

  it("reduces pasted Dispatcharr links to the server, keeping a path prefix", () => {
    expect(normalizeDispatcharrServer("http://dvr.example:9191/proxy/ts/stream/abc")).toBe(
      "http://dvr.example:9191",
    );
    expect(normalizeDispatcharrServer("https://example.com/dispatcharr/output/m3u?x=1")).toBe(
      "https://example.com/dispatcharr",
    );
    expect(normalizeDispatcharrServer("https://example.com/dispatcharr/api")).toBe(
      "https://example.com/dispatcharr",
    );
    expect(
      normalizeDispatcharrServer("https://example.com/api/dispatcharr/proxy/ts/stream/abc"),
    ).toBe("https://example.com/api/dispatcharr");
    expect(normalizeDispatcharrServer("https://example.com/api/dispatcharr")).toBe(
      "https://example.com/api/dispatcharr",
    );
    expect(normalizeDispatcharrServer("https://example.com/dispatcharr/api/")).toBe(
      "https://example.com/dispatcharr",
    );
    expect(normalizeDispatcharrServer("ftp://example.com")).toBeNull();
  });

  it("recognizes a Dispatcharr M3U export by its proxy stream URLs", () => {
    const preview = (urls: string[]) =>
      ({
        channels: urls.map((url, index) => ({
          ...makeResult(index, "#EXTINF:-1,Channel", "Channel"),
          url,
        })),
      }) as unknown as PlaylistPreview;
    expect(
      dispatcharrServerOfProxyPlaylist(
        preview([
          "http://dvr.example:9191/proxy/ts/stream/a",
          "http://dvr.example:9191/proxy/ts/stream/b",
        ]),
      ),
    ).toBe("http://dvr.example:9191");
    expect(
      dispatcharrServerOfProxyPlaylist(preview(["http://provider.example/live/1.ts"])),
    ).toBeNull();
    // The proxy path must be the URL path, not text in the query.
    expect(
      dispatcharrServerOfProxyPlaylist(
        preview(["http://dvr.example/player?next=/proxy/ts/stream/a"]),
      ),
    ).toBeNull();
    // Mixed playlists would lose channels on conversion, so they get no offer.
    expect(
      dispatcharrServerOfProxyPlaylist(
        preview([
          "http://dvr.example:9191/proxy/ts/stream/a",
          "http://other.example:9191/proxy/ts/stream/b",
        ]),
      ),
    ).toBeNull();
    expect(
      dispatcharrServerOfProxyPlaylist(
        preview(["http://dvr.example:9191/proxy/ts/stream/a", "http://provider.example/live/1.ts"]),
      ),
    ).toBeNull();
  });

  it("keeps streams without a row in the order it checks and writes", () => {
    // Stream 9 has no row (no URL) but is part of the channel in Dispatcharr.
    const rows = channelRows(10, "News One", [{ id: 1, status: "dead" }, { id: 2 }]).map(
      (result) => ({
        ...result,
        extinf_line: result.extinf_line.replace(
          " x-dispatcharr-account",
          ' x-dispatcharr-channel-streams="1,9,2" x-dispatcharr-account',
        ),
      }),
    );
    const view = getDispatcharrView(rows, {});
    if (!view) throw new Error("missing view");
    expect(view.channels[0].order).toEqual([1, 9, 2]);
    const [change] = planFix(view, [10]).changes;
    expect(change).toEqual({ channelId: 10, from: [1, 9, 2], to: [2, 9] });
  });

  it("offers a fix when a stream without a row is played first", () => {
    const rows = channelRows(10, "News One", [{ id: 1 }, { id: 2 }]).map((result) => ({
      ...result,
      extinf_line: result.extinf_line.replace(
        " x-dispatcharr-account",
        ' x-dispatcharr-channel-streams="9,1,2" x-dispatcharr-account',
      ),
    }));
    const view = getDispatcharrView(rows, {});
    if (!view) throw new Error("missing view");
    const [change] = planFix(view, [10]).changes;
    expect(change).toEqual({ channelId: 10, from: [9, 1, 2], to: [1, 2, 9] });
  });

  it("limits full rescans to streams still linked after edits", () => {
    const results = channelRows(10, "News One", [{ id: 1, status: "dead" }, { id: 2 }]);
    expect(dispatcharrLinkedIndices(results, {})).toBeNull();
    expect(dispatcharrLinkedIndices(results, { 10: [2] })).toEqual([1]);
  });

  it("exports a channel's streams in the written order with matching titles", () => {
    const results = channelRows(10, "News One", [{ id: 1 }, { id: 2 }, { id: 3 }]);
    const channel = getDispatcharrView(results, { 10: [3, 1] })?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    const rows = dispatcharrChannelRows(channel);
    expect(rows.map((row) => row.name)).toEqual(["News One [1/2] Feed 3", "News One [2/2] Feed 1"]);
    expect(parseDispatcharrIds(rows[0].extinf_line)).toMatchObject({
      streamId: 3,
      streamOrder: 0,
      streamCount: 2,
    });
    expect(rows[0].extinf_line.endsWith(",News One [1/2] Feed 3")).toBe(true);
  });

  it("fingerprints API keys like the backend", async () => {
    expect(await apiKeyFingerprint("key")).toBe("2c70e12b7a06");
  });

  it("breaks resolution ties by frame rate", () => {
    const results = channelRows(10, "News One", [
      { id: 1, height: 1080, fps: 30 },
      { id: 2, height: 1080, fps: 60 },
      { id: 3, height: 720, fps: 60 },
    ]);
    const channel = getDispatcharrView(results, {})?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    expect(ids(proposeFixOrder(channel))).toEqual([2, 1, 3]);
  });

  it("ranks by the preferred signals and can keep dead streams at the end", () => {
    const results = channelRows(10, "News One", [
      { id: 1, status: "dead" },
      { id: 2, height: 1080, kbps: 3000, latency: 900 },
      { id: 3, height: 720, kbps: 8000, latency: 100 },
      { id: 4, height: 1080, kbps: 3200, latency: 100 },
    ]);
    const channel = getDispatcharrView(results, {})?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    // Bitrate first: 8000 beats both 1080p streams; 3000 and 3200 share a
    // 500 kbps step, so latency (after resolution and frame rate) decides.
    const bitrateFirst = fixPreferencesFrom({
      dispatcharr_rank_order: ["bitrate", "latency"],
      dispatcharr_dead_streams: "move_to_end",
      dispatcharr_low_quality_as_dead: false,
    });
    expect(bitrateFirst.rankOrder).toEqual([
      "bitrate",
      "latency",
      "resolution",
      "frame_rate",
      "audio_bitrate",
      "codec",
    ]);
    expect(ids(proposeFixOrder(channel, bitrateFirst))).toEqual([3, 4, 2, 1]);
    // Defaults: resolution first, dead stream unlinked.
    expect(ids(proposeFixOrder(channel))).toEqual([4, 2, 3]);
  });

  it("can handle low-quality streams like dead ones, keeping a channel's only working stream", () => {
    const view = getDispatcharrView(
      [
        ...channelRows(10, "News One", [
          { id: 1, height: 1080, frozen: true },
          { id: 2, height: 720 },
          { id: 3, height: 1080, lowBitrate: true },
          { id: 4, status: "dead" },
        ]),
        ...channelRows(
          20,
          "Sports 2",
          [
            { id: 5, status: "dead" },
            { id: 6, lowBitrate: true },
          ],
          4,
        ),
      ],
      {},
    );
    if (!view) throw new Error("missing view");
    const [news, sports] = view.channels;
    const unlink = fixPreferencesFrom({
      dispatcharr_rank_order: [],
      dispatcharr_dead_streams: "unlink",
      dispatcharr_low_quality_as_dead: true,
    });
    const moveToEnd = { ...unlink, deadStreams: "move_to_end" as const };
    expect(proposeFixOrder(news, unlink)).toEqual({
      kind: "change",
      order: [2],
      dead: 1,
      lowQuality: 2,
    });
    expect(ids(proposeFixOrder(news, moveToEnd))).toEqual([2, 1, 3, 4]);
    // Off by default: flagged streams rank as working ones.
    expect(ids(proposeFixOrder(news))).toEqual([1, 3, 2]);
    expect(proposeFixOrder(sports, unlink)).toEqual({
      kind: "change",
      order: [6],
      dead: 1,
      lowQuality: 0,
    });
  });

  it("ranks by audio bitrate to the nearest 32 kbps", () => {
    const results = channelRows(10, "News One", [
      { id: 1, height: 1080, audioKbps: 95 },
      { id: 2, height: 1080, audioKbps: 192 },
      { id: 3, height: 1080, audioKbps: 96, latency: 100 },
      { id: 4, height: 1080 },
    ]);
    const channel = getDispatcharrView(results, {})?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    const audioFirst = fixPreferencesFrom({
      dispatcharr_rank_order: ["audio_bitrate"],
      dispatcharr_dead_streams: "unlink",
      dispatcharr_low_quality_as_dead: false,
    });
    // 95 and 96 kbps tie, so latency decides; no audio bitrate ranks last.
    expect(ids(proposeFixOrder(channel, audioFirst))).toEqual([2, 3, 1, 4]);
  });

  it("ranks newer video codecs first, unknown codecs last", () => {
    const results = channelRows(10, "News One", [
      { id: 1, height: 1080, codec: "H264" },
      { id: 2, height: 1080 },
      { id: 3, height: 1080, codec: "MPEG2" },
      { id: 4, height: 1080, codec: "hev1.1.6.L120" },
      { id: 5, height: 1080, codec: "AV1" },
    ]);
    const channel = getDispatcharrView(results, {})?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    const codecFirst = fixPreferencesFrom({
      dispatcharr_rank_order: ["codec"],
      dispatcharr_dead_streams: "unlink",
      dispatcharr_low_quality_as_dead: false,
    });
    expect(ids(proposeFixOrder(channel, codecFirst))).toEqual([5, 4, 1, 3, 2]);
  });

  it("finds catch-up channels by any stream, not just the primary", () => {
    const results = [
      ...channelRows(10, "News One", [{ id: 1 }, { id: 2, catchup: true }]),
      ...channelRows(20, "Sports", [{ id: 3 }], 2),
    ];
    const view = getDispatcharrView(results, {});
    if (!view) throw new Error("missing view");
    const names = (filter: string) =>
      filterDispatcharrPrimaries(view, "", "all", filter).map((primary) => primary.name);
    expect(names("catchup")).toEqual(["News One"]);
    expect(names("catchup_untested")).toEqual(["News One"]);
    expect(names("catchup_fake")).toEqual([]);

    // Verdicts are judged on the catch-up stream the channel row shows.
    const fakeFirst = channelRows(30, "Replay", [
      { id: 5 },
      { id: 6, catchup: true },
      { id: 7, catchup: true },
    ]);
    const replay = getDispatcharrView(fakeFirst, {});
    if (!replay) throw new Error("missing view");
    const failed = {
      label: "Archive -1 h",
      daysBack: 0,
      ok: false,
      depthVerified: false,
      depthUnknown: false,
      requestedStartEpochS: 0,
      requestUrl: "http://panel.example/timeshift",
      responseUrl: null,
      latencyMs: 10,
      error: "HTTP 404",
    };
    const probes = { [fakeFirst[1].index]: { running: false, checkedAt: 1, outcomes: [failed] } };
    const replayNames = (filter: string) =>
      filterDispatcharrPrimaries(replay, "", "all", filter, undefined, false, probes).map(
        (primary) => primary.name,
      );
    expect(replayNames("catchup_fake")).toEqual(["Replay"]);
    expect(replayNames("catchup_untested")).toEqual([]);

    // A whole selected channel acts through its catch-up stream; the primary
    // stream selected alone stays itself.
    const [primary, archive] = results;
    expect(selectedArchiveStream(primary, view, [0, 1])).toBe(archive);
    expect(selectedArchiveStream(primary, view, [0])).toBe(primary);
  });

  it("treats a provider whose streams all failed the same way as down, not dead", () => {
    const onAccount = (result: ChannelResult, accountId: number) => {
      const line = result.extinf_line;
      const title = line.lastIndexOf(",");
      return {
        ...result,
        extinf_line: `${line.slice(0, title)} x-dispatcharr-account-id="${accountId}"${line.slice(title)}`,
      };
    };
    const down = { status: "dead" as const };
    const [first, second, third] = channelRows(10, "News One", [
      { id: 1, ...down },
      { id: 2, height: 720 },
      { id: 3, ...down },
    ]);
    const others = channelRows(
      20,
      "Sports 2",
      [1, 2, 3, 4].map((n) => ({ id: 10 + n, ...down })),
      3,
    );
    const results = [
      onAccount({ ...first, error_reason: "HTTP 502" }, 7),
      onAccount(second, 8),
      onAccount({ ...third, error_reason: "HTTP 404" }, 8),
      ...others.map((row) => onAccount({ ...row, error_reason: "HTTP 502 Bad Gateway" }, 7)),
    ];
    const view = getDispatcharrView(results, {});
    if (!view) throw new Error("missing view");
    expect(view.downAccounts).toEqual([
      { accountId: 7, account: 'Provider "A"', failed: 5, scanned: 5, error: "HTTP 502" },
    ]);
    const news = view.byChannelId.get(10);
    if (!news) throw new Error("missing channel");
    expect(news.primaryDead).toBe(false);
    expect(news.primaryProviderDown).toBe(true);
    // The down provider's stream stays (as untested); the real dead one goes.
    expect(ids(proposeFixOrder(news))).toEqual([2, 1]);
    // A channel only on the down provider is not "all dead" and is left alone.
    const sports = view.byChannelId.get(20);
    if (!sports) throw new Error("missing channel");
    expect(sports.allDead).toBe(false);
    expect(proposeFixOrder(sports).kind).toBe("none");
  });

  it("groups failures by the cause a whole provider fails with", () => {
    const row = (error_reason: string) =>
      makeResult(0, extinf(1, 1, 0, 1, "N"), "N", { error_reason });
    expect(failureCause(row("HTTP 513"))).toBe("HTTP 513");
    expect(failureCause(row("operation timed out"))).toBe("timeouts");
    expect(failureCause(row("error sending request for url (http://x.invalid/)"))).toBe(
      "connection errors",
    );
    expect(failureCause(row("Not a video stream"))).toBeNull();
  });

  it("adds linked streams as rows that full rescans leave alone", () => {
    const results = channelRows(10, "News One", [{ id: 1 }, { id: 2 }]);
    const view = getDispatcharrView(results, {});
    const channel = view?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    const found = makeResult(
      0,
      extinf(10, 7, 0, 1, "News One", "Feed 7").replace('group-title="News"', 'group-title=""'),
      "Feed 7",
    );
    const added = addedStreamRow(found, channel, 5);
    expect(added.index).toBe(5);
    expect(parseDispatcharrIds(added.extinf_line)?.added).toBe(true);
    // It carries the channel's group, which found streams arrive without.
    expect(added.extinf_line).toContain('group-title="News"');
    const dollar = addedStreamRow(found, { ...channel, group: "Sports $1 $&" }, 6);
    expect(dollar.extinf_line).toContain('group-title="Sports $1 $&"');
    // The marker lands before the title, even when the title holds a quote.
    const quoted = addedStreamRow(
      makeResult(0, extinf(10, 8, 0, 1, 'News "One"', "Feed 8"), 'News "One"'),
      channel,
      6,
    );
    expect(quoted.extinf_line.endsWith(',News "One"')).toBe(true);
    expect(parseDispatcharrIds(quoted.extinf_line)?.added).toBe(true);
    const orders = { 10: [7, 1, 2] };
    const withAdded = [...results, added];
    expect(getDispatcharrView(withAdded, orders)?.byChannelId.get(10)?.primary.index).toBe(5);
    // The added row has no source row to rescan; the loaded ones do.
    expect(dispatcharrLinkedIndices(withAdded, orders)).toEqual([0, 1]);
  });

  it("offers streams unlinked this session back to their channel", () => {
    const results = channelRows(10, "News One", [{ id: 1 }, { id: 2, status: "dead" }]);
    const channel = getDispatcharrView(results, { 10: [1] })?.byChannelId.get(10);
    if (!channel) throw new Error("missing channel");
    expect(unlinkedStreams(results, channel).map((entry) => entry.ref.streamId)).toEqual([2]);
  });

  it("counts a stream linked to several channels once when judging its provider", () => {
    const results = [1, 2, 3, 4, 5].map((channel) => {
      const row = makeResult(
        channel,
        extinf(channel, 7, 0, 1, `Channel ${channel}`),
        `Channel ${channel}`,
        { status: "dead", error_reason: "HTTP 502" },
      );
      const title = row.extinf_line.lastIndexOf(",");
      return {
        ...row,
        extinf_line: `${row.extinf_line.slice(0, title)} x-dispatcharr-account-id="7"${row.extinf_line.slice(title)}`,
      };
    });
    expect(getDispatcharrView(results, {})?.downAccounts).toEqual([]);
  });

  it("keeps exports from different sources out of channel-first mode", () => {
    const [first] = channelRows(10, "News One", [{ id: 1 }]);
    const [second] = channelRows(10, "Other One", [{ id: 1 }], 1);
    expect(getDispatcharrView([first, { ...second, playlist: "other.m3u8" }], {})).toBeNull();
  });

  it("keeps an export spanning two servers a plain table", () => {
    const withServer = (row: ChannelResult, server: string) => ({
      ...row,
      extinf_line: row.extinf_line.replace(
        "#EXTINF:-1 ",
        `#EXTINF:-1 x-dispatcharr-server="${server}" `,
      ),
    });
    const [first] = channelRows(10, "News One", [{ id: 1 }]);
    const [second] = channelRows(10, "Other One", [{ id: 2 }], 1);
    const results = [
      withServer(first, "http://dvr-a.example"),
      withServer(second, "http://dvr-b.example"),
    ];
    expect(getDispatcharrView(results, {})).toBeNull();
    expect(getDispatcharrView([results[0]], {})).not.toBeNull();
  });

  it("names a reopened export's channels without the per-stream suffix", () => {
    const results = channelRows(10, "News One", [{ id: 1 }, { id: 2 }]).map((row, position) => ({
      ...row,
      name: `News One [${position + 1}/2] Feed ${position + 1}`,
    }));
    expect(getDispatcharrView(results, {})?.byChannelId.get(10)?.name).toBe("News One");
  });

  it("keeps a native name that only looks like an export title", () => {
    const results = channelRows(10, "Match [1/2] East", [{ id: 1 }, { id: 2 }]);
    expect(getDispatcharrView(results, {})?.byChannelId.get(10)?.name).toBe("Match [1/2] East");
  });

  it("strips only the trailing export suffix from a name that contains the same marker", () => {
    const results = channelRows(10, "Match [1/2] East", [{ id: 1 }, { id: 2 }]).map(
      (row, position) => ({
        ...row,
        name: `Match [1/2] East [${position + 1}/2] Feed ${position + 1}`,
      }),
    );
    expect(getDispatcharrView(results, {})?.byChannelId.get(10)?.name).toBe("Match [1/2] East");
  });

  it("shows a channel with no streams through its placeholder, never scanning it", () => {
    const streams = channelRows(10, "News One", [{ id: 1 }]);
    const line = extinf(30, 0, 0, 0, "Empty One");
    const title = line.lastIndexOf(",");
    const placeholder = makeResult(
      1,
      `${line.slice(0, title)} x-dispatcharr-empty="1" x-dispatcharr-channel-streams=""${line.slice(title)}`,
      "Empty One",
      { status: "pending" },
    );
    const results = [...streams, placeholder];
    const view = getDispatcharrView(results, {});
    const empty = view?.byChannelId.get(30);
    expect(empty?.empty).toBe(true);
    expect(empty?.noWorking).toBe(true);
    expect(empty?.streams).toEqual([]);
    expect(empty?.primary.index).toBe(1);
    expect(empty?.order).toEqual([]);
    expect(isDispatcharrPlaceholder(placeholder)).toBe(true);
    expect(isDispatcharrPlaceholder(streams[0])).toBe(false);
    // Find streams never offers the placeholder as a candidate.
    expect(empty && unlinkedStreams(results, empty)).toEqual([]);
    // Full scans cover the real stream only.
    expect(dispatcharrLinkedIndices(results, {})).toEqual([0]);
  });

  it("updates DispatcharrView incrementally across scan flushes including down-account transitions", () => {
    const withAccount = (row: ChannelResult, accountId: number) => {
      const title = row.extinf_line.lastIndexOf(",");
      return {
        ...row,
        extinf_line: `${row.extinf_line.slice(0, title)} x-dispatcharr-account-id="${accountId}"${row.extinf_line.slice(title)}`,
      };
    };

    const initial = [
      ...channelRows(10, "News One", [
        { id: 1, status: "pending" },
        { id: 2, status: "pending" },
      ]),
      ...channelRows(20, "Sports", [{ id: 3, status: "pending" }], 2),
      ...channelRows(30, "Movies", [{ id: 4, status: "pending" }], 3),
      ...channelRows(40, "Kids", [{ id: 5, status: "pending" }], 4),
      ...channelRows(50, "Docs", [{ id: 6, status: "pending" }], 5),
    ].map((row, i) => withAccount(row, i === 1 ? 8 : 7));

    const view1 = getDispatcharrView(initial, {});
    if (!view1) throw new Error("missing view1");
    expect(view1.downAccounts).toEqual([]);
    expect(view1.byChannelId.get(10)?.primaryDead).toBe(false);

    // Flush 1: 4 streams on account 7 fail (below min 5 threshold).
    const flush1 = initial.slice();
    for (const idx of [0, 2, 3, 4]) {
      flush1[idx] = { ...flush1[idx], status: "dead", error_reason: "HTTP 502" };
    }
    const view2 = getDispatcharrView(flush1, {});
    if (!view2) throw new Error("missing view2");
    expect(view2.downAccounts).toEqual([]);
    expect(view2.byChannelId.get(10)?.primaryDead).toBe(true);
    // Previous view snapshot must stay untouched (immutable).
    expect(view1.byChannelId.get(10)?.primaryDead).toBe(false);

    // Flush 2: 5th stream on account 7 fails -> account 7 transitions to down,
    // flipping earlier channels on account 7 from primaryDead to primaryProviderDown.
    const flush2 = flush1.slice();
    flush2[5] = { ...flush2[5], status: "dead", error_reason: "HTTP 502" };
    const view3 = getDispatcharrView(flush2, {});
    if (!view3) throw new Error("missing view3");
    expect(view3.downAccounts).toHaveLength(1);
    expect(view3.downAccounts[0].accountId).toBe(7);
    expect(view3.byChannelId.get(10)?.primaryProviderDown).toBe(true);
    expect(view3.byChannelId.get(10)?.primaryDead).toBe(false);
    expect(view3.byStreamIndex.get(0)?.primaryProviderDown).toBe(true);

    // Flush 3: 2 streams on account 7 recover -> drops below 90% failed threshold.
    const flush3 = flush2.slice();
    flush3[4] = { ...flush3[4], status: "alive", error_reason: null };
    flush3[5] = { ...flush3[5], status: "alive", error_reason: null };
    const view4 = getDispatcharrView(flush3, {});
    if (!view4) throw new Error("missing view4");
    expect(view4.downAccounts).toEqual([]);
    expect(view4.byChannelId.get(10)?.primaryProviderDown).toBe(false);
    expect(view4.byChannelId.get(10)?.primaryDead).toBe(true);
  });

  it("handles proxy playlist fast-path and fallback edge cases", () => {
    const preview = (urls: string[]) =>
      ({
        channels: urls.map((url, index) => ({
          ...makeResult(index, "#EXTINF:-1,Channel", "Channel"),
          url,
        })),
      }) as unknown as PlaylistPreview;

    expect(
      dispatcharrServerOfProxyPlaylist(
        preview([
          "http://dvr.example:9191/proxy/ts/stream/abc-1",
          "http://dvr.example:9191/proxy/hls/stream/def_2.m3u8",
          "http://dvr.example:9191/proxy/ts/stream/ghi?token=1",
        ]),
      ),
    ).toBe("http://dvr.example:9191");

    // A bare endpoint marker changes where the server normalizer cuts the path.
    for (const tail of ["api", "PrOxY", "output"]) {
      expect(
        dispatcharrServerOfProxyPlaylist(
          preview([
            "http://dvr.example:9191/proxy/ts/stream/1",
            `http://dvr.example:9191/proxy/ts/stream/${tail}`,
          ]),
        ),
      ).toBeNull();
    }

    // Dot-segment path traversal escapes /proxy/ts/stream/ -> rejected.
    expect(
      dispatcharrServerOfProxyPlaylist(
        preview([
          "http://dvr.example:9191/proxy/ts/stream/a",
          "http://dvr.example:9191/proxy/ts/stream/../../../live/1.ts",
        ]),
      ),
    ).toBeNull();
  });

  it("preserves large (>32-bit) account IDs in incremental chunked DispatcharrView updates", () => {
    const LARGE_ACCOUNT_ID = 3_000_000_000;
    const withLargeAccount = (row: ChannelResult, accountId: number) => {
      const title = row.extinf_line.lastIndexOf(",");
      return {
        ...row,
        extinf_line: `${row.extinf_line.slice(0, title)} x-dispatcharr-account-id="${accountId}"${row.extinf_line.slice(title)}`,
      };
    };

    const initial = [
      ...channelRows(10, "News One", [
        { id: 1, status: "pending" },
        { id: 2, status: "pending" },
      ]),
      ...channelRows(20, "Sports", [{ id: 3, status: "pending" }], 2),
      ...channelRows(30, "Movies", [{ id: 4, status: "pending" }], 3),
      ...channelRows(40, "Kids", [{ id: 5, status: "pending" }], 4),
      ...channelRows(50, "Docs", [{ id: 6, status: "pending" }], 5),
    ].map((row, i) => withLargeAccount(row, i === 1 ? 8 : LARGE_ACCOUNT_ID));

    let collections = buildResultCollections(initial);
    const view1 = getDispatcharrView(getResultChunks(collections), {});
    expect(view1?.downAccounts).toEqual([]);

    // Fail 5 streams on LARGE_ACCOUNT_ID incrementally via chunked updates.
    collections = applyResultUpdates(
      collections,
      [0, 2, 3, 4].map((idx) => ({ ...initial[idx], status: "dead", error_reason: "HTTP 502" })),
    );
    const view2 = getDispatcharrView(getResultChunks(collections), {});
    expect(view2?.downAccounts).toEqual([]);

    collections = applyResultUpdates(collections, [
      { ...initial[5], status: "dead", error_reason: "HTTP 502" },
    ]);
    const view3 = getDispatcharrView(getResultChunks(collections), {});
    expect(view3?.downAccounts).toHaveLength(1);
    expect(view3?.downAccounts[0].accountId).toBe(LARGE_ACCOUNT_ID);
    expect(view3?.byChannelId.get(10)?.primaryProviderDown).toBe(true);

    // Recover 2 streams so LARGE_ACCOUNT_ID drops out of downAccounts.
    collections = applyResultUpdates(collections, [
      { ...initial[4], status: "alive", error_reason: null },
      { ...initial[5], status: "alive", error_reason: null },
    ]);
    const view4 = getDispatcharrView(getResultChunks(collections), {});
    expect(view4?.downAccounts).toEqual([]);
    expect(view4?.byChannelId.get(10)?.primaryProviderDown).toBe(false);
    expect(view4?.byChannelId.get(10)?.primaryDead).toBe(true);
  });

  it("snapshots Dispatcharr rows at scan start even if dispatcharr_write_stats is enabled mid-scan", async () => {
    const initialRows = channelRows(10, "News One", [
      { id: 1, status: "pending" },
      { id: 2, status: "pending" },
    ]).map((row) => ({
      ...row,
      extinf_line: `${row.extinf_line.slice(0, row.extinf_line.lastIndexOf(","))} x-dispatcharr-server="http://dvr.example:9191"${row.extinf_line.slice(row.extinf_line.lastIndexOf(","))}`,
    }));
    const dispatcharrPreview = {
      file_path: "dispatcharr://http://dvr.example:9191",
      file_name: "Dispatcharr",
      source_identity: "dispatcharr:http://dvr.example:9191",
      dispatcharr_connection: "conn-1",
      saved_playlist_id: null,
      server_location: null,
      single_provider: false,
      xtream_max_connections: null,
      xtream_account_info: null,
      total_channels: initialRows.length,
      live_count: initialRows.length,
      movie_count: 0,
      series_count: 0,
      groups: ["Group"],
      epg_sources: [],
      epg_sources_by_playlist: {},
      channels: initialRows,
    } as unknown as PlaylistPreview;
    const plainPreview = {
      ...dispatcharrPreview,
      file_path: "/tmp/plain.m3u8",
      source_identity: "path:/tmp/plain.m3u8",
      dispatcharr_connection: null,
      channels: [
        {
          ...initialRows[0],
          extinf_line: "#EXTINF:-1,Plain Channel",
        },
      ],
    } as unknown as PlaylistPreview;

    const pushes: Array<{ target: DispatcharrTarget; scannedIndices: number[] }> = [];
    const initialStore = useAppStore.getState();
    const initialSettings = initialStore.settings;
    let collections = buildResultCollections(initialRows);
    useAppStore.setState({
      playlist: dispatcharrPreview,
      scanState: "idle",
      currentSourceDescriptor: {
        kind: "dispatcharr",
        server: "http://dvr.example:9191",
        username: "admin",
        password: null,
        api_key: "test-key",
        profile_id: null,
        groups: [],
        include_empty_channels: false,
      },
      settings: { ...initialSettings, dispatcharr_write_stats: false },
      resultChunks: getResultChunks(collections),
      resultCount: getResultCount(collections),
      resultPositions: collections.positions,
    });

    const unsubscribe = subscribeDispatcharrStatsPush(async (target, scanned) => {
      pushes.push({ target, scannedIndices: scanned.map((r) => r.index) });
    });

    try {
      // 1. Start scan while dispatcharr_write_stats is OFF, enable it mid-scan, update row 0 only.
      useAppStore.setState({ scanState: "scanning" });
      useAppStore.setState((s) => ({
        settings: { ...s.settings, dispatcharr_write_stats: true },
      }));
      collections = applyResultUpdates(collections, [{ ...initialRows[0], status: "alive" }]);
      useAppStore.getState().applyScanFlush(
        {
          resultChunks: getResultChunks(collections),
          resultCount: getResultCount(collections),
          resultsVersion: collections.version,
          resultPositions: collections.positions,
          uiMetrics: collections.metrics,
          statusCounts: collections.statusCounts,
        },
        null,
      );
      useAppStore.setState({ scanState: "complete" });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(pushes).toHaveLength(1);
      expect(pushes[0].scannedIndices).toEqual([0]);

      // 2. Cancelled scan clears snapshot and does not push.
      useAppStore.setState({ scanState: "scanning" });
      useAppStore.setState({ scanState: "cancelled" });
      useAppStore.setState({ scanState: "complete" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pushes).toHaveLength(1);

      // 3. Plain non-Dispatcharr playlist never pushes even with setting enabled.
      useAppStore.setState({ playlist: plainPreview, scanState: "idle" });
      useAppStore.setState({ scanState: "scanning" });
      useAppStore.setState({ scanState: "complete" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pushes).toHaveLength(1);
    } finally {
      unsubscribe();
      useAppStore.setState({
        playlist: initialStore.playlist,
        scanState: initialStore.scanState,
        currentSourceDescriptor: initialStore.currentSourceDescriptor,
        settings: initialSettings,
        resultChunks: initialStore.resultChunks,
        resultCount: initialStore.resultCount,
        resultsVersion: initialStore.resultsVersion,
        resultPositions: initialStore.resultPositions,
        uiMetrics: initialStore.uiMetrics,
        statusCounts: initialStore.statusCounts,
      });
    }
  });

  it("recovers Dispatcharr IDs after malformed or unquoted extension attributes", () => {
    const malformed =
      '#EXTINF:-1 x-dispatcharr-note="bad x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="101",Name';
    expect(parseDispatcharrIds(malformed)).toMatchObject({ channelId: 10, streamId: 101 });

    const unquotedPrefix = `${"#EXTINF:-1"} ${"x-dispatcharr-note=0 ".repeat(200)}x-dispatcharr-channel-id="12" x-dispatcharr-stream-id="202",Name`;
    expect(parseDispatcharrIds(unquotedPrefix)).toMatchObject({ channelId: 12, streamId: 202 });
  });
});
