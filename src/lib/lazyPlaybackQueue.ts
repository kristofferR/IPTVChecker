import type { UseChromecastResult } from "../hooks/useChromecast";
import type { UseStreamPlayerReturn } from "../hooks/useStreamPlayer";
import { isCastSessionActive } from "./cast";
import type {
  ArchivePlayOptions,
  ArchiveSession,
  PlayerState,
  StreamMetadata,
} from "./playbackMeta";
import type { CastMediaRequest, CastSession, ChannelResult, ChromecastDevice } from "./types";

export interface LazyStreamPlayerController {
  playerState: PlayerState;
  errorMessage: string | null;
  volume: number;
  muted: boolean;
  isPaused: boolean;
  isRecovering: boolean;
  recoveryAttempt: number | null;
  recoveryMessage: string | null;
  activeChannelIndex: number | null;
  videoElement: HTMLVideoElement | null;
  streamMetadata: StreamMetadata | null;
  archiveSession: ArchiveSession | null;
  setArchiveSession: (session: ArchiveSession | null) => void;
  resumeArchive: (session: ArchiveSession) => void;
  play: (result: ChannelResult) => void;
  retry: (result: ChannelResult) => void;
  playArchive: (result: ChannelResult, options: ArchivePlayOptions) => void;
  seekArchive: (toEpochS: number) => void;
  goLive: () => void;
  stop: (options?: { preserveArchiveSession?: boolean }) => void;
  togglePause: () => void;
  setVolume: (v: number) => void;
  toggleMute: () => void;
}

export type LazyPlaybackCommand =
  | { kind: "play"; result: ChannelResult; sourceEpoch: number }
  | { kind: "retry"; result: ChannelResult; sourceEpoch: number }
  | { kind: "playArchive"; result: ChannelResult; options: ArchivePlayOptions; sourceEpoch: number }
  | { kind: "resumeArchive"; session: ArchiveSession; sourceEpoch: number }
  | { kind: "seekArchive"; toEpochS: number; sourceEpoch: number }
  | { kind: "goLive"; sourceEpoch: number }
  | { kind: "stop"; options?: { preserveArchiveSession?: boolean } }
  | { kind: "setArchiveSession"; session: ArchiveSession | null; sourceEpoch: number }
  | { kind: "togglePause"; sourceEpoch: number }
  | { kind: "setVolume"; value: number }
  | { kind: "toggleMute" };

const START_KINDS = new Set<LazyPlaybackCommand["kind"]>([
  "play",
  "retry",
  "playArchive",
  "resumeArchive",
]);

function commandSourceEpoch(command: LazyPlaybackCommand): number | null {
  return "sourceEpoch" in command ? command.sourceEpoch : null;
}

/**
 * Buffers playback commands issued before the lazy `PlaybackRuntime` chunk
 * finishes mounting. Coalesces superseding start/stop actions and tags
 * source-bound commands with `sourceEpoch` so switching playlists before the
 * runtime mounts never flushes stale commands onto the new playlist.
 */
export class LazyPlaybackCommandQueue {
  private commands: LazyPlaybackCommand[] = [];

  enqueue(command: LazyPlaybackCommand): void {
    if (command.kind === "stop") {
      // Drop any queued play/seek/pause intents superseded by an explicit stop.
      this.commands = this.commands.filter(
        (existing) => existing.kind === "setVolume" || existing.kind === "toggleMute",
      );
      if (!command.options?.preserveArchiveSession) {
        this.commands.push(command);
      }
      return;
    }

    if (START_KINDS.has(command.kind)) {
      // A newer playback start supersedes any earlier queued start or stop.
      this.commands = this.commands.filter(
        (existing) => !START_KINDS.has(existing.kind) && existing.kind !== "stop",
      );
    }

    this.commands.push(command);
  }

  /** Drops queued playback starts/controls superseded by a live stop, keeping volume/mute. */
  cancelPendingStarts(): void {
    this.commands = this.commands.filter(
      (existing) => existing.kind === "setVolume" || existing.kind === "toggleMute",
    );
  }

  /** Drops source-bound commands from older playlists while keeping source-independent controls. */
  invalidateSource(currentSourceEpoch: number): void {
    this.commands = this.commands.filter((command) => {
      const epoch = commandSourceEpoch(command);
      return epoch === null || epoch === currentSourceEpoch;
    });
  }

  get length(): number {
    return this.commands.length;
  }

  hasPendingStart(currentSourceEpoch?: number): boolean {
    return this.commands.some((command) => {
      if (!START_KINDS.has(command.kind)) return false;
      const epoch = commandSourceEpoch(command);
      return currentSourceEpoch === undefined || epoch === null || epoch === currentSourceEpoch;
    });
  }

  flush(target: UseStreamPlayerReturn, currentSourceEpoch?: number): void {
    if (this.commands.length === 0) return;
    const pending = this.commands;
    this.commands = [];
    for (const command of pending) {
      const epoch = commandSourceEpoch(command);
      if (currentSourceEpoch !== undefined && epoch !== null && epoch !== currentSourceEpoch) {
        continue;
      }
      switch (command.kind) {
        case "play":
          target.play(command.result);
          break;
        case "retry":
          target.retry(command.result);
          break;
        case "playArchive":
          target.playArchive(command.result, command.options);
          break;
        case "resumeArchive":
          target.resumeArchive(command.session);
          break;
        case "seekArchive":
          target.seekArchive(command.toEpochS);
          break;
        case "goLive":
          target.goLive();
          break;
        case "stop":
          target.stop(command.options);
          break;
        case "setArchiveSession":
          target.setArchiveSession(command.session);
          break;
        case "togglePause":
          target.togglePause();
          break;
        case "setVolume":
          target.setVolume(command.value);
          break;
        case "toggleMute":
          target.toggleMute();
          break;
      }
    }
  }

  clear(): void {
    this.commands = [];
  }
}

type PendingCastAction =
  | { kind: "refreshDevices"; resolve: () => void; reject: (err: unknown) => void }
  | {
      kind: "cast";
      device: ChromecastDevice;
      request: CastMediaRequest;
      sourceEpoch: number;
      resolve: () => void;
      reject: (err: unknown) => void;
    }
  | { kind: "stop"; resolve: () => void; reject: (err: unknown) => void };

export class LazyCastActionQueue {
  private actions: PendingCastAction[] = [];

  enqueueRefreshDevices(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.actions.push({ kind: "refreshDevices", resolve, reject });
    });
  }

  enqueueCast(device: ChromecastDevice, request: CastMediaRequest, sourceEpoch = 0): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.actions.push({ kind: "cast", device, request, sourceEpoch, resolve, reject });
    });
  }

  enqueueStop(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.actions.push({ kind: "stop", resolve, reject });
    });
  }

  /** Rejects stale source-bound cast requests when the playlist changes while preserving refresh/stop. */
  invalidateSource(currentSourceEpoch: number): void {
    const remaining: PendingCastAction[] = [];
    for (const action of this.actions) {
      if (action.kind === "cast" && action.sourceEpoch !== currentSourceEpoch) {
        action.reject(new Error("Playlist changed before cast started"));
      } else {
        remaining.push(action);
      }
    }
    this.actions = remaining;
  }

  /** Fails every queued action cleanly if the lazy playback runtime fails to load. */
  failAll(error: unknown): void {
    const pending = this.actions;
    this.actions = [];
    for (const action of pending) {
      action.reject(error);
    }
  }

  flush(target: UseChromecastResult, currentSourceEpoch?: number): void {
    if (this.actions.length === 0) return;
    const pending = this.actions;
    this.actions = [];
    for (const action of pending) {
      switch (action.kind) {
        case "refreshDevices":
          target.refreshDevices().then(action.resolve, action.reject);
          break;
        case "cast":
          if (currentSourceEpoch !== undefined && action.sourceEpoch !== currentSourceEpoch) {
            action.reject(new Error("Playlist changed before cast started"));
            break;
          }
          target.cast(action.device, action.request).then(action.resolve, action.reject);
          break;
        case "stop":
          target.stop().then(action.resolve, action.reject);
          break;
      }
    }
  }
}

export type NativeCastReadiness = "unknown" | "active" | "stopped";

export type NativeCastProbeResult =
  | { status: "active" }
  | { status: "stopped" }
  | { status: "unknown"; error: unknown };

export type CastStopOutcome =
  | { kind: "ready" }
  | { kind: "aborted_stale" }
  | { kind: "failed"; error: unknown };

export type ConnectionCastCheckOutcome =
  | { kind: "active" }
  | { kind: "ready" }
  | { kind: "aborted_stale" }
  | { kind: "unknown"; error: unknown };

/**
 * Tracks native Chromecast session readiness (`"unknown" | "active" | "stopped"`)
 * across cold start and webview reload before `PlaybackRuntime` mounts.
 *
 * - Coalesces concurrent `getCastStatus()` calls into a single in-flight probe.
 * - Versions every authoritative observation (`syncFromRuntime`, `markActive`,
 *   `markStopped`, `stopCast` settlement) so a delayed `null` probe reply can
 *   never overwrite a newer `"active"` observation.
 * - Fails closed when `getCastStatus()` rejects: readiness stays `"unknown"`,
 *   `ensureStoppedForAction` returns `{ kind: "failed", error }`, and
 *   `checkActiveForConnection` returns `{ kind: "unknown", error }`.
 * - Checks `isStillCurrent()` before and after `stopCast()` so stale actions
 *   never stop a cast for an old playlist or start playback after Stop/switch.
 * - Keeps readiness `"active"` and returns `{ kind: "failed" }` if `stopCast()`
 *   rejects, preventing single-connection collisions.
 */
export class NativeCastReadinessController {
  private readiness: NativeCastReadiness = "unknown";
  private version = 0;
  private inFlightProbe: Promise<NativeCastProbeResult> | null = null;

  get state(): NativeCastReadiness {
    return this.readiness;
  }

  syncFromRuntime(session: CastSession | null, statusSynced: boolean): void {
    if (!statusSynced) return;
    this.version += 1;
    this.readiness = isCastSessionActive(session) ? "active" : "stopped";
  }

  markActive(): void {
    this.version += 1;
    this.readiness = "active";
  }

  markStopped(): void {
    this.version += 1;
    this.readiness = "stopped";
  }

  probe(
    getCastStatus: () => Promise<CastSession | null>,
    forceFresh = false,
  ): Promise<NativeCastProbeResult> {
    if (!forceFresh) {
      if (this.readiness === "active") {
        return Promise.resolve({ status: "active" });
      }
      if (this.readiness === "stopped") {
        return Promise.resolve({ status: "stopped" });
      }
      if (this.inFlightProbe) {
        return this.inFlightProbe;
      }
    }
    const probeVersion = this.version;
    const promise = getCastStatus()
      .then<NativeCastProbeResult>((session) => {
        const observed: "active" | "stopped" = isCastSessionActive(session) ? "active" : "stopped";
        if (this.version === probeVersion) {
          this.readiness = observed;
          return { status: observed };
        }
        return this.readiness === "unknown"
          ? { status: "unknown", error: new Error("Cast status probe superseded") }
          : { status: this.readiness };
      })
      .catch<NativeCastProbeResult>((error) => {
        if (this.version === probeVersion) {
          // Keep `"unknown"` on probe failure so a subsequent action retries.
          this.readiness = "unknown";
          return { status: "unknown", error };
        }
        return this.readiness === "unknown"
          ? { status: "unknown", error }
          : { status: this.readiness };
      })
      .finally(() => {
        if (this.inFlightProbe === promise) {
          this.inFlightProbe = null;
        }
      });
    this.inFlightProbe = promise;
    return promise;
  }

  async ensureStoppedForAction(options: {
    getCastStatus: () => Promise<CastSession | null>;
    stopCast: () => Promise<void>;
    isStillCurrent: () => boolean;
  }): Promise<CastStopOutcome> {
    if (!options.isStillCurrent()) {
      return { kind: "aborted_stale" };
    }
    if (this.readiness === "stopped") {
      return { kind: "ready" };
    }
    if (this.readiness === "unknown") {
      const probed = await this.probe(options.getCastStatus);
      if (!options.isStillCurrent()) {
        return { kind: "aborted_stale" };
      }
      // Inspect live readiness (not the captured probe snapshot) so a concurrent
      // `markActive()` landing after `probe()` resolved cannot be bypassed.
      const current = this.state;
      if (current === "stopped") {
        return { kind: "ready" };
      }
      if (current === "unknown") {
        return {
          kind: "failed",
          error:
            probed.status === "unknown"
              ? probed.error
              : new Error("Cast status could not be confirmed"),
        };
      }
    }
    if (!options.isStillCurrent()) {
      return { kind: "aborted_stale" };
    }
    try {
      await options.stopCast();
      this.version += 1;
      this.readiness = "stopped";
    } catch (error) {
      this.version += 1;
      this.readiness = "active";
      return { kind: "failed", error };
    }
    if (!options.isStillCurrent()) {
      return { kind: "aborted_stale" };
    }
    return { kind: "ready" };
  }

  async checkActiveForConnection(options: {
    getCastStatus: () => Promise<CastSession | null>;
    isStillCurrent: () => boolean;
    /** Force a fresh native probe when no live `cast://status` listener is keeping state current. */
    forceFreshProbe?: boolean;
  }): Promise<ConnectionCastCheckOutcome> {
    if (!options.isStillCurrent()) {
      return { kind: "aborted_stale" };
    }
    if (options.forceFreshProbe || this.readiness === "unknown") {
      const probed = await this.probe(options.getCastStatus, options.forceFreshProbe);
      if (!options.isStillCurrent()) {
        return { kind: "aborted_stale" };
      }
      const current = this.state;
      if (current === "active") {
        return { kind: "active" };
      }
      if (current === "stopped") {
        return { kind: "ready" };
      }
      return {
        kind: "unknown",
        error:
          probed.status === "unknown"
            ? probed.error
            : new Error("Cast status could not be confirmed"),
      };
    }
    return this.readiness === "active" ? { kind: "active" } : { kind: "ready" };
  }
}

export async function ensureNativeCastStoppedIfUnknown(options: {
  castStatusKnown: boolean;
  getCastStatus: () => Promise<CastSession | null>;
  stopCast: () => Promise<void>;
}): Promise<boolean> {
  if (options.castStatusKnown) return false;
  const controller = new NativeCastReadinessController();
  const result = await controller.probe(options.getCastStatus);
  if (result.status === "unknown") {
    throw result.error;
  }
  if (result.status !== "active") return false;
  await options.stopCast();
  controller.markStopped();
  return true;
}
