import { LogLevel } from "@tauri-apps/plugin-log";

export interface AppLogEntry {
  id: number;
  timestampMs: number;
  level: LogLevel;
  message: string;
}

export const MAX_LOG_ENTRIES = 10_000;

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

  const currentLen = current.length;
  const lastCurrentId = currentLen > 0 ? current[currentLen - 1].id : -1;

  // Fast path: single-entry monotonic live append (avoids Map + sort + double copy).
  if (incoming.length === 1) {
    const entry = incoming[0];
    if (entry.id > lastCurrentId) {
      if (currentLen === limit) {
        const next = current.slice();
        next.copyWithin(0, 1);
        next[limit - 1] = entry;
        return next;
      }
      const next = currentLen < limit ? current.slice() : current.slice(currentLen - limit + 1);
      next.push(entry);
      return next;
    }
  }

  // Fast path: strictly increasing incoming batch strictly after current tail.
  if (incoming[0].id > lastCurrentId) {
    let strictlyIncreasing = true;
    for (let i = 1; i < incoming.length; i += 1) {
      if (incoming[i].id <= incoming[i - 1].id) {
        strictlyIncreasing = false;
        break;
      }
    }
    if (strictlyIncreasing) {
      const total = currentLen + incoming.length;
      if (total <= limit) {
        const next = current.slice();
        for (let i = 0; i < incoming.length; i += 1) next.push(incoming[i]);
        return next;
      }
      if (incoming.length >= limit) {
        return incoming.slice(incoming.length - limit);
      }
      const keepFromCurrent = limit - incoming.length;
      const next = current.slice(currentLen - keepFromCurrent);
      for (let i = 0; i < incoming.length; i += 1) next.push(incoming[i]);
      return next;
    }
  }

  const incomingById = new Map<number, AppLogEntry>();
  for (let i = 0; i < incoming.length; i += 1) {
    incomingById.set(incoming[i].id, incoming[i]);
  }
  const sortedIncoming = [...incomingById.values()].sort((left, right) => left.id - right.id);
  if ((sortedIncoming[0]?.id ?? -1) > lastCurrentId) {
    const combined = [...current, ...sortedIncoming];
    return combined.length > limit ? combined.slice(-limit) : combined;
  }

  const byId = new Map<number, AppLogEntry>();
  for (let i = 0; i < currentLen; i += 1) {
    byId.set(current[i].id, current[i]);
  }
  for (let i = 0; i < sortedIncoming.length; i += 1) {
    byId.set(sortedIncoming[i].id, sortedIncoming[i]);
  }
  return [...byId.values()].sort((left, right) => left.id - right.id).slice(-limit);
}
