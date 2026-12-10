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

/**
 * After a webview reload, an in-process Chromecast session may already be active
 * before the lazy `PlaybackRuntime` mounts. When native cast status has not been
 * synced yet, probe `getCastStatus()` directly and stop any active cast session
 * before starting a competing local or external stream.
 */
export async function ensureNativeCastStoppedIfUnknown(options: {
  castStatusKnown: boolean;
  getCastStatus: () => Promise<CastSession | null>;
  stopCast: () => Promise<void>;
}): Promise<boolean> {
  if (options.castStatusKnown) return false;
  let session: CastSession | null = null;
  try {
    session = await options.getCastStatus();
  } catch {
    return false;
  }
  if (!isCastSessionActive(session)) return false;
  await options.stopCast();
  return true;
}
