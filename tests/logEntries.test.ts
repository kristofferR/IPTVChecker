import { describe, expect, it } from "bun:test";
import { LogLevel } from "@tauri-apps/plugin-log";
import {
  type AppLogHistoryResponse,
  appendLogHistoryEntry,
  createLogBridgeController,
  snapshotLogHistory,
} from "../src/lib/logBridge";
import {
  type AppLogEntry,
  type ConsoleMirrorTarget,
  mergeLogEntries,
  stripAnsi,
  writeLogBatchToConsole,
} from "../src/lib/logEntries";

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

  it("caps a strictly ascending batch that exceeds the limit", () => {
    expect(mergeLogEntries([entry(0)], [entry(1), entry(2), entry(3), entry(4)], 2)).toEqual([
      entry(3),
      entry(4),
    ]);
  });
});

describe("ANSI stripping and batched console mirroring", () => {
  it("strips ANSI escape codes and returns plain text unchanged", () => {
    expect(stripAnsi("plain message")).toBe("plain message");
    expect(stripAnsi("\u001b[32m[Scan]\u001b[0m channel ok")).toBe("[Scan] channel ok");
  });

  it("coalesces consecutive same-level lines into one console call per run in order", () => {
    const calls: Array<{ method: string; message: string }> = [];
    const target: ConsoleMirrorTarget = {
      log: (message) => calls.push({ method: "log", message: String(message) }),
      debug: (message) => calls.push({ method: "debug", message: String(message) }),
      info: (message) => calls.push({ method: "info", message: String(message) }),
      warn: (message) => calls.push({ method: "warn", message: String(message) }),
      error: (message) => calls.push({ method: "error", message: String(message) }),
    };

    writeLogBatchToConsole(
      [
        { level: LogLevel.Debug, message: "line 1" },
        { level: LogLevel.Debug, message: "\u001b[33mline 2\u001b[0m" },
        { level: LogLevel.Info, message: "line 3" },
        { level: LogLevel.Warn, message: "line 4" },
        { level: LogLevel.Error, message: "line 5" },
        { level: LogLevel.Trace, message: "line 6" },
        { level: LogLevel.Debug, message: "line 7" },
      ],
      target,
    );

    expect(calls).toEqual([
      { method: "debug", message: "line 1\nline 2" },
      { method: "info", message: "line 3" },
      { method: "warn", message: "line 4" },
      { method: "error", message: "line 5" },
      { method: "log", message: "line 6" },
      { method: "debug", message: "line 7" },
    ]);
  });

  it("does nothing for an empty batch", () => {
    let called = false;
    const noop = () => {
      called = true;
    };
    writeLogBatchToConsole([], { log: noop, debug: noop, info: noop, warn: noop, error: noop });
    expect(called).toBe(false);
  });
});

describe("main log bridge controller", () => {
  it("emits once per batch, preserves order, strips ANSI, and respects the history cap", () => {
    const emittedBatches: AppLogEntry[][] = [];
    const emittedHistory: AppLogHistoryResponse[] = [];
    let clock = 1_000;

    const controller = createLogBridgeController({
      emitBatch: (batch) => emittedBatches.push(batch),
      emitHistory: (response) => emittedHistory.push(response),
      now: () => clock,
      maxEntries: 4,
    });

    controller.handleBatch([]);
    expect(emittedBatches).toHaveLength(0);

    controller.handleBatch([
      { level: LogLevel.Debug, message: "\u001b[36mfirst\u001b[0m" },
      { level: LogLevel.Info, message: "second" },
      { level: LogLevel.Warn, message: "third" },
    ]);

    clock = 2_000;
    controller.handleBatch([
      { level: LogLevel.Error, message: "fourth" },
      { level: LogLevel.Debug, message: "fifth" },
    ]);

    expect(emittedBatches).toHaveLength(2);
    expect(emittedBatches[0]).toEqual([
      { id: 0, timestampMs: 1_000, level: LogLevel.Debug, message: "first" },
      { id: 1, timestampMs: 1_000, level: LogLevel.Info, message: "second" },
      { id: 2, timestampMs: 1_000, level: LogLevel.Warn, message: "third" },
    ]);
    expect(emittedBatches[1]).toEqual([
      { id: 3, timestampMs: 2_000, level: LogLevel.Error, message: "fourth" },
      { id: 4, timestampMs: 2_000, level: LogLevel.Debug, message: "fifth" },
    ]);

    controller.handleHistoryRequest({ requestId: "req-1" });
    expect(emittedHistory).toEqual([
      {
        requestId: "req-1",
        entries: [
          { id: 1, timestampMs: 1_000, level: LogLevel.Info, message: "second" },
          { id: 2, timestampMs: 1_000, level: LogLevel.Warn, message: "third" },
          { id: 3, timestampMs: 2_000, level: LogLevel.Error, message: "fourth" },
          { id: 4, timestampMs: 2_000, level: LogLevel.Debug, message: "fifth" },
        ],
      },
    ]);
  });

  it("caps history across a batch larger than maxEntries and keeps IDs monotonic after clear", () => {
    const emittedBatches: AppLogEntry[][] = [];
    const controller = createLogBridgeController({
      emitBatch: (batch) => emittedBatches.push(batch),
      emitHistory: () => {},
      now: () => 5_000,
      maxEntries: 3,
    });

    controller.handleBatch([
      { level: LogLevel.Debug, message: "m0" },
      { level: LogLevel.Debug, message: "m1" },
      { level: LogLevel.Debug, message: "m2" },
      { level: LogLevel.Debug, message: "m3" },
      { level: LogLevel.Debug, message: "m4" },
    ]);

    expect(emittedBatches).toHaveLength(1);
    expect(emittedBatches[0]).toHaveLength(5);
    expect(controller.getHistory().map((item) => item.id)).toEqual([2, 3, 4]);

    controller.handleClear();
    expect(controller.getHistory()).toEqual([]);

    controller.handleBatch([{ level: LogLevel.Info, message: "after clear" }]);
    expect(controller.getHistory().map((item) => [item.id, item.message])).toEqual([
      [5, "after clear"],
    ]);
  });
});
