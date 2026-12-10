import type { UseChromecastResult } from "../hooks/useChromecast";
import type { UseStreamPlayerReturn } from "../hooks/useStreamPlayer";
import type {
  ArchivePlayOptions,
  ArchiveSession,
  PlayerState,
  StreamMetadata,
} from "./playbackMeta";
import type { CastMediaRequest, ChannelResult, ChromecastDevice } from "./types";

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
  | { kind: "play"; result: ChannelResult }
  | { kind: "retry"; result: ChannelResult }
  | { kind: "playArchive"; result: ChannelResult; options: ArchivePlayOptions }
  | { kind: "resumeArchive"; session: ArchiveSession }
  | { kind: "seekArchive"; toEpochS: number }
  | { kind: "goLive" }
  | { kind: "stop"; options?: { preserveArchiveSession?: boolean } }
  | { kind: "setArchiveSession"; session: ArchiveSession | null }
  | { kind: "togglePause" }
  | { kind: "setVolume"; value: number }
  | { kind: "toggleMute" };

const START_KINDS = new Set<LazyPlaybackCommand["kind"]>([
  "play",
  "retry",
  "playArchive",
  "resumeArchive",
]);

/**
 * Buffers playback commands issued before the lazy `PlaybackRuntime` chunk
 * finishes mounting. Coalesces superseding start/stop actions so a rapid
 * play -> stop (or play A -> play B) before chunk load behaves identically
 * to an eagerly mounted player.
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

  get length(): number {
    return this.commands.length;
  }

  flush(target: UseStreamPlayerReturn): void {
    if (this.commands.length === 0) return;
    const pending = this.commands;
    this.commands = [];
    for (const command of pending) {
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

  enqueueCast(device: ChromecastDevice, request: CastMediaRequest): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.actions.push({ kind: "cast", device, request, resolve, reject });
    });
  }

  enqueueStop(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.actions.push({ kind: "stop", resolve, reject });
    });
  }

  flush(target: UseChromecastResult): void {
    if (this.actions.length === 0) return;
    const pending = this.actions;
    this.actions = [];
    for (const action of pending) {
      switch (action.kind) {
        case "refreshDevices":
          target.refreshDevices().then(action.resolve, action.reject);
          break;
        case "cast":
          target.cast(action.device, action.request).then(action.resolve, action.reject);
          break;
        case "stop":
          target.stop().then(action.resolve, action.reject);
          break;
      }
    }
  }
}
