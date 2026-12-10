import { formatCount, t } from "../i18n";
import { currentArchiveTimezone } from "./archiveTimezone";
import type { ChannelResult, PlaylistPreview, XtreamArchiveChannelUpdate } from "./types";

// "Archive" = provider catch-up/replay of past programmes (issue #229). Named
// archive rather than catch-up because playback.ts already uses "catch-up"
// for its live-buffer drift helpers.

type ArchiveFields = Pick<ChannelResult, "catchup" | "catchup_days" | "catchup_source">;

export const MAX_CATCHUP_DAYS = 31;

export function hasArchive(result: ArchiveFields): boolean {
  return result.catchup != null || result.catchup_days != null;
}

/** Short table-chip text, e.g. "7d", or the raw type when depth is unknown. */
export function archiveBadgeText(result: ArchiveFields): string | null {
  if (!hasArchive(result)) return null;
  if (result.catchup_days != null) {
    return t("archive.badgeDays", { days: formatCount(result.catchup_days) });
  }
  // Other catch-up types are raw M3U attribute values, shown as-is.
  return result.catchup == null || result.catchup === "default"
    ? t("archive.badgeYes")
    : result.catchup;
}

export function archiveTitle(result: ArchiveFields): string | null {
  if (!hasArchive(result)) return null;
  const type = result.catchup ?? "default";
  const source = result.catchup_source;
  const count = result.catchup_days;
  if (count != null) {
    return source
      ? t("archive.title.daysWithSource", { type, count, source })
      : t("archive.title.days", { type, count });
  }
  return source
    ? t("archive.title.unknownDepthWithSource", { type, source })
    : t("archive.title.unknownDepth", { type });
}

/** Sort key: advertised depth in days; depth-less catch-up sorts below dated ones. */
export function archiveSortValue(result: ArchiveFields): number | null {
  if (!hasArchive(result)) return null;
  return result.catchup_days ?? 0;
}

// ---------------------------------------------------------------------------
// Archive URL construction
// ---------------------------------------------------------------------------

export interface ArchiveWindow {
  /** Where playback should start, unix epoch seconds. */
  startEpochS: number;
  /** Window length in seconds (a programme's runtime, or start→now). */
  durationS: number;
  /** Current time; offset-style templates need it. */
  nowEpochS: number;
  /**
   * IANA zone the provider interprets wall-clock starts in (Xtream panels use
   * their own local time). Defaults to the row's or current playlist's panel
   * timezone, then UTC.
   */
  timezone?: string | null;
}

export interface ArchivePlaybackRange {
  startEpochS: number;
  endEpochS?: number;
}

export interface ResolvedArchivePlayback {
  url: string;
  startEpochS: number;
  windowEndEpochS: number;
}

type ArchiveUrlFields = Pick<ChannelResult, "url" | "catchup" | "catchup_days" | "catchup_source"> &
  Partial<Pick<ChannelResult, "extinf_line">>;

/**
 * Fill catch-up placeholder variables. Both `${var}` and `{var}` forms occur
 * in the wild; supported names follow the common catchup-source conventions.
 */
export function substituteArchiveTemplate(template: string, window: ArchiveWindow): string {
  const start = Math.floor(window.startEpochS);
  const now = Math.floor(window.nowEpochS);
  const duration = Math.max(0, Math.floor(window.durationS));
  const values: Record<string, number> = {
    start,
    utc: start,
    timestamp: now,
    lutc: now,
    now,
    end: start + duration,
    utcend: start + duration,
    duration,
    offset: Math.max(0, now - start),
  };
  return template.replace(
    /\$?\{(start|utc|timestamp|lutc|now|end|utcend|duration|offset)\}/g,
    (_match, name: string) => String(values[name]),
  );
}

function appendQuery(url: string, query: string): string {
  const fragmentStart = url.indexOf("#");
  const requestUrl = fragmentStart === -1 ? url : url.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? "" : url.slice(fragmentStart);
  return `${requestUrl}${requestUrl.includes("?") ? "&" : "?"}${query}${fragment}`;
}

const XTREAM_TIMEZONE_FORMATTER_CACHE_LIMIT = 64;
const xtreamTimezoneFormatters = new Map<string, Intl.DateTimeFormat | null>();

function getXtreamTimezoneFormatter(timezone: string): Intl.DateTimeFormat | null {
  const cached = xtreamTimezoneFormatters.get(timezone);
  if (cached !== undefined) return cached;

  let formatter: Intl.DateTimeFormat | null;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    formatter = null;
  }

  if (xtreamTimezoneFormatters.size >= XTREAM_TIMEZONE_FORMATTER_CACHE_LIMIT) {
    const oldest = xtreamTimezoneFormatters.keys().next().value;
    if (oldest !== undefined) xtreamTimezoneFormatters.delete(oldest);
  }
  xtreamTimezoneFormatters.set(timezone, formatter);
  return formatter;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * "YYYY-MM-DD:HH-MM" as the Xtream panel expects it. Panels interpret the
 * start in their own timezone (the server_info `timezone`), so a UTC clock
 * would play the wrong programme by the panel's UTC offset.
 */
function formatXtreamStart(epochS: number, timezone: string | null | undefined): string {
  const date = new Date(epochS * 1000);
  if (timezone) {
    const formatter = getXtreamTimezoneFormatter(timezone);
    if (formatter) {
      const parts = formatter.formatToParts(date);
      let year = "";
      let month = "";
      let day = "";
      let hour = "";
      let minute = "";
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        switch (part.type) {
          case "year":
            year = part.value;
            break;
          case "month":
            month = part.value;
            break;
          case "day":
            day = part.value;
            break;
          case "hour":
            hour = part.value;
            break;
          case "minute":
            minute = part.value;
            break;
        }
      }
      if (
        year.length === 4 &&
        month.length === 2 &&
        day.length === 2 &&
        hour.length === 2 &&
        minute.length === 2
      ) {
        return `${year}-${month}-${day}:${hour}-${minute}`;
      }
    }
  }
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}:${pad2(
    date.getUTCHours(),
  )}-${pad2(date.getUTCMinutes())}`;
}

/** `http(s)://host[/prefix][/live]/user/pass/id[.ext]` — Xtream live URL shape. */
const XTREAM_LIVE_URL =
  /^(https?:\/\/[^/]+)((?:\/[^/]+)*?)(?:\/live)?\/([^/]+)\/([^/]+)\/(\d+)(?:\.\w+)?$/i;

function defaultArchiveUrl(url: string, window: ArchiveWindow): string {
  return appendQuery(url, substituteArchiveTemplate("utc=${start}&lutc=${now}", window));
}

/**
 * Build a playable archive URL for a catch-up channel, or null when the
 * channel does not advertise catch-up. Falls back to the standard
 * `utc`/`lutc` query form whenever a more specific scheme cannot apply.
 */
export function buildArchiveUrl(channel: ArchiveUrlFields, window: ArchiveWindow): string | null {
  if (!hasArchive(channel)) return null;

  const source = channel.catchup_source?.trim();
  if (source) {
    const resolved = substituteArchiveTemplate(source, window).replace(/&amp;/g, "&");
    if (/^https?:\/\//i.test(resolved)) return resolved;
    if (resolved.startsWith("?") || resolved.startsWith("&")) {
      return appendQuery(channel.url, resolved.slice(1));
    }
    // Relative templates (catchup="append" and friends) attach to the URL.
    const fragmentStart = channel.url.indexOf("#");
    const withoutFragment =
      fragmentStart === -1 ? channel.url : channel.url.slice(0, fragmentStart);
    const fragment = fragmentStart === -1 ? "" : channel.url.slice(fragmentStart);
    const queryStart = withoutFragment.indexOf("?");
    const path = queryStart === -1 ? withoutFragment : withoutFragment.slice(0, queryStart);
    const query = queryStart === -1 ? "" : withoutFragment.slice(queryStart);
    return `${path}${resolved}${query}${fragment}`;
  }

  switch (channel.catchup) {
    case "xc": {
      const suffixStart = channel.url.search(/[?#]/);
      const streamUrl = suffixStart === -1 ? channel.url : channel.url.slice(0, suffixStart);
      const suffix = suffixStart === -1 ? "" : channel.url.slice(suffixStart);
      const match = streamUrl.match(XTREAM_LIVE_URL);
      if (!match) return defaultArchiveUrl(channel.url, window);
      const [, base, prefix, user, pass, id] = match;
      const durationMinutes = Math.max(1, Math.ceil(window.durationS / 60));
      return `${base}${prefix}/timeshift/${user}/${pass}/${durationMinutes}/${formatXtreamStart(
        window.startEpochS,
        window.timezone === undefined ? currentArchiveTimezone(channel) : window.timezone,
      )}/${id}.m3u8${suffix}`;
    }
    case "flussonic": {
      const start = Math.floor(window.startEpochS);
      const duration = Math.max(1, Math.floor(window.durationS));
      if (/\.m3u8([?#]|$)/.test(channel.url)) {
        return channel.url.replace(
          /\/[^/?#]+\.m3u8([?#]|$)/,
          `/archive-${start}-${duration}.m3u8$1`,
        );
      }
      if (/\.ts([?#]|$)/.test(channel.url)) {
        return channel.url.replace(/\/[^/?#]+\.ts([?#]|$)/, `/archive-${start}-${duration}.ts$1`);
      }
      return defaultArchiveUrl(channel.url, window);
    }
    default:
      // "default", "shift", "append"-without-source, and unknown types all
      // use the standard utc/lutc query convention.
      return defaultArchiveUrl(channel.url, window);
  }
}

/** How far back the sidebar picker starts: just under an hour ago. */
export const ARCHIVE_PICKER_DEFAULT_BACK_S = 59 * 60 + 30;

/**
 * Default picker position: 59:30 before `now`, expressed as the day offset
 * and local HH:MM the picker's controls use. A start in the future can never
 * play, so the default always lands inside the archive.
 */
export function archivePickerDefault(now: Date = new Date()): { daysBack: number; time: string } {
  const start = new Date(now.getTime() - ARCHIVE_PICKER_DEFAULT_BACK_S * 1000);
  const dayOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const daysBack = Math.round((dayOf(now).getTime() - dayOf(start).getTime()) / 86_400_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return { daysBack, time: `${pad(start.getHours())}:${pad(start.getMinutes())}` };
}
type ArchiveUpdateTarget = Pick<
  ChannelResult,
  "index" | "catchup" | "catchup_days" | "extinf_line"
>;

function applyUpdateToItem<T extends ArchiveUpdateTarget>(
  item: T,
  update: XtreamArchiveChannelUpdate,
): T {
  if (
    item.catchup === update.catchup &&
    item.catchup_days === update.catchup_days &&
    item.extinf_line === update.extinf_line
  ) {
    return item;
  }
  return {
    ...item,
    catchup: update.catchup,
    catchup_days: update.catchup_days,
    extinf_line: update.extinf_line,
  };
}

export function applyXtreamArchiveUpdates<T extends ArchiveUpdateTarget>(
  items: T[],
  updates: XtreamArchiveChannelUpdate[],
  positions?: ReadonlyMap<number, number>,
): T[] {
  if (items.length === 0 || updates.length === 0) return items;

  // O(k) fast path when a position map is available.
  if (positions) {
    let next: T[] | null = null;
    for (let i = 0; i < updates.length; i += 1) {
      const update = updates[i];
      const pos = positions.get(update.index);
      if (pos == null) continue;
      const current = (next ?? items)[pos];
      if (!current) continue;
      const updated = applyUpdateToItem(current, update);
      if (updated !== current) {
        if (next === null) next = items.slice();
        next[pos] = updated;
      }
    }
    return next ?? items;
  }

  // Avoid allocating a huge Map when updating 1–4 items against thousands of updates.
  if (items.length <= 4 && updates.length > items.length * 4) {
    let next: T[] | null = null;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      let matched: XtreamArchiveChannelUpdate | null = null;
      for (let j = updates.length - 1; j >= 0; j -= 1) {
        if (updates[j].index === item.index) {
          matched = updates[j];
          break;
        }
      }
      if (!matched) continue;
      const updated = applyUpdateToItem(item, matched);
      if (updated !== item) {
        if (next === null) next = items.slice();
        next[i] = updated;
      }
    }
    return next ?? items;
  }

  const updatesByIndex = new Map<number, XtreamArchiveChannelUpdate>();
  for (let i = 0; i < updates.length; i += 1) {
    updatesByIndex.set(updates[i].index, updates[i]);
  }

  // Lazy copy-on-write: only clone `items` once a channel actually changes.
  let next: T[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const update = updatesByIndex.get(item.index);
    if (!update) continue;
    const updated = applyUpdateToItem(item, update);
    if (updated !== item) {
      if (next === null) next = items.slice();
      next[i] = updated;
    }
  }
  return next ?? items;
}

export function applyXtreamArchiveUpdatesToPreview(
  preview: PlaylistPreview,
  updates: XtreamArchiveChannelUpdate[],
): PlaylistPreview {
  const channels = applyXtreamArchiveUpdates(preview.channels, updates);
  return channels === preview.channels ? preview : { ...preview, channels };
}

/** Resolve the bounded archive window shared by local and cast playback. */
export function resolveArchivePlayback(
  channel: ArchiveUrlFields,
  range: ArchivePlaybackRange,
  nowEpochS: number = Math.floor(Date.now() / 1000),
  timezone?: string | null,
): ResolvedArchivePlayback | null {
  const windowEndEpochS = Math.min(range.endEpochS ?? nowEpochS, nowEpochS);
  const requestedStartEpochS = Math.min(Math.floor(range.startEpochS), windowEndEpochS - 1);
  const durationS = Math.max(60, windowEndEpochS - requestedStartEpochS);
  const startEpochS = windowEndEpochS - durationS;
  const url = buildArchiveUrl(channel, { startEpochS, durationS, nowEpochS, timezone });
  return url ? { url, startEpochS, windowEndEpochS } : null;
}

/**
 * Turn a player error into something a user can act on when it happened
 * during archive playback: an empty or unparsable manifest means the provider
 * served nothing for that time, which is far more common than a real network
 * fault (flagged channels with no stored archive, or a start outside the
 * retained window).
 */
export function describeArchiveFailure(reason: string): string {
  if (/manifestParsingError|manifestLoadError|timed out|404|levelEmptyError|empty/i.test(reason)) {
    return t("archive.playbackNoArchive");
  }
  return t("archive.playbackFailed", { reason });
}
