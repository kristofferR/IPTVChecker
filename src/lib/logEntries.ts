import { LogLevel } from "@tauri-apps/plugin-log";

export const LOG_BATCH_EVENT = "log://log-batch";

export interface LogRecordPayload {
  level: LogLevel;
  message: string;
}

export interface AppLogEntry {
  id: number;
  timestampMs: number;
  level: LogLevel;
  message: string;
}

export interface ConsoleMirrorTarget {
  log: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export const MAX_LOG_ENTRIES = 10_000;

// Matches ANSI escape sequences stripped by @tauri-apps/plugin-log's attachLogger.
const ANSI_ESCAPE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal ANSI escape codes
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

export function stripAnsi(message: string): string {
  if (!message.includes("\u001b") && !message.includes("\u009b")) {
    return message;
  }
  return message.replace(ANSI_ESCAPE_RE, "");
}

function logRunToConsole(target: ConsoleMirrorTarget, level: LogLevel, messages: string[]): void {
  const text = messages.length === 1 ? messages[0] : messages.join("\n");
  switch (level) {
    case LogLevel.Trace:
      target.log(text);
      break;
    case LogLevel.Debug:
      target.debug(text);
      break;
    case LogLevel.Info:
      target.info(text);
      break;
    case LogLevel.Warn:
      target.warn(text);
      break;
    case LogLevel.Error:
      target.error(text);
      break;
    default:
      target.log(text);
      break;
  }
}

/**
 * Mirrors a batch of log records into `console.*`, coalescing consecutive
 * records at the same level into a single call while preserving order.
 */
export function writeLogBatchToConsole(
  records: readonly LogRecordPayload[],
  target: ConsoleMirrorTarget = console,
): void {
  if (records.length === 0) return;

  let runLevel = records[0].level;
  let runMessages = [stripAnsi(records[0].message)];

  for (let i = 1; i < records.length; i++) {
    const record = records[i];
    const message = stripAnsi(record.message);
    if (record.level === runLevel) {
      runMessages.push(message);
    } else {
      logRunToConsole(target, runLevel, runMessages);
      runLevel = record.level;
      runMessages = [message];
    }
  }

  logRunToConsole(target, runLevel, runMessages);
}

export function formatLogTimestamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  const s = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${h}:${m}:${s}.${ms}`;
}

export function formatLogEntries(entries: readonly AppLogEntry[]): string {
  return entries
    .map(
      (entry) =>
        `${formatLogTimestamp(entry.timestampMs)} ${LogLevel[entry.level].toUpperCase()} ${entry.message}`,
    )
    .join("\n");
}

export function mergeLogEntries(
  current: AppLogEntry[],
  incoming: AppLogEntry[],
  limit = MAX_LOG_ENTRIES,
): AppLogEntry[] {
  if (incoming.length === 0) return current;
  if (limit <= 0) return [];

  const lastCurrentId = current[current.length - 1]?.id ?? -1;
  let strictlyAscendingAfterCurrent = incoming[0].id > lastCurrentId;
  for (let i = 1; strictlyAscendingAfterCurrent && i < incoming.length; i++) {
    if (incoming[i].id <= incoming[i - 1].id) {
      strictlyAscendingAfterCurrent = false;
    }
  }

  if (strictlyAscendingAfterCurrent) {
    if (incoming.length >= limit) {
      return incoming.slice(-limit);
    }
    const overflow = current.length + incoming.length - limit;
    return overflow <= 0 ? current.concat(incoming) : current.slice(overflow).concat(incoming);
  }

  const incomingById = new Map(incoming.map((entry) => [entry.id, entry]));
  const sortedIncoming = [...incomingById.values()].sort((left, right) => left.id - right.id);
  if ((sortedIncoming[0]?.id ?? -1) > lastCurrentId) {
    if (sortedIncoming.length >= limit) {
      return sortedIncoming.slice(-limit);
    }
    const overflow = current.length + sortedIncoming.length - limit;
    return overflow <= 0
      ? current.concat(sortedIncoming)
      : current.slice(overflow).concat(sortedIncoming);
  }

  const byId = new Map(current.map((entry) => [entry.id, entry]));
  for (const entry of sortedIncoming) {
    byId.set(entry.id, entry);
  }
  return [...byId.values()].sort((left, right) => left.id - right.id).slice(-limit);
}
