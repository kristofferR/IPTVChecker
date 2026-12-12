import {
  countResultList,
  isResultChunks,
  RESULT_CHUNK_MASK,
  RESULT_CHUNK_SHIFT,
  RESULT_CHUNK_SIZE,
  type ResultChunks,
  type ResultList,
} from "../hooks/useScan.helpers";
import { type MessageKey, t } from "../i18n";
import { hasArchive } from "./archive";
import {
  type ArchiveProbes,
  CATCHUP_VERDICT_FILTERS,
  filterResultsShared,
  matchesStatusFilter,
} from "./filters";
import { codecRank } from "./format";
import type {
  AppSettings,
  ChannelResult,
  ChannelStatus,
  DispatcharrRankSignal,
  DispatcharrTarget,
  PlaylistPreview,
} from "./types";

/** Dispatcharr IDs embedded as `x-dispatcharr-*` EXTINF attributes by the
 *  backend's M3U synthesis (mirror of `dispatcharr_ids_from_extinf`). */
export interface DispatcharrStreamRef {
  channelId: number;
  streamId: number;
  /** Position in the channel's failover order, 0 = primary. */
  streamOrder: number;
  streamCount: number;
  channelUuid: string | null;
  account: string | null;
  accountId: number | null;
  /** Linked from Find streams this session; its channel's source has no row
   *  for it until reloaded, so scans leave it alone. */
  added: boolean;
  /** The placeholder row of a channel with no playable stream. */
  empty: boolean;
  /** The provider stream's own name (rows are titled with the channel). */
  streamName: string | null;
  /** The Dispatcharr server the row came from; ids are only unique there. */
  server: string | null;
  /** The channel's complete stream order at load, including streams that
   *  have no row (no URL). */
  channelStreams: number[] | null;
}

const DISPATCHARR_ENDPOINTS: Array<[string, string[]]> = [
  ["/proxy/", ["ts/", "hls/", "vod/"]],
  ["/output/", ["m3u", "epg"]],
  [
    "/api/",
    [
      "channels/",
      "m3u/",
      "epg/",
      "accounts/",
      "core/",
      "hdhr/",
      "vod/",
      "catchup/",
      "connect/",
      "plugins/",
      "schema/",
    ],
  ],
];

/** Where a pasted Dispatcharr endpoint ("/proxy/ts/...", "/output/m3u",
 *  "/api/channels/...", or a bare trailing "/api") starts in a URL path. A
 *  segment such as "/api/" not followed by a Dispatcharr endpoint belongs to
 *  a reverse-proxy prefix ("/api/dispatcharr") and is kept. Mirrors the
 *  backend. */
function dispatcharrEndpointStart(path: string): number | null {
  // Trailing slash so a path ending in a marker ("/dispatcharr/api") matches.
  const lower = `${path.toLowerCase()}/`;
  let start: number | null = null;
  for (const [marker, next] of DISPATCHARR_ENDPOINTS) {
    for (let at = lower.indexOf(marker); at >= 0; at = lower.indexOf(marker, at + 1)) {
      const rest = lower.slice(at + marker.length);
      // Only slashes left: a bare "/api/" ending the URL.
      const bare = rest.replaceAll("/", "") === "";
      if ((bare || next.some((segment) => rest.startsWith(segment))) && at > (start ?? -1)) {
        start = at;
      }
    }
  }
  return start;
}

/** Base URL of a Dispatcharr instance, accepting pasted proxy, output, or API
 *  URLs and keeping any reverse-proxy path prefix. */
export function normalizeDispatcharrServer(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    const cut = dispatcharrEndpointStart(parsed.pathname);
    const prefix = parsed.pathname.slice(0, cut ?? undefined);
    return `${parsed.origin}${prefix.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const ADDED_ATTR = "x-dispatcharr-added";
const DISPATCHARR_ATTR_PREFIX = "x-dispatcharr-";
const DISPATCHARR_ATTR_PREFIX_LEN = DISPATCHARR_ATTR_PREFIX.length;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    (code >= 160 && /\s/.test(String.fromCharCode(code)))
  );
}

function parseStrictInt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  return Number.isInteger(value) ? value : null;
}

function parseChannelStreamsList(raw: string): number[] {
  const out: number[] = [];
  const len = raw.length;
  let start = 0;
  while (start <= len) {
    const comma = raw.indexOf(",", start);
    const end = comma === -1 ? len : comma;
    if (end > start) {
      const token = raw.slice(start, end).trim();
      if (token.length > 0) {
        const value = Number(token);
        if (Number.isInteger(value)) {
          out.push(value);
        }
      }
    }
    if (comma === -1) break;
    start = comma + 1;
  }
  return out;
}

/** A candidate's row as linked to `channel` this session: titled and grouped
 *  like the channel's other rows, and marked as added. */
export function addedStreamRow(
  result: ChannelResult,
  channel: DispatcharrChannelView,
  index: number,
): ChannelResult {
  // The title starts after the first comma outside a quoted attribute.
  let cut = result.extinf_line.length;
  let quoted = false;
  for (let i = 0; i < result.extinf_line.length; i++) {
    const c = result.extinf_line[i];
    if (c === "\\" && quoted) i++;
    else if (c === '"') quoted = !quoted;
    else if (c === "," && !quoted) {
      cut = i;
      break;
    }
  }
  const marked = `${result.extinf_line.slice(0, cut)} ${ADDED_ATTR}="1"${result.extinf_line.slice(cut)}`;
  return {
    ...result,
    index,
    playlist: channel.primary.playlist,
    name: channel.name,
    group: channel.group,
    // Found streams come without the channel's group; exports read it here.
    extinf_line: setAttribute(marked, "group-title", escapeAttribute(channel.group)),
  };
}

/** Loaded streams of a channel that are no longer linked to it (unlinked
 *  this session), with their results. */
export function unlinkedStreams(
  results: ResultList,
  channel: DispatcharrChannelView,
): DispatcharrStreamEntry[] {
  const seen = new Set(channel.order);
  const entries: DispatcharrStreamEntry[] = [];
  const visit = (result: ChannelResult) => {
    const ref = cachedDispatcharrIdsForResult(result);
    if (!ref || ref.empty || ref.channelId !== channel.channelId || seen.has(ref.streamId)) {
      return;
    }
    seen.add(ref.streamId);
    entries.push({ ref, result, providerDown: false });
  };
  if (isResultChunks(results)) {
    for (let c = 0; c < results.length; c += 1) {
      const chunk = results[c];
      for (let i = 0; i < chunk.length; i += 1) visit(chunk[i]);
    }
  } else {
    for (let i = 0; i < results.length; i += 1) visit(results[i]);
  }
  return entries;
}

function extinfAttribute(extinfLine: string, key: string): string | null {
  const match = new RegExp(`\\s${key}="((?:\\\\.|[^"\\\\])*)"`).exec(extinfLine);
  return match ? match[1].replace(/\\(.)/g, "$1") : null;
}

function parseDispatcharrIdsFallback(extinfLine: string): DispatcharrStreamRef | null {
  if (!extinfLine.includes("x-dispatcharr-stream-id")) return null;
  const channelId = parseStrictInt(extinfAttribute(extinfLine, "x-dispatcharr-channel-id"));
  const streamId = parseStrictInt(extinfAttribute(extinfLine, "x-dispatcharr-stream-id"));
  if (channelId === null || streamId === null) return null;
  const channelStreamsRaw = extinfAttribute(extinfLine, "x-dispatcharr-channel-streams");
  return {
    channelId,
    streamId,
    streamOrder: parseStrictInt(extinfAttribute(extinfLine, "x-dispatcharr-stream-order")) ?? 0,
    streamCount: parseStrictInt(extinfAttribute(extinfLine, "x-dispatcharr-stream-count")) ?? 1,
    channelUuid: extinfAttribute(extinfLine, "x-dispatcharr-channel-uuid") || null,
    account: extinfAttribute(extinfLine, "x-dispatcharr-account") || null,
    accountId: parseStrictInt(extinfAttribute(extinfLine, "x-dispatcharr-account-id")),
    added: extinfAttribute(extinfLine, ADDED_ATTR) === "1",
    empty: extinfAttribute(extinfLine, "x-dispatcharr-empty") === "1",
    streamName: extinfAttribute(extinfLine, "x-dispatcharr-stream-name") || null,
    server: extinfAttribute(extinfLine, "x-dispatcharr-server") || null,
    channelStreams: channelStreamsRaw !== null ? parseChannelStreamsList(channelStreamsRaw) : null,
  };
}

/**
 * Single-pass scanner for `x-dispatcharr-*` EXTINF attributes. Avoids compiling
 * 12 per-key regexes per line while preserving exact quote-unescaping and
 * first-match semantics.
 */
export function parseDispatcharrIds(extinfLine: string): DispatcharrStreamRef | null {
  let pos = extinfLine.indexOf(DISPATCHARR_ATTR_PREFIX);
  if (pos === -1) return null;

  const len = extinfLine.length;
  let malformed = false;
  let channelIdRaw: string | null = null;
  let streamIdRaw: string | null = null;
  let streamOrderRaw: string | null = null;
  let streamCountRaw: string | null = null;
  let channelUuid: string | null | undefined;
  let account: string | null | undefined;
  let accountIdRaw: string | null = null;
  let addedRaw: string | null = null;
  let emptyRaw: string | null = null;
  let streamName: string | null | undefined;
  let server: string | null | undefined;
  let channelStreamsRaw: string | null = null;

  while (pos !== -1) {
    if (pos === 0 || !isWhitespaceCode(extinfLine.charCodeAt(pos - 1))) {
      pos = extinfLine.indexOf(DISPATCHARR_ATTR_PREFIX, pos + DISPATCHARR_ATTR_PREFIX_LEN);
      continue;
    }

    const suffixStart = pos + DISPATCHARR_ATTR_PREFIX_LEN;
    // Scan only through the current attribute key (never scanning past an
    // unquoted extension to the rest of the line).
    let k = suffixStart;
    while (k < len) {
      const code = extinfLine.charCodeAt(k);
      if (code === 61 || code === 32 || code === 34 || code === 9 || code === 10 || code === 13) {
        break;
      }
      k += 1;
    }
    if (
      k === suffixStart ||
      k + 1 >= len ||
      extinfLine.charCodeAt(k) !== 61 ||
      extinfLine.charCodeAt(k + 1) !== 34
    ) {
      pos = extinfLine.indexOf(DISPATCHARR_ATTR_PREFIX, k);
      continue;
    }
    const eqQuote = k;

    const valueStart = eqQuote + 2;
    const firstQuote = extinfLine.indexOf('"', valueStart);
    if (firstQuote === -1) break;

    let value: string;
    let nextPos: number;
    let hasBackslash = false;
    for (let b = valueStart; b < firstQuote; b += 1) {
      if (extinfLine.charCodeAt(b) === 92) {
        hasBackslash = true;
        break;
      }
    }
    if (!hasBackslash) {
      value = extinfLine.slice(valueStart, firstQuote);
      nextPos = firstQuote + 1;
    } else {
      let unescaped = "";
      let segStart = valueStart;
      let i = valueStart;
      let closed = false;
      while (i < len) {
        const ch = extinfLine.charCodeAt(i);
        if (ch === 92) {
          if (i + 1 >= len) break;
          unescaped += extinfLine.slice(segStart, i) + extinfLine[i + 1];
          i += 2;
          segStart = i;
        } else if (ch === 34) {
          unescaped += extinfLine.slice(segStart, i);
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) break;
      value = unescaped;
      nextPos = i;
    }

    // A well-formed value is followed by whitespace, the title comma, or the
    // line end. Anything else means a quote was misread; let the compatibility
    // parser recover the optional metadata.
    if (nextPos < len) {
      const after = extinfLine.charCodeAt(nextPos);
      if (after !== 32 && after !== 9 && after !== 44 && after !== 10 && after !== 13) {
        malformed = true;
      }
    }

    const suffix = extinfLine.slice(suffixStart, eqQuote);
    switch (suffix) {
      case "channel-id":
        if (channelIdRaw === null) channelIdRaw = value;
        break;
      case "stream-id":
        if (streamIdRaw === null) streamIdRaw = value;
        break;
      case "stream-order":
        if (streamOrderRaw === null) streamOrderRaw = value;
        break;
      case "stream-count":
        if (streamCountRaw === null) streamCountRaw = value;
        break;
      case "channel-uuid":
        if (channelUuid === undefined) channelUuid = value || null;
        break;
      case "account":
        if (account === undefined) account = value || null;
        break;
      case "account-id":
        if (accountIdRaw === null) accountIdRaw = value;
        break;
      case "added":
        if (addedRaw === null) addedRaw = value;
        break;
      case "empty":
        if (emptyRaw === null) emptyRaw = value;
        break;
      case "stream-name":
        if (streamName === undefined) streamName = value || null;
        break;
      case "server":
        if (server === undefined) server = value || null;
        break;
      case "channel-streams":
        if (channelStreamsRaw === null) channelStreamsRaw = value;
        break;
    }

    pos = extinfLine.indexOf(DISPATCHARR_ATTR_PREFIX, nextPos);
  }

  if (malformed || channelIdRaw === null || streamIdRaw === null) {
    return parseDispatcharrIdsFallback(extinfLine);
  }
  const channelId = parseStrictInt(channelIdRaw);
  const streamId = parseStrictInt(streamIdRaw);
  if (channelId === null || streamId === null) {
    return parseDispatcharrIdsFallback(extinfLine);
  }

  return {
    channelId,
    streamId,
    streamOrder: parseStrictInt(streamOrderRaw) ?? 0,
    streamCount: parseStrictInt(streamCountRaw) ?? 1,
    channelUuid: channelUuid ?? null,
    account: account ?? null,
    accountId: parseStrictInt(accountIdRaw),
    added: addedRaw === "1",
    empty: emptyRaw === "1",
    streamName: streamName ?? null,
    server: server ?? null,
    channelStreams: channelStreamsRaw !== null ? parseChannelStreamsList(channelStreamsRaw) : null,
  };
}

/** Where writes for the loaded Dispatcharr source go, or null. */
export function dispatcharrTarget(preview: PlaylistPreview | null): DispatcharrTarget | null {
  const sourceIdentity = preview?.source_identity;
  const connection = preview?.dispatcharr_connection;
  return sourceIdentity && connection ? { sourceIdentity, connection } : null;
}

/** A native Dispatcharr source: the backend records its connection. */
export function isDispatcharrPreview(preview: PlaylistPreview | null): boolean {
  return Boolean(preview?.dispatcharr_connection);
}

export interface DispatcharrStreamEntry {
  ref: DispatcharrStreamRef;
  result: ChannelResult;
  /** Failed while its whole provider account was down: says nothing about
   *  the stream, so it counts as untested. */
  providerDown: boolean;
}

/** A provider account whose scanned streams nearly all failed the same way. */
export interface DownAccount {
  accountId: number;
  account: string;
  failed: number;
  scanned: number;
  /** The shared failure for display, e.g. "HTTP 502" or "timeouts". */
  error: string;
}

export interface DispatcharrChannelView {
  channelId: number;
  /** Channel name without the "[n/m] stream" suffix of multi-stream rows. */
  name: string;
  group: string;
  /** Streams in the channel's current failover order in Dispatcharr. */
  streams: DispatcharrStreamEntry[];
  /** Dispatcharr's complete stream order, including streams with no row.
   *  Writes compare against and preserve it. */
  order: number[];
  /** The primary stream's result: what viewers get. */
  primary: ChannelResult;
  alive: number;
  /** Dead streams exclude those of down provider accounts. */
  primaryDead: boolean;
  hasDead: boolean;
  allDead: boolean;
  /** The primary failed because its provider account is down. */
  primaryProviderDown: boolean;
  /** Scanned, and not one stream works (dead, or its provider is down), or
   *  the channel has no streams at all. */
  noWorking: boolean;
  /** No playable stream: shown through its placeholder row. */
  empty: boolean;
}

export interface DispatcharrView {
  channels: DispatcharrChannelView[];
  /** One result per channel (its primary), in load order. */
  primaries: ChannelResult[];
  byChannelId: Map<number, DispatcharrChannelView>;
  byPrimaryIndex: Map<number, DispatcharrChannelView>;
  /** Channel of every loaded stream row by result index, including rows
   *  unlinked this session, so a selection can follow its channel. */
  byStreamIndex: Map<number, DispatcharrChannelView>;
  downAccounts: DownAccount[];
}

/** Stream orders written to Dispatcharr this session, keyed by channel id.
 *  They override the order embedded in the loaded rows. */
export type DispatcharrOrders = Record<number, number[]>;

// Primary lookup by ChannelResult object identity (GC-managed, no size limit),
// backed by a string cache with bounded FIFO eviction instead of a >50k clear() cliff.
const resultRefCache = new WeakMap<
  Pick<ChannelResult, "extinf_line">,
  DispatcharrStreamRef | null
>();
const EXTINF_REF_CACHE_LIMIT = 200_000;
const EXTINF_REF_CACHE_EVICT = 25_000;
const extinfRefCache = new Map<string, DispatcharrStreamRef | null>();

export function cachedDispatcharrIds(extinfLine: string): DispatcharrStreamRef | null {
  let ref = extinfRefCache.get(extinfLine);
  if (ref === undefined) {
    ref = parseDispatcharrIds(extinfLine);
    if (extinfRefCache.size >= EXTINF_REF_CACHE_LIMIT) {
      let evicted = 0;
      for (const key of extinfRefCache.keys()) {
        extinfRefCache.delete(key);
        evicted += 1;
        if (evicted >= EXTINF_REF_CACHE_EVICT) break;
      }
    }
    extinfRefCache.set(extinfLine, ref);
  }
  return ref;
}

export function cachedDispatcharrIdsForResult(
  result: Pick<ChannelResult, "extinf_line">,
): DispatcharrStreamRef | null {
  const cached = resultRefCache.get(result);
  if (cached !== undefined) return cached;
  const ref = cachedDispatcharrIds(result.extinf_line);
  resultRefCache.set(result, ref);
  return ref;
}

/** The stand-in row of a channel with no streams: selectable (Find streams),
 *  never played. */
export function isDispatcharrPlaceholder(result: Pick<ChannelResult, "extinf_line">): boolean {
  return cachedDispatcharrIdsForResult(result)?.empty === true;
}

export function dispatcharrStreamName(entry: DispatcharrStreamEntry): string {
  return entry.ref.streamName ?? entry.result.name;
}

export function isDeadStatus(status: ChannelResult["status"]): boolean {
  return status === "dead";
}

export function isUntestedStatus(status: ChannelResult["status"]): boolean {
  return status === "pending" || status === "checking";
}

const STATUS_LABELS = {
  alive: "dispatcharr.streamStatus.alive",
  dead: "dispatcharr.streamStatus.dead",
  pending: "dispatcharr.streamStatus.pending",
  checking: "dispatcharr.streamStatus.checking",
  drm: "dispatcharr.streamStatus.drm",
  placeholder: "dispatcharr.streamStatus.placeholder",
  geoblocked: "dispatcharr.streamStatus.geoblocked",
  geoblocked_confirmed: "dispatcharr.streamStatus.geoblockedConfirmed",
  geoblocked_unconfirmed: "dispatcharr.streamStatus.geoblockedUnconfirmed",
} as const satisfies Record<ChannelStatus, MessageKey>;

/** A stream's raw status for display. */
export function dispatcharrStatusLabel(status: ChannelStatus): string {
  return t(STATUS_LABELS[status]);
}

/** Fewest scanned streams before an account can count as down. */
const DOWN_ACCOUNT_MIN_STREAMS = 5;
/** Share of scanned streams that failed, and share of failures with the
 *  same cause, for an account to count as down. */
const DOWN_ACCOUNT_FAILED_SHARE = 0.9;
const DOWN_ACCOUNT_SAME_CAUSE_SHARE = 0.8;

const HTTP_STATUS_RE = /\bHTTP (\d{3})\b/;
const TIMEOUT_RE = /timed out|timeout/i;
const CONNECTION_ERROR_RE = /error sending request|connect|refused|dns|resolve/i;

/** A failure's cause at the level a whole provider fails with. */
export function failureCause(result: ChannelResult): string | null {
  const errReason = result.error_reason;
  const errMessage = result.error_message;
  if (!errReason && !errMessage) return null;
  const reason =
    errReason && errMessage ? `${errReason} ${errMessage}` : errReason || errMessage || "";
  const http = HTTP_STATUS_RE.exec(reason);
  if (http) return `HTTP ${http[1]}`;
  if (TIMEOUT_RE.test(reason)) return "timeouts";
  if (CONNECTION_ERROR_RE.test(reason)) {
    return "connection errors";
  }
  return null;
}

/** A `failureCause` for display; HTTP codes read the same in every language. */
function describeFailureCause(cause: string): string {
  if (cause === "timeouts") return t("dispatcharr.failureCause.timeouts");
  if (cause === "connection errors") return t("dispatcharr.failureCause.connectionErrors");
  return cause;
}

interface AccountHealthTracker {
  accountId: number;
  account: string | null;
  scanned: number;
  failed: number;
  causes: Map<string, number>;
  /** Channel slots that contain at least one stream from this account. */
  channelSlots: number[];
}

function evaluateDownAccounts(trackers: Map<number, AccountHealthTracker>): {
  downAccounts: DownAccount[];
  downIds: Set<number>;
} {
  const downAccounts: DownAccount[] = [];
  const downIds = new Set<number>();

  for (const tracker of trackers.values()) {
    if (
      tracker.scanned < DOWN_ACCOUNT_MIN_STREAMS ||
      tracker.failed < tracker.scanned * DOWN_ACCOUNT_FAILED_SHARE
    ) {
      continue;
    }
    let bestCause = "";
    let bestCount = 0;
    for (const [cause, count] of tracker.causes) {
      if (count > bestCount) {
        bestCause = cause;
        bestCount = count;
      }
    }
    if (bestCount < tracker.failed * DOWN_ACCOUNT_SAME_CAUSE_SHARE) continue;
    downIds.add(tracker.accountId);
    downAccounts.push({
      accountId: tracker.accountId,
      account: tracker.account ?? t("dispatcharr.accountFallback", { id: tracker.accountId }),
      failed: tracker.failed,
      scanned: tracker.scanned,
      error: describeFailureCause(bestCause),
    });
  }

  return { downAccounts, downIds };
}

/** Accounts whose scanned streams nearly all failed with one cause: the
 *  provider is down, not each stream. */
export function findDownAccounts(entries: DispatcharrStreamEntry[]): DownAccount[] {
  const trackers = new Map<number, AccountHealthTracker>();
  // A stream linked to several channels is still one provider stream.
  const seen = new Set<number>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const accountId = entry.ref.accountId;
    if (accountId === null || seen.has(entry.ref.streamId)) continue;
    seen.add(entry.ref.streamId);

    let tracker = trackers.get(accountId);
    if (!tracker) {
      tracker = {
        accountId,
        account: entry.ref.account,
        scanned: 0,
        failed: 0,
        causes: new Map(),
        channelSlots: [],
      };
      trackers.set(accountId, tracker);
    }

    const status = entry.result.status;
    if (!isUntestedStatus(status)) {
      tracker.scanned += 1;
      if (isDeadStatus(status)) {
        tracker.failed += 1;
        const cause = failureCause(entry.result);
        if (cause) {
          tracker.causes.set(cause, (tracker.causes.get(cause) ?? 0) + 1);
        }
      }
    }
  }

  return evaluateDownAccounts(trackers).downAccounts;
}

/** A reopened export titles each row "Channel [n/m] Stream" (see
 *  `dispatcharrChannelRows`). Strip that suffix only when it matches the
 *  row's own position and stream name, so a real name that merely looks like
 *  one stays whole. */
function exportedChannelName(name: string, ref: DispatcharrStreamRef): string {
  const marker = ` [${ref.streamOrder + 1}/${ref.streamCount}] `;
  if (ref.streamName !== null) {
    const suffix = `${marker}${ref.streamName}`;
    return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
  }
  // Without a stream name the export repeats the channel's: "X [n/m] X".
  const channelName = name.slice(0, (name.length - marker.length) / 2);
  return name === `${channelName}${marker}${channelName}` ? channelName : name;
}

/**
 * Immutable Map-compatible view over a shared static key->slot index and the
 * current snapshot's `channels` array. Constructing a fresh view on a scan
 * flush is O(1) instead of cloning 50k+ Map entries.
 */
class ChannelSlotMap extends Map<number, DispatcharrChannelView> {
  private readonly keyToSlot: Map<number, number>;
  private readonly channels: readonly DispatcharrChannelView[];

  constructor(keyToSlot: Map<number, number>, channels: readonly DispatcharrChannelView[]) {
    super();
    this.keyToSlot = keyToSlot;
    this.channels = channels;
  }

  override get size(): number {
    return this.keyToSlot.size;
  }

  override get(key: number): DispatcharrChannelView | undefined {
    const slot = this.keyToSlot.get(key);
    return slot === undefined ? undefined : this.channels[slot];
  }

  override has(key: number): boolean {
    return this.keyToSlot.has(key);
  }

  override keys(): MapIterator<number> {
    return this.keyToSlot.keys();
  }

  override *values(): MapIterator<DispatcharrChannelView> {
    for (const slot of this.keyToSlot.values()) {
      yield this.channels[slot];
    }
  }

  override *entries(): MapIterator<[number, DispatcharrChannelView]> {
    for (const [key, slot] of this.keyToSlot) {
      yield [key, this.channels[slot]];
    }
  }

  override [Symbol.iterator](): MapIterator<[number, DispatcharrChannelView]> {
    return this.entries();
  }

  override forEach(
    callbackfn: (
      value: DispatcharrChannelView,
      key: number,
      map: Map<number, DispatcharrChannelView>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, slot] of this.keyToSlot) {
      callbackfn.call(thisArg, this.channels[slot], key, this);
    }
  }
}

function summarizeChannelStreams(
  channelId: number,
  name: string,
  group: string,
  order: number[],
  streams: DispatcharrStreamEntry[],
): DispatcharrChannelView {
  let alive = 0;
  let dead = 0;
  let hasAlive = false;
  let hasUntested = false;
  for (let i = 0; i < streams.length; i += 1) {
    const entry = streams[i];
    const status = entry.result.status;
    if (status === "alive") {
      alive += 1;
      hasAlive = true;
    } else if (isUntestedStatus(status)) {
      hasUntested = true;
    } else if (isDeadStatus(status) && !entry.providerDown) {
      dead += 1;
    }
  }
  const first = streams[0];
  return {
    channelId,
    name,
    group,
    streams,
    order,
    primary: first.result,
    alive,
    primaryDead: isDeadStatus(first.result.status) && !first.providerDown,
    hasDead: dead > 0,
    allDead: dead === streams.length,
    primaryProviderDown: first.providerDown,
    noWorking: !hasAlive && !hasUntested,
    empty: false,
  };
}

interface IncrementalViewCache {
  results: ResultList;
  isChunked: boolean;
  uniform256Chunks: boolean;
  totalCount: number;
  orders: DispatcharrOrders;
  view: DispatcharrView | null;
  channelIdToSlot: Map<number, number>;
  primaryIndexToSlot: Map<number, number>;
  streamIndexToSlot: Map<number, number>;
  posToChannelSlot: Int32Array;
  slotStreamPositions: number[][];
  slotPlaceholderPos: Int32Array;
  posIsAccountRep: Uint8Array;
  /** Full JS safe integer account IDs (Float64Array avoids signed 32-bit overflow). */
  posAccountId: Float64Array;
  /** 0 = untested, 1 = scanned non-dead, 2 = scanned dead. */
  posAccountState: Uint8Array;
  posFailureCause: Array<string | null>;
  accountTrackers: Map<number, AccountHealthTracker>;
  downIds: Set<number>;
}

function readResultAtPos(
  results: ResultList,
  isChunked: boolean,
  uniform256Chunks: boolean,
  pos: number,
): ChannelResult {
  if (!isChunked) {
    return (results as readonly ChannelResult[])[pos];
  }
  const chunks = results as ResultChunks;
  if (uniform256Chunks) {
    return chunks[pos >> RESULT_CHUNK_SHIFT][pos & RESULT_CHUNK_MASK];
  }
  return chunks[0][pos];
}

function buildViewWithCache(
  results: ResultList,
  orders: DispatcharrOrders,
): IncrementalViewCache | null {
  const chunked = isResultChunks(results);
  let n = 0;
  let uniform256Chunks = false;
  let firstResult: ChannelResult | null = null;

  if (chunked) {
    uniform256Chunks = true;
    for (let c = 0; c < results.length; c += 1) {
      const chunkLen = results[c].length;
      if (firstResult === null && chunkLen > 0) firstResult = results[c][0];
      if (c < results.length - 1 && chunkLen !== RESULT_CHUNK_SIZE) {
        uniform256Chunks = false;
      }
      n += chunkLen;
    }
  } else {
    n = results.length;
    firstResult = n > 0 ? results[0] : null;
  }

  const firstRef = firstResult ? cachedDispatcharrIdsForResult(firstResult) : null;
  if (!firstRef || !firstResult) return null;

  const playlist = firstResult.playlist;
  const server = firstRef.server;

  interface TempChannel {
    name: string;
    group: string;
    entries: Array<{ pos: number; ref: DispatcharrStreamRef; result: ChannelResult }>;
    placeholder?: { pos: number; ref: DispatcharrStreamRef; result: ChannelResult };
  }

  const byChannel = new Map<number, TempChannel>();
  const addResult = (pos: number, result: ChannelResult): boolean => {
    const ref = pos === 0 ? firstRef : cachedDispatcharrIdsForResult(result);
    // Channel-first mode needs one pure Dispatcharr source: a mixed playlist
    // (a folder, or an export merged with other rows) stays a plain table,
    // and channel ids are only unique within one server.
    if (!ref || result.playlist !== playlist || ref.server !== server) return false;

    let channel = byChannel.get(ref.channelId);
    if (!channel) {
      channel = {
        name: exportedChannelName(result.name, ref),
        group: result.group,
        entries: [],
      };
      byChannel.set(ref.channelId, channel);
    }

    if (ref.empty) {
      channel.placeholder = { pos, ref, result };
    } else {
      let duplicate = false;
      for (let j = 0; j < channel.entries.length; j += 1) {
        if (channel.entries[j].ref.streamId === ref.streamId) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) {
        channel.entries.push({ pos, ref, result });
      }
    }
    return true;
  };

  if (chunked) {
    let pos = 0;
    for (let c = 0; c < results.length; c += 1) {
      const chunk = results[c];
      for (let i = 0; i < chunk.length; i += 1) {
        if (!addResult(pos, chunk[i])) return null;
        pos += 1;
      }
    }
  } else {
    for (let pos = 0; pos < n; pos += 1) {
      if (!addResult(pos, results[pos])) return null;
    }
  }
  if (byChannel.size === 0) return null;

  // Build incremental account trackers in byChannel insertion order (matches findDownAccounts).
  const posIsAccountRep = new Uint8Array(n);
  const posAccountId = new Float64Array(n).fill(Number.NaN);
  const posAccountState = new Uint8Array(n);
  const posFailureCause = new Array<string | null>(n).fill(null);
  const accountTrackers = new Map<number, AccountHealthTracker>();
  const seenStreamIds = new Set<number>();

  for (const channel of byChannel.values()) {
    const entries = channel.entries;
    for (let i = 0; i < entries.length; i += 1) {
      const { pos, ref, result } = entries[i];
      const accountId = ref.accountId;
      if (accountId === null || seenStreamIds.has(ref.streamId)) continue;
      seenStreamIds.add(ref.streamId);
      posIsAccountRep[pos] = 1;
      posAccountId[pos] = accountId;

      let tracker = accountTrackers.get(accountId);
      if (!tracker) {
        tracker = {
          accountId,
          account: ref.account,
          scanned: 0,
          failed: 0,
          causes: new Map(),
          channelSlots: [],
        };
        accountTrackers.set(accountId, tracker);
      }

      const status = result.status;
      if (!isUntestedStatus(status)) {
        tracker.scanned += 1;
        if (isDeadStatus(status)) {
          tracker.failed += 1;
          posAccountState[pos] = 2;
          const cause = failureCause(result);
          posFailureCause[pos] = cause;
          if (cause) {
            tracker.causes.set(cause, (tracker.causes.get(cause) ?? 0) + 1);
          }
        } else {
          posAccountState[pos] = 1;
        }
      }
    }
  }

  const { downAccounts, downIds } = evaluateDownAccounts(accountTrackers);

  const channels: DispatcharrChannelView[] = [];
  const primaries: ChannelResult[] = [];
  const channelIdToSlot = new Map<number, number>();
  const primaryIndexToSlot = new Map<number, number>();
  const streamIndexToSlot = new Map<number, number>();
  const posToChannelSlot = new Int32Array(n).fill(-1);
  const slotStreamPositions: number[][] = [];
  const slotPlaceholderPositions: number[] = [];

  for (const [channelId, channel] of byChannel) {
    const entries = channel.entries;
    const loaded =
      entries.length <= 1
        ? entries
        : entries.slice().sort((a, b) => a.ref.streamOrder - b.ref.streamOrder);
    const customOrder = orders[channelId];
    const order =
      customOrder ??
      loaded[0]?.ref.channelStreams ??
      channel.placeholder?.ref.channelStreams ??
      loaded.map((entry) => entry.ref.streamId);

    // Order visible streams according to `order`. Fast-path when `order` already
    // matches `loaded` (no Map allocation in the common unmodified case).
    let orderedEntries: Array<{ pos: number; ref: DispatcharrStreamRef; result: ChannelResult }>;
    if (
      order.length === loaded.length &&
      loaded.every((entry, idx) => entry.ref.streamId === order[idx])
    ) {
      orderedEntries = loaded;
    } else if (loaded.length <= 4) {
      orderedEntries = [];
      for (let i = 0; i < order.length; i += 1) {
        const sid = order[i];
        for (let j = 0; j < entries.length; j += 1) {
          if (entries[j].ref.streamId === sid) {
            orderedEntries.push(entries[j]);
            break;
          }
        }
      }
    } else {
      const byStream = new Map<
        number,
        { pos: number; ref: DispatcharrStreamRef; result: ChannelResult }
      >();
      for (let j = 0; j < entries.length; j += 1) {
        byStream.set(entries[j].ref.streamId, entries[j]);
      }
      orderedEntries = [];
      for (let i = 0; i < order.length; i += 1) {
        const match = byStream.get(order[i]);
        if (match) orderedEntries.push(match);
      }
    }

    if (orderedEntries.length === 0) {
      if (!channel.placeholder) continue;
      const slot = channels.length;
      const view: DispatcharrChannelView = {
        channelId,
        name: channel.name,
        group: channel.group,
        streams: [],
        order,
        primary: channel.placeholder.result,
        alive: 0,
        primaryDead: false,
        hasDead: false,
        allDead: false,
        primaryProviderDown: false,
        noWorking: true,
        empty: true,
      };
      channels.push(view);
      primaries.push(view.primary);
      channelIdToSlot.set(channelId, slot);
      primaryIndexToSlot.set(view.primary.index, slot);
      streamIndexToSlot.set(channel.placeholder.result.index, slot);
      posToChannelSlot[channel.placeholder.pos] = slot;
      for (let i = 0; i < entries.length; i += 1) {
        streamIndexToSlot.set(entries[i].result.index, slot);
      }
      slotStreamPositions.push([]);
      slotPlaceholderPositions.push(channel.placeholder.pos);
      continue;
    }

    const slot = channels.length;
    const streams = new Array<DispatcharrStreamEntry>(orderedEntries.length);
    const streamPositions = new Array<number>(orderedEntries.length);
    const accountsAddedForSlot = orderedEntries.length > 1 ? new Set<number>() : null;

    for (let i = 0; i < orderedEntries.length; i += 1) {
      const item = orderedEntries[i];
      const accountId = item.ref.accountId;
      const providerDown =
        isDeadStatus(item.result.status) && accountId !== null && downIds.has(accountId);
      streams[i] = { ref: item.ref, result: item.result, providerDown };
      streamPositions[i] = item.pos;
      posToChannelSlot[item.pos] = slot;
      if (accountId !== null) {
        const tracker = accountTrackers.get(accountId);
        if (tracker) {
          if (accountsAddedForSlot === null || !accountsAddedForSlot.has(accountId)) {
            accountsAddedForSlot?.add(accountId);
            tracker.channelSlots.push(slot);
          }
        }
      }
    }

    const view = summarizeChannelStreams(channelId, channel.name, channel.group, order, streams);
    channels.push(view);
    primaries.push(view.primary);
    channelIdToSlot.set(channelId, slot);
    primaryIndexToSlot.set(view.primary.index, slot);
    for (let i = 0; i < entries.length; i += 1) {
      streamIndexToSlot.set(entries[i].result.index, slot);
    }
    if (channel.placeholder) {
      streamIndexToSlot.set(channel.placeholder.result.index, slot);
    }
    slotStreamPositions.push(streamPositions);
    slotPlaceholderPositions.push(channel.placeholder?.pos ?? -1);
  }

  const view: DispatcharrView = {
    channels,
    primaries,
    byChannelId: new ChannelSlotMap(channelIdToSlot, channels),
    byPrimaryIndex: new ChannelSlotMap(primaryIndexToSlot, channels),
    byStreamIndex: new ChannelSlotMap(streamIndexToSlot, channels),
    downAccounts,
  };

  return {
    results,
    isChunked: chunked,
    uniform256Chunks: chunked && (uniform256Chunks || results.length <= 1),
    totalCount: n,
    orders,
    view,
    channelIdToSlot,
    primaryIndexToSlot,
    streamIndexToSlot,
    posToChannelSlot,
    slotStreamPositions,
    slotPlaceholderPos: Int32Array.from(slotPlaceholderPositions),
    posIsAccountRep,
    posAccountId,
    posAccountState,
    posFailureCause,
    accountTrackers,
    downIds,
  };
}

function hasOwnKeys(obj: object): boolean {
  for (const _ in obj) return true;
  return false;
}

function sameOrdersObject(a: DispatcharrOrders, b: DispatcharrOrders): boolean {
  return a === b || (!hasOwnKeys(a) && !hasOwnKeys(b));
}

function tryUpdateViewIncrementally(
  cache: IncrementalViewCache,
  results: ResultList,
  orders: DispatcharrOrders,
): DispatcharrView | null {
  const prevView = cache.view;
  const nextIsChunked = isResultChunks(results);
  if (!prevView || !sameOrdersObject(cache.orders, orders) || cache.isChunked !== nextIsChunked) {
    return null;
  }

  const n = cache.totalCount;
  const maxChangedForIncremental = Math.max(256, n >> 2);
  const changedPositions: number[] = [];

  if (nextIsChunked) {
    if (!cache.uniform256Chunks) return null;
    const prevChunks = cache.results as ResultChunks;
    const nextChunks = results as ResultChunks;
    if (prevChunks.length !== nextChunks.length) return null;
    let offset = 0;
    for (let c = 0; c < nextChunks.length; c += 1) {
      const prevChunk = prevChunks[c];
      const nextChunk = nextChunks[c];
      if (prevChunk.length !== nextChunk.length) return null;
      // Skip all 256 unchanged rows in O(1) via chunk reference equality.
      if (prevChunk === nextChunk) {
        offset += nextChunk.length;
        continue;
      }
      for (let i = 0; i < nextChunk.length; i += 1) {
        if (nextChunk[i] !== prevChunk[i]) {
          changedPositions.push(offset + i);
          if (changedPositions.length > maxChangedForIncremental) {
            return null;
          }
        }
      }
      offset += nextChunk.length;
    }
    if (offset !== n) return null;
  } else {
    const prevFlat = cache.results as readonly ChannelResult[];
    const nextFlat = results as readonly ChannelResult[];
    if (prevFlat.length !== nextFlat.length) return null;
    for (let i = 0; i < n; i += 1) {
      if (nextFlat[i] !== prevFlat[i]) {
        changedPositions.push(i);
        if (changedPositions.length > maxChangedForIncremental) {
          return null;
        }
      }
    }
  }

  if (changedPositions.length === 0) {
    cache.results = results;
    cache.orders = orders;
    return prevView;
  }

  // Verify no structural fields (extinf_line, playlist, group, name, index) changed.
  for (let i = 0; i < changedPositions.length; i += 1) {
    const pos = changedPositions[i];
    const prev = readResultAtPos(cache.results, cache.isChunked, cache.uniform256Chunks, pos);
    const next = readResultAtPos(results, nextIsChunked, cache.uniform256Chunks, pos);
    if (
      prev.extinf_line !== next.extinf_line ||
      prev.playlist !== next.playlist ||
      prev.group !== next.group ||
      prev.name !== next.name ||
      prev.index !== next.index
    ) {
      return null;
    }
  }

  // Update incremental account health tallies for changed representative streams.
  const { posIsAccountRep, posAccountId, posAccountState, posFailureCause, accountTrackers } =
    cache;
  let accountStatsChanged = false;
  for (let i = 0; i < changedPositions.length; i += 1) {
    const pos = changedPositions[i];
    if (posIsAccountRep[pos] === 0) continue;

    const tracker = accountTrackers.get(posAccountId[pos]);
    if (!tracker) continue;

    const oldState = posAccountState[pos];
    const oldCause = posFailureCause[pos];
    const nextResult = readResultAtPos(results, nextIsChunked, cache.uniform256Chunks, pos);
    const nextStatus = nextResult.status;
    const newState = isUntestedStatus(nextStatus) ? 0 : isDeadStatus(nextStatus) ? 2 : 1;
    const newCause = newState === 2 ? failureCause(nextResult) : null;

    if (oldState === newState && oldCause === newCause) continue;
    accountStatsChanged = true;

    if (oldState !== 0) {
      tracker.scanned -= 1;
      if (oldState === 2) {
        tracker.failed -= 1;
        if (oldCause) {
          const prevCount = tracker.causes.get(oldCause) ?? 0;
          if (prevCount <= 1) tracker.causes.delete(oldCause);
          else tracker.causes.set(oldCause, prevCount - 1);
        }
      }
    }
    if (newState !== 0) {
      tracker.scanned += 1;
      if (newState === 2) {
        tracker.failed += 1;
        if (newCause) {
          tracker.causes.set(newCause, (tracker.causes.get(newCause) ?? 0) + 1);
        }
      }
    }

    posAccountState[pos] = newState;
    posFailureCause[pos] = newCause;
  }

  let downAccounts = prevView.downAccounts;
  let downIds = cache.downIds;
  const dirtySlots = new Set<number>();

  if (accountStatsChanged) {
    const evaluated = evaluateDownAccounts(accountTrackers);
    downAccounts = evaluated.downAccounts;
    const nextDownIds = evaluated.downIds;

    // If any account flipped between healthy and down, mark all channels on it dirty.
    for (const id of cache.downIds) {
      if (!nextDownIds.has(id)) {
        const slots = accountTrackers.get(id)?.channelSlots;
        if (slots) {
          for (let i = 0; i < slots.length; i += 1) dirtySlots.add(slots[i]);
        }
      }
    }
    for (const id of nextDownIds) {
      if (!cache.downIds.has(id)) {
        const slots = accountTrackers.get(id)?.channelSlots;
        if (slots) {
          for (let i = 0; i < slots.length; i += 1) dirtySlots.add(slots[i]);
        }
      }
    }
    downIds = nextDownIds;
  }

  const posToChannelSlot = cache.posToChannelSlot;
  for (let i = 0; i < changedPositions.length; i += 1) {
    const slot = posToChannelSlot[changedPositions[i]];
    if (slot >= 0) {
      dirtySlots.add(slot);
    }
  }

  const nextChannels = prevView.channels.slice();
  const nextPrimaries = prevView.primaries.slice();
  const slotStreamPositions = cache.slotStreamPositions;
  const slotPlaceholderPos = cache.slotPlaceholderPos;

  for (const slot of dirtySlots) {
    const prevChannel = prevView.channels[slot];
    if (prevChannel.empty) {
      const placeholderPos = slotPlaceholderPos[slot];
      const nextPrimary =
        placeholderPos >= 0
          ? readResultAtPos(results, nextIsChunked, cache.uniform256Chunks, placeholderPos)
          : prevChannel.primary;
      const updated: DispatcharrChannelView = { ...prevChannel, primary: nextPrimary };
      nextChannels[slot] = updated;
      nextPrimaries[slot] = nextPrimary;
      continue;
    }

    const streamPositions = slotStreamPositions[slot];
    const prevStreams = prevChannel.streams;
    const nextStreams = new Array<DispatcharrStreamEntry>(streamPositions.length);
    for (let i = 0; i < streamPositions.length; i += 1) {
      const pos = streamPositions[i];
      const ref = prevStreams[i].ref;
      const res = readResultAtPos(results, nextIsChunked, cache.uniform256Chunks, pos);
      const providerDown =
        isDeadStatus(res.status) && ref.accountId !== null && downIds.has(ref.accountId);
      nextStreams[i] =
        prevStreams[i].result === res && prevStreams[i].providerDown === providerDown
          ? prevStreams[i]
          : { ref, result: res, providerDown };
    }

    const updated = summarizeChannelStreams(
      prevChannel.channelId,
      prevChannel.name,
      prevChannel.group,
      prevChannel.order,
      nextStreams,
    );
    nextChannels[slot] = updated;
    nextPrimaries[slot] = updated.primary;
  }

  const nextView: DispatcharrView = {
    channels: nextChannels,
    primaries: nextPrimaries,
    byChannelId: new ChannelSlotMap(cache.channelIdToSlot, nextChannels),
    byPrimaryIndex: new ChannelSlotMap(cache.primaryIndexToSlot, nextChannels),
    byStreamIndex: new ChannelSlotMap(cache.streamIndexToSlot, nextChannels),
    downAccounts,
  };

  cache.results = results;
  cache.orders = orders;
  cache.view = nextView;
  cache.downIds = downIds;
  return nextView;
}

// Single-entry memo: the table, toolbar, and stats bar all read the same view,
// and scans replace the resultChunks array on every flush.
let viewCache: IncrementalViewCache | null = null;
let nullViewKey: { results: ResultList; orders: DispatcharrOrders } | null = null;

/** Channel-first view of a Dispatcharr source, or null for other sources. */
export function getDispatcharrView(
  results: ResultList,
  orders: DispatcharrOrders,
): DispatcharrView | null {
  if (viewCache && viewCache.results === results && sameOrdersObject(viewCache.orders, orders)) {
    return viewCache.view;
  }
  if (
    nullViewKey &&
    nullViewKey.results === results &&
    sameOrdersObject(nullViewKey.orders, orders)
  ) {
    return null;
  }

  if (viewCache) {
    const updated = tryUpdateViewIncrementally(viewCache, results, orders);
    if (updated !== null) {
      nullViewKey = null;
      return updated;
    }
  }

  const rebuilt = buildViewWithCache(results, orders);
  if (rebuilt) {
    viewCache = rebuilt;
    nullViewKey = null;
    return rebuilt.view;
  }

  viewCache = null;
  nullViewKey = { results, orders };
  return null;
}

/** Channel-level status filters, only offered for Dispatcharr sources. Keys
 *  are filter values; labels are translated once, at module load. */
export const DISPATCHARR_STATUS_FILTERS = {
  primary_dead: t("dispatcharr.statusFilters.primaryDead"),
  has_dead: t("dispatcharr.statusFilters.hasDead"),
  all_dead: t("dispatcharr.statusFilters.allDead"),
};

export type DispatcharrStatusFilter = keyof typeof DISPATCHARR_STATUS_FILTERS;

export function isDispatcharrStatusFilter(value: string): value is DispatcharrStatusFilter {
  return value in DISPATCHARR_STATUS_FILTERS;
}

export function matchesDispatcharrStatus(
  channel: DispatcharrChannelView,
  filter: DispatcharrStatusFilter,
): boolean {
  switch (filter) {
    case "primary_dead":
      return channel.primaryDead;
    case "has_dead":
      return channel.hasDead;
    case "all_dead":
      return channel.allDead;
  }
}

/** The stream Dispatcharr plays a channel's catch-up from: the first in
 *  failover order that advertises an archive. */
export function channelArchiveStream(channel: DispatcharrChannelView): ChannelResult | null {
  for (let i = 0; i < channel.streams.length; i += 1) {
    if (hasArchive(channel.streams[i].result)) {
      return channel.streams[i].result;
    }
  }
  return null;
}

/** What a selection's catch-up acts on. A whole selected channel (its primary
 *  with every stream selected) uses its catch-up stream; a stream is itself. */
export function selectedArchiveStream(
  result: ChannelResult,
  view: DispatcharrView | null,
  selectedIndices: number[],
): ChannelResult {
  const channel = view?.byPrimaryIndex.get(result.index);
  const archive = channel && channelArchiveStream(channel);
  return archive && selectedIndices.includes(archive.index) ? archive : result;
}

/** A stream's channel primary: what selecting the channel selects. */
export function channelPrimary(view: DispatcharrView | null, result: ChannelResult): ChannelResult {
  return view?.byStreamIndex.get(result.index)?.primary ?? result;
}

/** Status filters judged per channel: the Dispatcharr ones, and catch-up. */
export const DISPATCHARR_CHANNEL_FILTERS = [
  ...(Object.keys(DISPATCHARR_STATUS_FILTERS) as DispatcharrStatusFilter[]),
  "catchup",
  ...Object.keys(CATCHUP_VERDICT_FILTERS),
];

/** Whether a channel passes one of `DISPATCHARR_CHANNEL_FILTERS`. Catch-up
 *  is judged on the channel's catch-up stream, the one its badge shows. */
export function matchesDispatcharrChannel(
  channel: DispatcharrChannelView,
  statusFilter: string,
  archiveProbes?: ArchiveProbes,
): boolean {
  if (isDispatcharrStatusFilter(statusFilter)) {
    return matchesDispatcharrStatus(channel, statusFilter);
  }
  const archive = channelArchiveStream(channel);
  return (
    archive != null &&
    matchesStatusFilter(archive, statusFilter, undefined, undefined, archiveProbes)
  );
}

export type FixProposal =
  | { kind: "none" }
  | { kind: "all_dead" }
  /** `dead` and `lowQuality` count the streams unlinked or moved to the end. */
  | { kind: "change"; order: number[]; dead: number; lowQuality: number };

/** How Fix order ranks streams (Settings > Dispatcharr). */
export interface FixPreferences {
  /** Signals compared in order; a tie on one falls through to the next. */
  rankOrder: DispatcharrRankSignal[];
  deadStreams: "unlink" | "move_to_end";
  /** Streams flagged low bitrate or frozen follow the dead-streams policy. */
  lowQualityAsDead: boolean;
}

const RANK_SIGNALS: DispatcharrRankSignal[] = [
  "resolution",
  "frame_rate",
  "bitrate",
  "latency",
  "audio_bitrate",
  "codec",
];

export const DEFAULT_FIX_PREFERENCES: FixPreferences = {
  rankOrder: RANK_SIGNALS,
  deadStreams: "unlink",
  lowQualityAsDead: false,
};

/** Preferences from settings, with the rank order deduplicated and any
 *  missing signal appended, so an old or edited settings file still ranks
 *  on every signal. */
export function fixPreferencesFrom(
  settings: Pick<
    AppSettings,
    "dispatcharr_rank_order" | "dispatcharr_dead_streams" | "dispatcharr_low_quality_as_dead"
  >,
): FixPreferences {
  const chosen = (settings.dispatcharr_rank_order ?? []).filter((signal) =>
    RANK_SIGNALS.includes(signal),
  );
  const rankOrder = [...new Set([...chosen, ...RANK_SIGNALS])];
  return {
    rankOrder,
    deadStreams: settings.dispatcharr_dead_streams ?? "unlink",
    lowQualityAsDead: settings.dispatcharr_low_quality_as_dead ?? false,
  };
}

function kbps(bitrate: string | null): number {
  const value = Number.parseFloat(bitrate ?? "");
  return Number.isFinite(value) ? value : 0;
}

/** Higher is better for every signal. Bitrates and latency compare in steps
 *  (500 kbps, 32 kbps, 250 ms) so scan-to-scan noise does not reshuffle
 *  channels. Audio rounds to the nearest step: common rates are multiples of
 *  32 kbps, so a 95 kbps measurement still ties with 96. */
const SIGNAL_SCORE: Record<DispatcharrRankSignal, (result: ChannelResult) => number> = {
  resolution: (result) => result.height ?? 0,
  frame_rate: (result) => result.fps ?? 0,
  bitrate: (result) => Math.floor(kbps(result.video_bitrate) / 500),
  latency: (result) =>
    result.latency_ms == null ? -Number.MAX_SAFE_INTEGER : -Math.floor(result.latency_ms / 250),
  audio_bitrate: (result) => Math.round(kbps(result.audio_bitrate) / 32),
  codec: (result) => -(codecRank(result.codec) ?? Number.MAX_SAFE_INTEGER),
};

/** Working streams first, ranked by the preferred signals (remaining ties
 *  keep their order), then untested ones, then geoblocked, DRM, and
 *  placeholder. Dead streams leave the channel or move to the end, and so do
 *  low-quality ones when preferred, unless no other stream works. A channel
 *  whose streams are all dead is left alone. */
export function proposeFixOrder(
  channel: DispatcharrChannelView,
  preferences: FixPreferences = DEFAULT_FIX_PREFERENCES,
): FixProposal {
  if (channel.allDead) return { kind: "all_dead" };
  const alive: DispatcharrStreamEntry[] = [];
  const untested: DispatcharrStreamEntry[] = [];
  const other: DispatcharrStreamEntry[] = [];
  const lowQuality: DispatcharrStreamEntry[] = [];
  const dead: DispatcharrStreamEntry[] = [];
  for (const entry of channel.streams) {
    const { status, low_bitrate, frozen_video } = entry.result;
    if (status === "alive") {
      const demote = preferences.lowQualityAsDead && (low_bitrate || frozen_video);
      (demote ? lowQuality : alive).push(entry);
    } else if (isUntestedStatus(status) || entry.providerDown) {
      untested.push(entry);
    } else if (isDeadStatus(status)) {
      dead.push(entry);
    } else {
      other.push(entry);
    }
  }
  // A channel keeps its only working streams, however poor.
  if (alive.length === 0) alive.push(...lowQuality.splice(0));
  alive.sort((a, b) => {
    for (const signal of preferences.rankOrder) {
      const score = SIGNAL_SCORE[signal];
      const difference = score(b.result) - score(a.result);
      if (difference !== 0) return difference;
    }
    return 0;
  });
  const kept =
    preferences.deadStreams === "move_to_end" ? [...other, ...lowQuality, ...dead] : other;
  const order = [...alive, ...untested, ...kept].map((entry) => entry.ref.streamId);
  // Compared with hidden streams in place: one ahead of the working streams
  // is what Dispatcharr actually plays first.
  const proposed = withHiddenStreams(channel, order);
  if (
    proposed.length === channel.order.length &&
    proposed.every((id, i) => id === channel.order[i])
  ) {
    return { kind: "none" };
  }
  return { kind: "change", order, dead: dead.length, lowQuality: lowQuality.length };
}

/** The visible channels' primary results under the table filters. Standard
 *  status filters apply to the primary stream, channel-level ones to the
 *  whole channel. */
export function filterDispatcharrPrimaries(
  view: DispatcharrView,
  search: string,
  groupFilter: string,
  statusFilter: string,
  duplicateIndices?: Set<number>,
  separatePlaceholder?: boolean,
  archiveProbes?: ArchiveProbes,
): ChannelResult[] {
  if (!DISPATCHARR_CHANNEL_FILTERS.includes(statusFilter)) {
    return filterResultsShared(
      view.primaries,
      search,
      groupFilter,
      statusFilter,
      duplicateIndices,
      separatePlaceholder,
      archiveProbes,
    );
  }
  return filterResultsShared(
    view.primaries,
    search,
    groupFilter,
    "all",
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
  ).filter((primary) => {
    const channel = view.byPrimaryIndex.get(primary.index);
    return channel != null && matchesDispatcharrChannel(channel, statusFilter, archiveProbes);
  });
}

/** Selected row indices with each selected channel (its primary) standing
 *  for all of its streams, sorted. */
export function expandDispatcharrSelection(
  view: DispatcharrView | null,
  indices: Iterable<number>,
): number[] {
  const expanded = view
    ? new Set(
        Array.from(indices).flatMap((index) => {
          const channel = view.byPrimaryIndex.get(index);
          return channel ? channel.streams.map((entry) => entry.result.index) : [index];
        }),
      )
    : new Set(indices);
  return Array.from(expanded).sort((a, b) => a - b);
}

const PROXY_STREAM_PATH = /\/proxy\/(?:ts|hls)\/stream\//i;
const ENDPOINT_SEGMENTS = new Set(DISPATCHARR_ENDPOINTS.map(([marker]) => marker.slice(1, -1)));

function isProxyStreamUrl(url: string): boolean {
  try {
    return PROXY_STREAM_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Strict check that `url.slice(from)` is a single safe ASCII path segment
 *  (no '/', '?', '#', '\', '%', dot-segments, or control chars). */
function isSimpleProxyTail(url: string, from: number): boolean {
  const len = url.length;
  if (from === len) return true;
  if (
    (len - from === 1 && url.charCodeAt(from) === 46) ||
    (len - from === 2 && url.charCodeAt(from) === 46 && url.charCodeAt(from + 1) === 46)
  ) {
    return false;
  }
  for (let i = from; i < len; i += 1) {
    const c = url.charCodeAt(i);
    if (
      !(
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 45 ||
        c === 46 ||
        c === 95 ||
        c === 126
      )
    ) {
      return false;
    }
  }
  // A trailing endpoint marker takes precedence over the earlier /proxy/.
  return !ENDPOINT_SEGMENTS.has(url.slice(from).toLowerCase());
}

/** Same short, non-reversible key fingerprint the backend puts in source
 *  identities (first 12 hex digits of the key's SHA-256). */
export async function apiKeyFingerprint(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest).slice(0, 6), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The Dispatcharr server behind a plain M3U export, or null. Every channel
 *  must be a proxy URL of that one server: converting replaces the whole
 *  source, so a mixed playlist would lose its other channels. */
export function dispatcharrServerOfProxyPlaylist(preview: PlaylistPreview | null): string | null {
  if (!preview || preview.channels.length === 0 || isDispatcharrPreview(preview)) return null;
  const firstUrl = preview.channels[0].url;
  if (!isProxyStreamUrl(firstUrl)) return null;
  const server = normalizeDispatcharrServer(firstUrl);
  if (!server) return null;

  const tsPrefix = `${server}/proxy/ts/stream/`;
  const hlsPrefix = `${server}/proxy/hls/stream/`;
  const channels = preview.channels;

  for (let i = 1; i < channels.length; i += 1) {
    const url = channels[i].url;
    if (url.startsWith(tsPrefix) && isSimpleProxyTail(url, tsPrefix.length)) {
      continue;
    }
    if (url.startsWith(hlsPrefix) && isSimpleProxyTail(url, hlsPrefix.length)) {
      continue;
    }
    if (!isProxyStreamUrl(url) || normalizeDispatcharrServer(url) !== server) {
      return null;
    }
  }
  return server;
}

/** A full order for Dispatcharr from a new order of the visible streams:
 *  streams without a row keep their place at the end. */
export function withHiddenStreams(channel: DispatcharrChannelView, visible: number[]): number[] {
  const shown = new Set(channel.streams.map((entry) => entry.ref.streamId));
  return [...visible, ...channel.order.filter((id) => !shown.has(id))];
}

/** Rows a full scan should cover once streams were unlinked this session:
 *  only streams still in their channels. Null when nothing was unlinked. */
export function dispatcharrLinkedIndices(
  results: ResultList,
  orders: DispatcharrOrders,
): number[] | null {
  const view = getDispatcharrView(results, orders);
  if (!view) return null;
  // Streams linked from Find streams have no row in the source yet.
  const linked = view.channels.flatMap((channel) =>
    channel.streams.filter((entry) => !entry.ref.added).map((entry) => entry.result.index),
  );
  return linked.length < countResultList(results) ? linked.sort((a, b) => a - b) : null;
}

/** An EXTINF attribute value with quotes and backslashes escaped. */
function escapeAttribute(value: string): string {
  return value.replace(/[\\"]/g, "\\$&");
}

const setAttributeRegexCache = new Map<string, RegExp>();

function setAttribute(extinfLine: string, key: string, value: string): string {
  let pattern = setAttributeRegexCache.get(key);
  if (!pattern) {
    pattern = new RegExp(`(\\s${key}=)"(?:\\\\.|[^"\\\\])*"`);
    setAttributeRegexCache.set(key, pattern);
  }
  // A callback keeps "$1" or "$&" in the value literal.
  return extinfLine.replace(pattern, (_match, prefix: string) => `${prefix}"${value}"`);
}

/** A channel's streams as playlist rows in its current Dispatcharr order,
 *  with titles and order attributes rewritten to match (for export). */
export function dispatcharrChannelRows(channel: DispatcharrChannelView): ChannelResult[] {
  const count = channel.streams.length;
  const orderText = channel.order.join(",");
  const countText = `${count}`;
  return channel.streams.map((entry, position) => {
    const { result } = entry;
    const name =
      count > 1
        ? `${channel.name} [${position + 1}/${count}] ${dispatcharrStreamName(entry)}`
        : channel.name;
    let extinfLine = setAttribute(result.extinf_line, "x-dispatcharr-stream-order", `${position}`);
    extinfLine = setAttribute(extinfLine, "x-dispatcharr-stream-count", countText);
    extinfLine = setAttribute(extinfLine, "x-dispatcharr-channel-streams", orderText);
    if (extinfLine.endsWith(result.name)) {
      extinfLine = extinfLine.slice(0, extinfLine.length - result.name.length) + name;
    }
    return { ...result, name, extinf_line: extinfLine };
  });
}

const ACCOUNT_SERVERS_KEY = "dispatcharr-account-servers";

function readAllAccountServers(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ACCOUNT_SERVERS_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? { ...parsed }
      : {};
  } catch {
    return {};
  }
}

/** Servers last tested for a provider account, so the next test starts
 *  from them. */
export function readAccountServers(target: DispatcharrTarget, accountId: number): string[] {
  const list = readAllAccountServers()[`${target.connection}#${accountId}`];
  return Array.isArray(list) ? list.filter((value) => typeof value === "string") : [];
}

export function saveAccountServers(
  target: DispatcharrTarget,
  accountId: number,
  servers: string[],
): void {
  const all = readAllAccountServers();
  all[`${target.connection}#${accountId}`] = servers;
  localStorage.setItem(ACCOUNT_SERVERS_KEY, JSON.stringify(all));
}
