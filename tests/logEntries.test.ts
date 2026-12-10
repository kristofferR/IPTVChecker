import { describe, expect, it } from "bun:test";
import { LogLevel } from "@tauri-apps/plugin-log";
import { appendLogHistoryEntry, snapshotLogHistory } from "../src/lib/logBridge";
import { type AppLogEntry, mergeLogEntries } from "../src/lib/logEntries";

function entry(id: number): AppLogEntry {
  return {
    id,
    timestampMs: id * 1_000,
    level: LogLevel.Info,
    message: `entry ${id}`,
  };
}

describe("log entry history", () => {
  it("merges a late history response with live entries without duplicates", () => {
    expect(mergeLogEntries([], [entry(3), entry(1), entry(2), entry(3)])).toEqual([
      entry(1),
      entry(2),
      entry(3),
    ]);
  });

  it("keeps only the newest entries at the configured limit", () => {
    expect(mergeLogEntries([entry(1), entry(2)], [entry(3), entry(4)], 3)).toEqual([
      entry(2),
      entry(3),
      entry(4),
    ]);
  });

  it("handles single-entry monotonic appends below and at cap without mutating input", () => {
    const base = [entry(1), entry(2), entry(3)];
    const belowCap = mergeLogEntries(base, [entry(4)], 5);
    expect(belowCap).toEqual([entry(1), entry(2), entry(3), entry(4)]);
    expect(base).toHaveLength(3);

    const atCap = mergeLogEntries(base, [entry(4)], 3);
    expect(atCap).toEqual([entry(2), entry(3), entry(4)]);
    expect(base).toEqual([entry(1), entry(2), entry(3)]);

    // Out-of-order single entry still falls back to deduplicated sort.
    expect(mergeLogEntries([entry(1), entry(3)], [entry(2)], 3)).toEqual([
      entry(1),
      entry(2),
      entry(3),
    ]);
  });

  it("compacts log bridge history amortized at slack threshold while capping snapshots", () => {
    let buffer: AppLogEntry[] = [];
    for (let i = 1; i <= 7; i += 1) {
      buffer = appendLogHistoryEntry(buffer, entry(i), 5, 8);
    }
    expect(buffer).toHaveLength(7);
    expect(snapshotLogHistory(buffer, 5).map((e) => e.id)).toEqual([3, 4, 5, 6, 7]);

    // 8th push hits compactThreshold=8 and slices back to maxEntries=5.
    buffer = appendLogHistoryEntry(buffer, entry(8), 5, 8);
    expect(buffer.map((e) => e.id)).toEqual([4, 5, 6, 7, 8]);
  });
});
