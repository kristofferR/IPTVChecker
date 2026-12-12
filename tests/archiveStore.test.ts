import { afterEach, describe, expect, it } from "bun:test";
import { chunksFromFlat } from "../src/hooks/useScan.helpers";
import { applyXtreamArchiveUpdates } from "../src/lib/archive";
import type { ArchiveProbeEntry } from "../src/lib/archiveProbe";
import { verifyArchives } from "../src/lib/archiveVerifyRun";
import { toPendingChannelResult } from "../src/lib/channelResults";
import type { Channel } from "../src/lib/types";
import { selectArchiveProbe, useAppStore } from "../src/store";

function result(url: string) {
  const channel: Channel = {
    index: 7,
    playlist: "fixture.m3u8",
    name: "Channel",
    group: "Group",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url,
    content_type: "live",
    extinf_line: "#EXTINF:-1,Channel",
    metadata_lines: [],
  };
  return toPendingChannelResult(channel);
}

const entry: ArchiveProbeEntry = {
  running: false,
  outcomes: [],
  checkedAt: 1,
};

describe("archive probe store", () => {
  afterEach(() => {
    useAppStore.setState({
      resultChunks: [],
      resultCount: 0,
      resultPositions: new Map(),
      archiveProbes: {},
      activeArchiveProbes: {},
      runningArchiveProbeCount: 0,
      archiveProbeGeneration: 0,
      archiveVerifyRun: null,
      playlist: null,
    });
  });

  it("discards updates from a superseded playlist generation", () => {
    const currentResult = result("https://new.example/channel.ts");
    useAppStore.setState({
      resultChunks: chunksFromFlat([currentResult]),
      resultCount: 1,
      resultPositions: new Map([[currentResult.index, 0]]),
      archiveProbes: {},
      archiveProbeGeneration: 2,
    });

    useAppStore.getState().setArchiveProbe(2, currentResult.index, entry);
    expect(useAppStore.getState().archiveProbes).toEqual({ [currentResult.index]: entry });

    useAppStore.getState().clearArchiveProbes();
    expect(useAppStore.getState().archiveProbeGeneration).toBe(3);
    expect(useAppStore.getState().archiveProbes).toEqual({});

    useAppStore.getState().setArchiveProbe(2, currentResult.index, entry);
    expect(useAppStore.getState().archiveProbes).toEqual({});
  });

  it("tracks runningArchiveProbeCount across single and batched probe commits", () => {
    useAppStore.getState().clearArchiveProbes();
    const gen = useAppStore.getState().archiveProbeGeneration;
    const runningEntry: ArchiveProbeEntry = { running: true, outcomes: [], checkedAt: null };
    const doneEntry: ArchiveProbeEntry = { running: false, outcomes: [], checkedAt: 5 };

    useAppStore.getState().setArchiveProbe(gen, 1, runningEntry);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);
    useAppStore.getState().setArchiveProbe(gen, 1, runningEntry);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);

    useAppStore.getState().setArchiveProbesBatch(gen, [
      [1, doneEntry],
      [2, runningEntry],
      [3, runningEntry],
    ]);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(2);

    // Stale generation batch is ignored.
    useAppStore.getState().setArchiveProbesBatch(gen - 1, [[2, doneEntry]]);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(2);

    useAppStore.getState().clearArchiveProbes();
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(0);
    expect(useAppStore.getState().activeArchiveProbes).toEqual({});

    // O(1) active slot tracks running state without copying `archiveProbes`.
    const nextGen = useAppStore.getState().archiveProbeGeneration;
    useAppStore.getState().setArchiveProbe(nextGen, 1, doneEntry);
    const committedBefore = useAppStore.getState().archiveProbes;
    useAppStore.getState().setActiveArchiveProbe(nextGen, 2, runningEntry);
    expect(useAppStore.getState().archiveProbes).toBe(committedBefore);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);
    expect(selectArchiveProbe(useAppStore.getState(), 2)?.running).toBe(true);
    useAppStore.getState().setArchiveProbesBatch(nextGen, [[2, doneEntry]]);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(0);
    expect(useAppStore.getState().activeArchiveProbes).toEqual({});
    expect(selectArchiveProbe(useAppStore.getState(), 2)).toEqual(doneEntry);
  });

  it("applies Xtream archive updates in O(k) when positions map is supplied", () => {
    const items = [0, 1, 2].map((index) => ({ ...result(`https://a.example/${index}.ts`), index }));
    const positions = new Map(items.map((item, pos) => [item.index, pos]));
    const updated = applyXtreamArchiveUpdates(
      items,
      [{ index: 1, catchup: "xc", catchup_days: 7, extinf_line: '#EXTINF:-1 catchup="xc",Ch' }],
      positions,
    );
    expect(updated).not.toBe(items);
    expect(updated[0]).toBe(items[0]);
    expect(updated[1].catchup).toBe("xc");
    expect(updated[1].catchup_days).toBe(7);
    expect(updated[2]).toBe(items[2]);

    // No-op update returns the same array reference.
    expect(
      applyXtreamArchiveUpdates(
        updated,
        [{ index: 1, catchup: "xc", catchup_days: 7, extinf_line: '#EXTINF:-1 catchup="xc",Ch' }],
        positions,
      ),
    ).toBe(updated);
  });

  it("publishes running: true and runningArchiveProbeCount immediately before each channel's I/O", async () => {
    const ch1 = {
      ...result("https://panel.example.invalid/live/u/p/101.ts"),
      index: 10,
      catchup: "xc",
      catchup_days: 7,
    };
    const ch2 = {
      ...result("https://panel.example.invalid/live/u/p/102.ts"),
      index: 20,
      catchup: "xc",
      catchup_days: 7,
    };
    useAppStore.setState({
      resultChunks: chunksFromFlat([ch1, ch2]),
      resultCount: 2,
      resultPositions: new Map([
        [10, 0],
        [20, 1],
      ]),
      archiveProbes: {},
      activeArchiveProbes: {},
      runningArchiveProbeCount: 0,
      archiveProbeGeneration: 1,
      archiveVerifyRun: null,
      scanState: "idle",
      playlist: null,
    });

    const observations: Array<{
      index: number;
      entryRunning: boolean | undefined;
      runningCount: number;
      prevEntry: ArchiveProbeEntry | undefined;
      committedProbesRef: Record<number, ArchiveProbeEntry>;
    }> = [];
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const initialCommittedRef = useAppStore.getState().archiveProbes;
    const previousWindow = (globalThis as Record<string, unknown>).window;
    const originalNow = performance.now.bind(performance);
    // Pin the clock deterministically so channel 1 completes inside the 60ms
    // coalescing window regardless of process uptime or test seed order.
    performance.now = () => 1_000;
    let callCount = 0;
    (globalThis as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === "quick_check_channel") {
            callCount += 1;
            const channelArg = args?.channel as { index: number; url: string };
            const state = useAppStore.getState();
            observations.push({
              index: channelArg.index,
              entryRunning: selectArchiveProbe(state, channelArg.index)?.running,
              runningCount: state.runningArchiveProbeCount,
              prevEntry: selectArchiveProbe(state, 10),
              committedProbesRef: state.archiveProbes,
            });
            if (callCount === 2) {
              await secondGate;
            }
            return {
              ...(channelArg.index === 10 ? ch1 : ch2),
              status: "alive",
              stream_url: channelArg.url,
              latency_ms: 15,
            };
          }
          return null;
        },
      },
    };

    let verifyPromise: Promise<void> | null = null;
    try {
      verifyPromise = verifyArchives(useAppStore.getState().resultChunks, "quick");
      // Wait for channel 1 to finish immediately and channel 2 to enter quick_check_channel.
      while (callCount < 2) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      // While channel 2 is awaiting I/O inside the 60ms coalescing window:
      // 1. Channel 2 is immediately `running: true` in `activeArchiveProbes`
      //    without spreading `archiveProbes`.
      // 2. Channel 1's completed verdict stays readable via `selectArchiveProbe`
      //    in `activeArchiveProbes` until `flushBatch` commits it.
      expect(observations[0]).toMatchObject({
        index: 10,
        entryRunning: true,
        runningCount: 1,
      });
      expect(observations[0].prevEntry?.running).toBe(true);
      expect(observations[1]).toMatchObject({
        index: 20,
        entryRunning: true,
        runningCount: 1,
      });
      expect(observations[1].prevEntry?.running).toBe(false);
      expect(observations[1].prevEntry?.checkedAt).not.toBeNull();
      expect(observations[1].prevEntry?.outcomes).toHaveLength(1);
      expect(observations[0].committedProbesRef).toBe(initialCommittedRef);
      expect(observations[1].committedProbesRef).toBe(initialCommittedRef);
      expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);
      expect(selectArchiveProbe(useAppStore.getState(), 20)?.running).toBe(true);
      expect(selectArchiveProbe(useAppStore.getState(), 10)?.running).toBe(false);
      expect(selectArchiveProbe(useAppStore.getState(), 10)?.checkedAt).not.toBeNull();

      // Even while channel 2 remains blocked, the 60ms coalescing timer commits
      // channel 1's completed entry to `archiveProbes` without dropping channel 2's
      // active running state.
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(useAppStore.getState().archiveProbes[10]?.running).toBe(false);
      expect(useAppStore.getState().archiveProbes[10]?.checkedAt).not.toBeNull();
      expect(useAppStore.getState().activeArchiveProbes[10]).toBeUndefined();
      expect(useAppStore.getState().activeArchiveProbes[20]?.running).toBe(true);
      expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);

      releaseSecond();
      await verifyPromise;
      verifyPromise = null;

      expect(useAppStore.getState().runningArchiveProbeCount).toBe(0);
      expect(useAppStore.getState().activeArchiveProbes).toEqual({});
      expect(useAppStore.getState().archiveVerifyRun).toBeNull();
      expect(useAppStore.getState().archiveProbes[10]?.running).toBe(false);
      expect(useAppStore.getState().archiveProbes[20]?.running).toBe(false);
    } finally {
      releaseSecond();
      if (verifyPromise) {
        await verifyPromise.catch(() => {});
      }
      performance.now = originalNow;
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
    }
  });
});
