import { emitTo, listen } from "@tauri-apps/api/event";
import {
  type AppLogEntry,
  LOG_BATCH_EVENT,
  type LogRecordPayload,
  MAX_LOG_ENTRIES,
  stripAnsi,
} from "./logEntries";

export const APP_LOG_BATCH_EVENT = "app://log-batch";
export const APP_LOG_HISTORY_EVENT = "app://log-history";
export const APP_LOG_HISTORY_REQUEST_EVENT = "app://log-history-request";
export const APP_LOG_CLEAR_EVENT = "app://log-clear";

export interface AppLogHistoryRequest {
  requestId: string;
}

export interface AppLogHistoryResponse extends AppLogHistoryRequest {
  entries: AppLogEntry[];
}

export type LogBatchListener = (records: readonly LogRecordPayload[]) => void;

const batchListeners = new Set<LogBatchListener>();
let tauriBatchUnlisten: (() => void) | null = null;
let tauriBatchListenPromise: Promise<void> | null = null;

function ensureTauriBatchListener(): Promise<void> {
  if (tauriBatchUnlisten) return Promise.resolve();
  if (tauriBatchListenPromise) return tauriBatchListenPromise;

  const pending = listen<LogRecordPayload[]>(LOG_BATCH_EVENT, (event) => {
    const records = event.payload;
    if (!Array.isArray(records) || records.length === 0) return;
    for (const listener of batchListeners) {
      listener(records);
    }
  })
    .then((unlisten) => {
      if (batchListeners.size === 0) {
        unlisten();
        return;
      }
      tauriBatchUnlisten = unlisten;
    })
    .finally(() => {
      if (tauriBatchListenPromise === pending) tauriBatchListenPromise = null;
    });

  tauriBatchListenPromise = pending;
  return pending;
}

/**
 * Shares a single Tauri `log://log-batch` listener per webview across local
 * consumers (the main log bridge and console mirroring) so each batch is only
 * serialized and evaluated once per window.
 */
export async function subscribeLogBatches(listener: LogBatchListener): Promise<() => void> {
  batchListeners.add(listener);
  try {
    await ensureTauriBatchListener();
  } catch (error) {
    batchListeners.delete(listener);
    throw error;
  }

  return () => {
    batchListeners.delete(listener);
    if (batchListeners.size === 0 && tauriBatchUnlisten) {
      const unlisten = tauriBatchUnlisten;
      tauriBatchUnlisten = null;
      unlisten();
    }
  };
}

export interface LogBridgeDeps {
  emitBatch: (entries: AppLogEntry[]) => void;
  emitHistory: (response: AppLogHistoryResponse) => void;
  now?: () => number;
  maxEntries?: number;
}

export interface LogBridgeController {
  handleBatch: (records: readonly LogRecordPayload[]) => void;
  handleHistoryRequest: (request: AppLogHistoryRequest) => void;
  handleClear: () => void;
  getHistory: () => readonly AppLogEntry[];
}

export function createLogBridgeController({
  emitBatch,
  emitHistory,
  now = Date.now,
  maxEntries = MAX_LOG_ENTRIES,
}: LogBridgeDeps): LogBridgeController {
  let nextEntryId = 0;
  let history: AppLogEntry[] = [];

  return {
    handleBatch(records) {
      if (records.length === 0) return;

      const timestampMs = now();
      const entries: AppLogEntry[] = new Array(records.length);
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        entries[i] = {
          id: nextEntryId++,
          timestampMs,
          level: record.level,
          message: stripAnsi(record.message),
        };
      }

      if (maxEntries <= 0) {
        history = [];
        return;
      }

      if (entries.length >= maxEntries) {
        const capped = entries.slice(-maxEntries);
        history = capped.slice();
        emitBatch(capped);
        return;
      }

      const overflow = history.length + entries.length - maxEntries;
      if (overflow > 0) {
        history = history.slice(overflow);
      }
      for (let i = 0; i < entries.length; i++) {
        history.push(entries[i]);
      }

      emitBatch(entries);
    },

    handleHistoryRequest(request) {
      emitHistory({
        requestId: request.requestId,
        entries: [...history],
      });
    },

    handleClear() {
      history = [];
    },

    getHistory() {
      return history;
    },
  };
}

let started = false;
let startPromise: Promise<void> | null = null;
const mainController = createLogBridgeController({
  emitBatch(entries) {
    void emitTo("log", APP_LOG_BATCH_EVENT, entries).catch(() => {});
  },
  emitHistory(response) {
    void emitTo("log", APP_LOG_HISTORY_EVENT, response).catch(() => {});
  },
});

async function setupMainLogBridge(): Promise<void> {
  const cleanup: Array<() => void> = [];

  try {
    cleanup.push(await subscribeLogBatches((records) => mainController.handleBatch(records)));

    cleanup.push(
      await listen<AppLogHistoryRequest>(APP_LOG_HISTORY_REQUEST_EVENT, (event) => {
        mainController.handleHistoryRequest(event.payload);
      }),
    );

    cleanup.push(
      await listen(APP_LOG_CLEAR_EVENT, () => {
        mainController.handleClear();
      }),
    );
  } catch (error) {
    for (const off of cleanup.reverse()) off();
    throw error;
  }
}

export function startMainLogBridge(): Promise<void> {
  if (started) return Promise.resolve();
  if (startPromise) return startPromise;

  const startup = setupMainLogBridge()
    .then(() => {
      started = true;
    })
    .catch((error) => {
      console.error("[LogBridge] Failed to start", error);
      throw error;
    })
    .finally(() => {
      if (startPromise === startup) startPromise = null;
    });
  startPromise = startup;
  return startup;
}
