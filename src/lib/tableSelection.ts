import type { DispatcharrView } from "./dispatcharr";

export type TableSelectionRow =
  | { kind: "channel"; channelId: number }
  | { kind: "stream"; index: number };

/** Keep channel identity separately from its current primary and member streams. */
export function captureTableSelection(
  view: DispatcharrView | null,
  keys: Iterable<number>,
): TableSelectionRow[] {
  return Array.from(keys, (key) => {
    const channel = key >= 0 ? view?.byPrimaryIndex.get(key) : undefined;
    return channel
      ? { kind: "channel", channelId: channel.channelId }
      : { kind: "stream", index: key < 0 ? -key - 1 : key };
  });
}

export function tableSelectionKeys(
  view: DispatcharrView | null,
  rows: TableSelectionRow[],
): number[] {
  return rows.flatMap((row) => {
    if (row.kind === "channel") {
      const channel = view?.byChannelId.get(row.channelId);
      return channel ? [channel.primary.index] : [];
    }
    if (
      view &&
      !view.byStreamIndex.get(row.index)?.streams.some((entry) => entry.result.index === row.index)
    )
      return [];
    return [view?.byPrimaryIndex.has(row.index) ? -row.index - 1 : row.index];
  });
}

export function expandTableSelection(
  view: DispatcharrView | null,
  rows: TableSelectionRow[],
): number[] {
  return Array.from(
    new Set(
      rows.flatMap((row) =>
        row.kind === "channel"
          ? (view?.byChannelId.get(row.channelId)?.streams.map((entry) => entry.result.index) ?? [])
          : !view ||
              view.byStreamIndex
                .get(row.index)
                ?.streams.some((entry) => entry.result.index === row.index)
            ? [row.index]
            : [],
      ),
    ),
  ).sort((a, b) => a - b);
}
