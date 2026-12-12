import type { Channel, CurrentSourceDescriptor, PlaylistPreview } from "./types";

const LEADING_CASE_INSENSITIVE_PREFIX = /^(?:\(\?i\))+/i;

function stripLeadingCaseInsensitivePrefix(pattern: string): string {
  return pattern.replace(LEADING_CASE_INSENSITIVE_PREFIX, "");
}

function hasOwnKeys(obj: Record<string, unknown>): boolean {
  for (const _ in obj) {
    return true;
  }
  return false;
}

function resolveFilteredEpgSources(
  preview: PlaylistPreview,
  channelCount: number,
  representedPlaylists: Set<string> | null,
  everyRepresentedPlaylistMapped: boolean,
): Pick<PlaylistPreview, "epg_sources" | "epg_sources_by_playlist"> {
  if (!representedPlaylists) {
    return {
      epg_sources: preview.epg_sources,
      epg_sources_by_playlist: preview.epg_sources_by_playlist,
    };
  }

  const shouldFilterEpgSources = channelCount === 0 || everyRepresentedPlaylistMapped;
  if (!shouldFilterEpgSources) {
    return {
      epg_sources: preview.epg_sources,
      epg_sources_by_playlist: preview.epg_sources_by_playlist,
    };
  }

  const retainedEntries: Array<[string, string[]]> = [];
  const representedEpgSources = new Set<string>();
  for (const [playlist, sources] of Object.entries(preview.epg_sources_by_playlist)) {
    if (!representedPlaylists.has(playlist)) continue;
    retainedEntries.push([playlist, sources]);
    for (let i = 0; i < sources.length; i += 1) {
      representedEpgSources.add(sources[i]);
    }
  }

  return {
    epg_sources: preview.epg_sources.filter((source) => representedEpgSources.has(source)),
    epg_sources_by_playlist: Object.fromEntries(retainedEntries),
  };
}

export function normalizeSourceFilter(value: string | null | undefined): string {
  return value?.trim() ?? "";
}

export function compileSourceFilterRegex(value: string | null | undefined): RegExp | null {
  const normalized = normalizeSourceFilter(value);
  if (!normalized) {
    return null;
  }

  return new RegExp(stripLeadingCaseInsensitivePrefix(normalized), "i");
}

export function validateSourceFilterPattern(value: string | null | undefined): string | null {
  try {
    compileSourceFilterRegex(value);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Fused single-pass implementation of source regex filtering and VOD hiding.
 * Preserves exact semantics of `applyContentVisibilityToPreview(applySourceFilterToPreview(...))`
 * without allocating intermediate channel, group, or playlist arrays.
 */
export function buildVisiblePlaylistPreview(
  preview: PlaylistPreview,
  sourceFilter: string | null | undefined,
  hideVodContent: boolean,
): PlaylistPreview {
  const matcher = compileSourceFilterRegex(sourceFilter);
  if (!matcher && !hideVodContent) {
    return preview;
  }

  const sourceChannels = preview.channels;
  const channels: Channel[] = [];
  let liveCount = 0;
  let movieCount = 0;
  let seriesCount = 0;

  const groupSet = hideVodContent ? new Set<string>() : null;
  const epgMap = preview.epg_sources_by_playlist;
  const trackPlaylists = hasOwnKeys(epgMap);
  const representedPlaylists = trackPlaylists ? new Set<string>() : null;
  let everyRepresentedPlaylistMapped = true;

  for (let i = 0; i < sourceChannels.length; i += 1) {
    const channel = sourceChannels[i];
    if (hideVodContent && channel.content_type !== "live") {
      continue;
    }
    if (matcher && !matcher.test(channel.name)) {
      continue;
    }

    channels.push(channel);
    if (hideVodContent) {
      liveCount += 1;
      const group = channel.group;
      if (group.length > 0 && !groupSet!.has(group) && group.trim().length > 0) {
        groupSet!.add(group);
      }
    } else {
      switch (channel.content_type) {
        case "live":
          liveCount += 1;
          break;
        case "movie":
          movieCount += 1;
          break;
        case "series":
          seriesCount += 1;
          break;
      }
    }

    if (representedPlaylists && !representedPlaylists.has(channel.playlist)) {
      representedPlaylists.add(channel.playlist);
      if (everyRepresentedPlaylistMapped && !Object.hasOwn(epgMap, channel.playlist)) {
        everyRepresentedPlaylistMapped = false;
      }
    }
  }

  const groups = groupSet
    ? Array.from(groupSet).sort((left, right) => left.localeCompare(right))
    : [...preview.groups];
  const epgSources = resolveFilteredEpgSources(
    preview,
    channels.length,
    representedPlaylists,
    everyRepresentedPlaylistMapped,
  );

  return {
    ...preview,
    total_channels: channels.length,
    live_count: liveCount,
    movie_count: movieCount,
    series_count: seriesCount,
    groups,
    channels,
    ...epgSources,
  };
}

export function applySourceFilterToPreview(
  preview: PlaylistPreview,
  value: string | null | undefined,
): PlaylistPreview {
  return buildVisiblePlaylistPreview(preview, value, false);
}

export function applyContentVisibilityToPreview(
  preview: PlaylistPreview,
  hideVodContent: boolean,
): PlaylistPreview {
  return buildVisiblePlaylistPreview(preview, null, hideVodContent);
}

export function hasDirtySourceFilter(
  channelSearch: string | null | undefined,
  lastAppliedSourceFilter: string | null | undefined,
  currentSourceDescriptor: CurrentSourceDescriptor | null,
): boolean {
  if (!currentSourceDescriptor) {
    return false;
  }

  return normalizeSourceFilter(channelSearch) !== normalizeSourceFilter(lastAppliedSourceFilter);
}

export function resolvePreservedGroupFilter(currentGroupFilter: string, groups: string[]): string {
  if (currentGroupFilter === "all") {
    return "all";
  }

  const normalizedCurrent = currentGroupFilter.trim().toLowerCase();
  return groups.some((group) => group.trim().toLowerCase() === normalizedCurrent)
    ? currentGroupFilter
    : "all";
}
