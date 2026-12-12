//! Playlist scanning: checking every channel of a playlist and reporting the
//! results as they arrive.
//!
//! Nothing here knows about windows. A scan reports through its [`Host`], so
//! the Tauri commands and the headless CLI drive the same code: claim a scope
//! with [`begin_scan`], then [`PendingScan::run`] it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::commands::history;
use crate::commands::media::ScanClipIndex;
use crate::commands::settings;
use crate::engine::host::Host;
use crate::engine::xtream::apply_xtream_archive_flags_to_results;
use crate::engine::{checker, connectivity, disk, ffmpeg, parser, proxy, resume, stream_proxy};
use crate::error::AppError;
use crate::models::backend_perf::BackendPerfSample;
use crate::models::channel::{Channel, ChannelResult, ChannelStatus};
use crate::models::playlist::PlaylistPreview;
use crate::models::scan::{
    RetryBackoff, ScanConfig, ScanErrorPayload, ScanEvent, ScanProgress, ScanSummary,
};
use crate::models::scan_log::{ChannelDebugLog, ScanDebugLog};
use crate::models::settings::ScreenshotFormat;
use crate::state::AppState;

static NEXT_SCAN_RUN_ID: AtomicU64 = AtomicU64::new(1);
const PROGRESS_EMIT_INTERVAL_MS: u64 = 50;
const CHECKPOINT_FLUSH_INTERVAL_MS: u64 = 250;
const CHECKPOINT_FLUSH_MAX_BATCH: usize = 128;
const RESULT_BATCH_MAX_ITEMS: usize = 64;
const RESUME_REPLAY_BATCH_MAX_ITEMS: usize = 512;
const MIN_SCREENSHOT_DIAGNOSTIC_TIMEOUT_SECS: f64 = 15.0;
const XTREAM_ARCHIVE_SCAN_COMPLETION_TIMEOUT: Duration = Duration::from_secs(2);
static DIAGNOSTIC_URL_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?i)\b(?:https?|rtsps?|rtmps?|rtp|udp|srt)://[^\s'"]+"#).unwrap()
});

/// Wire-compatible borrowed view of `ScanResultBatchPayload` so the event
/// emitter can serialize `&completed_results[start..]` without cloning rows.
#[derive(serde::Serialize)]
struct ScanResultBatchPayloadRef<'a> {
    items: &'a [ChannelResult],
    progress: ScanProgress,
}

#[derive(serde::Serialize)]
struct ScanEventRef<'a, T: serde::Serialize> {
    run_id: &'a str,
    payload: T,
}

#[derive(Debug, Clone)]
pub(crate) struct SharedUrlResult {
    status: ChannelStatus,
    drm_system: Option<String>,
    latency_ms: Option<u64>,
    codec: Option<String>,
    resolution: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    fps: Option<u32>,
    hdr_format: Option<String>,
    video_bitrate: Option<String>,
    audio_bitrate: Option<String>,
    audio_codec: Option<String>,
    audio_channel_layout: Option<String>,
    audio_only: bool,
    screenshot_path: Option<String>,
    screenshot_error_reason: Option<String>,
    probe_error_reason: Option<String>,
    sample_clip: Option<ffmpeg::SampleClip>,
    low_framerate: bool,
    frozen_video: bool,
    low_bitrate: bool,
    stream_url: Option<String>,
    retry_count: Option<u32>,
    error_reason: Option<String>,
    channel_log: ChannelDebugLog,
}

impl SharedUrlResult {
    fn apply_profile(&mut self, bitrate_kbps: Option<u64>, frozen_video: bool) {
        // An empty sample must not erase a bitrate reported by ffprobe.
        if let Some(kbps) = bitrate_kbps {
            self.video_bitrate = Some(format!("{kbps} kbps"));
        }
        self.frozen_video = frozen_video && !self.audio_only;
    }

    fn apply_standalone_profile(&mut self, profile: ffmpeg::BitrateProfile) {
        self.apply_profile(profile.bitrate_kbps, profile.frozen_video);
        self.video_bitrate.get_or_insert_with(|| "N/A".to_string());
    }

    pub(crate) fn dead(
        stream_url: Option<String>,
        latency_ms: Option<u64>,
        retry_count: Option<u32>,
        error_reason: Option<String>,
        channel_log: ChannelDebugLog,
    ) -> Self {
        Self::checked(
            ChannelStatus::Dead,
            None,
            stream_url,
            latency_ms,
            retry_count,
            error_reason,
            channel_log,
        )
    }

    /// A liveness verdict, before any diagnostics have run.
    fn checked(
        status: ChannelStatus,
        drm_system: Option<String>,
        stream_url: Option<String>,
        latency_ms: Option<u64>,
        retry_count: Option<u32>,
        error_reason: Option<String>,
        channel_log: ChannelDebugLog,
    ) -> Self {
        Self {
            status,
            drm_system,
            latency_ms,
            codec: None,
            resolution: None,
            width: None,
            height: None,
            fps: None,
            hdr_format: None,
            video_bitrate: None,
            audio_bitrate: None,
            audio_codec: None,
            audio_channel_layout: None,
            audio_only: false,
            screenshot_path: None,
            screenshot_error_reason: None,
            probe_error_reason: None,
            sample_clip: None,
            low_framerate: false,
            frozen_video: false,
            low_bitrate: false,
            stream_url,
            retry_count,
            error_reason,
            channel_log,
        }
    }
}

/// One probe shared by the rows with the same URL. The row that registered it
/// (the owner) probes first; the others wait until the owner is done, then
/// take its result, or probe themselves if it stopped before probing. So a
/// waiting row never needs the scan slot its owner holds.
struct SharedUrlProbe {
    cell: tokio::sync::OnceCell<Result<(SharedUrlResult, WorkerTiming), AppError>>,
    owner_done: tokio::sync::watch::Sender<bool>,
}

impl SharedUrlProbe {
    fn new() -> Self {
        Self {
            cell: tokio::sync::OnceCell::new(),
            owner_done: tokio::sync::watch::channel(false).0,
        }
    }
}

/// Marks the owner done when dropped, however its task ends.
struct SharedUrlOwner(Arc<SharedUrlProbe>);

impl Drop for SharedUrlOwner {
    fn drop(&mut self) {
        self.0.owner_done.send_replace(true);
    }
}

fn set_screenshot_capture_success(shared: &mut SharedUrlResult, path: String) {
    shared.screenshot_path = Some(path);
    shared.screenshot_error_reason = None;
    shared.channel_log.screenshot_error_reason = None;
}

fn set_screenshot_capture_error(shared: &mut SharedUrlResult, reason: String) {
    shared.screenshot_path = None;
    shared.screenshot_error_reason = Some(reason.clone());
    shared.channel_log.screenshot_error_reason = Some(reason);
}

fn apply_parallel_screenshot_outcome(
    shared: &mut SharedUrlResult,
    outcome: Result<Option<String>, AppError>,
) {
    match outcome {
        Ok(Some(path)) => set_screenshot_capture_success(shared, path),
        Ok(None) | Err(AppError::Cancelled) => {}
        Err(error) => set_screenshot_capture_error(shared, error.to_string()),
    }
}

fn apply_combined_screenshot_outcome(
    shared: &mut SharedUrlResult,
    primary_path: Option<String>,
    primary_error_reason: Option<String>,
    fallback_result: Option<Result<String, AppError>>,
) {
    if let Some(path) = primary_path {
        set_screenshot_capture_success(shared, path);
        return;
    }

    if let Some(result) = fallback_result {
        match result {
            Ok(path) => set_screenshot_capture_success(shared, path),
            Err(AppError::Cancelled) => {}
            Err(error) => set_screenshot_capture_error(shared, error.to_string()),
        }
        return;
    }

    if let Some(reason) = primary_error_reason {
        set_screenshot_capture_error(shared, reason);
    }
}

use crate::urlnorm::canonicalize_stream_url;

/// An alive video stream measured below `min_kbps`. A stream without a
/// measured bitrate is never flagged.
fn is_low_bitrate(shared: &SharedUrlResult, min_kbps: Option<u32>) -> bool {
    let (Some(min), Some(kbps)) = (
        min_kbps,
        ffmpeg::parse_kbps(shared.video_bitrate.as_deref()),
    ) else {
        return false;
    };
    shared.status == ChannelStatus::Alive && !shared.audio_only && kbps < f64::from(min)
}

/// Hand ffmpeg the manifest URL, not the resolved leaf segment: for HLS,
/// verify() descends to a media segment that may have rolled off the live
/// window (404) or lack init context (invalid data). The original channel
/// URL is what the player uses and is what ffmpeg can reliably open.
pub(crate) fn ffmpeg_target_url(channel_url: &str, stream_url: Option<&str>) -> String {
    match stream_url {
        Some(resolved) if checker::is_manifest_url(resolved) => resolved.to_string(),
        _ => channel_url.to_string(),
    }
}

/// Pause before probing a stream again: the scan's backoff, but at least a
/// second. A provider may still hold the connection of the previous attempt
/// or the liveness check, and Dispatcharr answers `Retry-After: 1` while a
/// channel is stopping (ffmpeg does not expose that header).
fn probe_retry_delay(retry_backoff: RetryBackoff, retries_used: u32) -> Duration {
    let secs = match retry_backoff {
        RetryBackoff::None => 1,
        RetryBackoff::Linear => u64::from(retries_used.min(10)),
        RetryBackoff::Exponential => (1u64 << retries_used.saturating_sub(1).min(5)).min(30),
    };
    Duration::from_secs(secs.max(1))
}

/// Per-run configuration and shared handles for checking a single stream URL.
/// Bundles timeouts, retry policy, feature flags, and shared limits so the
/// per-channel call site only adds the URL and screenshot destination.
pub(crate) struct SharedCheckContext<'a> {
    pub(crate) host: &'a dyn Host,
    pub(crate) client: &'a reqwest::Client,
    pub(crate) dns_resolver: Option<&'a checker::CachingDnsResolver>,
    pub(crate) timeout: f64,
    pub(crate) retries: u32,
    pub(crate) retry_backoff: RetryBackoff,
    pub(crate) extended_timeout: Option<f64>,
    pub(crate) user_agent: &'a str,
    pub(crate) cancel: &'a CancellationToken,
    pub(crate) proxy_list: &'a Option<Vec<String>>,
    pub(crate) test_geoblock: bool,
    pub(crate) ffmpeg_ok: bool,
    pub(crate) ffprobe_ok: bool,
    pub(crate) profile_bitrate_flag: bool,
    pub(crate) ffprobe_timeout_secs: f64,
    pub(crate) ffmpeg_bitrate_timeout_secs: f64,
    pub(crate) low_fps_threshold: f64,
    pub(crate) min_video_bitrate_kbps: Option<u32>,
    pub(crate) screenshot_format: ScreenshotFormat,
    pub(crate) diagnostics_semaphore: &'a Arc<Semaphore>,
    pub(crate) single_connection_mode: bool,
    /// Media goes to the app cache, where a rescan's clip supersedes the
    /// channel's previous one. Custom folders hold the user's files.
    pub(crate) prune_superseded_clips: bool,
    pub(crate) low_space_threshold_gb: f64,
    /// One clip written at a time per scan, so each free-space check sees
    /// the space earlier clips already took rather than racing them.
    pub(crate) clip_write_lock: &'a tokio::sync::Mutex<()>,
}

/// What to probe and capture for one stream URL.
struct ProbeTarget<'a> {
    channel_url: &'a str,
    /// The URL handed to ffmpeg; see [`ffmpeg_target_url`].
    target_url: &'a str,
    /// The diagnostics pass is also the liveness check (Dispatcharr).
    dispatcharr_single_pass: bool,
    want_screenshot: bool,
    sample_clip_secs: Option<u32>,
    screenshots_dir: Option<&'a String>,
    screenshot_file_name: &'a str,
}

impl SharedCheckContext<'_> {
    /// Re-checked right before every clip write (after the liveness check,
    /// the diagnostics queue, screenshots, and retry backoff), so workers
    /// approved earlier cannot keep writing clips once space is critical.
    fn has_space_for_clip(&self, dir: &str) -> bool {
        disk::classify_space(std::path::Path::new(dir), self.low_space_threshold_gb)
            != disk::DiskSpaceTier::Critical
    }
}

/// Whether the stream answers, and how long that took to find out (in ms).
/// Diagnostics are left to the caller.
async fn check_liveness(
    ctx: &SharedCheckContext<'_>,
    channel_url: &str,
    dispatcharr_single_pass: bool,
) -> Result<(SharedUrlResult, f64), AppError> {
    let &SharedCheckContext {
        host,
        client,
        dns_resolver,
        timeout,
        retries,
        retry_backoff,
        extended_timeout,
        user_agent,
        cancel,
        proxy_list,
        test_geoblock,
        ffprobe_ok,
        ffprobe_timeout_secs,
        ..
    } = ctx;
    let check_started_at = Instant::now();
    let check_outcome = if dispatcharr_single_pass {
        // Dispatcharr returns 503 while tearing down a channel after its last
        // client disconnects. Do not consume one connection for an HTTP byte
        // check and then race teardown with a second ffmpeg connection. The
        // combined diagnostics pass is both the liveness check and the
        // metadata/screenshot/bitrate probe.
        Ok(checker::ChannelCheckOutcome {
            status: ChannelStatus::Alive,
            stream_url: Some(channel_url.to_string()),
            latency_ms: None,
            retries_used: 0,
            last_error_reason: None,
            drm_system: None,
            debug_log: ChannelDebugLog {
                channel_url: channel_url.to_string(),
                final_verdict: "Alive".to_string(),
                ..ChannelDebugLog::default()
            },
        })
    } else if checker::uses_ffprobe_liveness(channel_url) {
        checker::check_channel_status_with_ffprobe_debug(
            host,
            channel_url,
            ffprobe_timeout_secs,
            retries,
            retry_backoff,
            None,
            ffprobe_ok,
            cancel,
        )
        .await
    } else {
        checker::check_channel_status_with_dns_cache(
            client,
            dns_resolver,
            channel_url,
            timeout,
            retries,
            retry_backoff,
            extended_timeout,
            user_agent,
            cancel,
        )
        .await
    };

    let (
        checked_status,
        stream_url,
        latency_ms,
        retry_count,
        error_reason,
        drm_system,
        mut channel_log,
    ) = match check_outcome {
        Ok(outcome) => (
            outcome.status,
            outcome.stream_url,
            outcome.latency_ms,
            outcome.retries_used,
            outcome.last_error_reason,
            outcome.drm_system,
            outcome.debug_log,
        ),
        Err(AppError::Cancelled) => return Err(AppError::Cancelled),
        Err(error) => (
            ChannelStatus::Dead,
            None,
            None,
            0,
            Some(error.to_string()),
            None,
            ChannelDebugLog {
                channel_url: channel_url.to_string(),
                final_verdict: "Dead".to_string(),
                final_reason: Some(error.to_string()),
                ..ChannelDebugLog::default()
            },
        ),
    };
    let check_ms = check_started_at.elapsed().as_secs_f64() * 1000.0;

    let status = if checked_status == ChannelStatus::Geoblocked && test_geoblock {
        if let Some(proxies) = proxy_list {
            if !proxies.is_empty() {
                proxy::confirm_geoblock(channel_url, proxies, timeout, cancel).await
            } else {
                checked_status
            }
        } else {
            checked_status
        }
    } else {
        checked_status
    };

    channel_log.final_verdict = status.to_string();
    if channel_log.final_reason.is_none() {
        channel_log.final_reason = error_reason.clone();
    }

    Ok((
        SharedUrlResult::checked(
            status,
            // Only alive and DRM-protected streams report a DRM system.
            drm_system.filter(|_| matches!(status, ChannelStatus::Alive | ChannelStatus::Drm)),
            stream_url,
            latency_ms,
            (retry_count > 0).then_some(retry_count),
            error_reason,
            channel_log,
        ),
        check_ms,
    ))
}

/// Metadata, screenshot, sample clip and bitrate over one ffmpeg connection,
/// for providers that count connections. Returns the container bitrate.
async fn probe_over_one_connection(
    ctx: &SharedCheckContext<'_>,
    probe: &ProbeTarget<'_>,
    shared: &mut SharedUrlResult,
    mut diagnostics_permit: Option<OwnedSemaphorePermit>,
) -> Result<Option<u32>, AppError> {
    let &SharedCheckContext {
        host,
        retries,
        retry_backoff,
        user_agent,
        cancel,
        profile_bitrate_flag,
        ffprobe_timeout_secs,
        ffmpeg_bitrate_timeout_secs,
        low_fps_threshold,
        screenshot_format,
        diagnostics_semaphore,
        clip_write_lock,
        ..
    } = ctx;
    let &ProbeTarget {
        channel_url,
        target_url,
        dispatcharr_single_pass,
        want_screenshot,
        sample_clip_secs,
        screenshots_dir,
        screenshot_file_name,
    } = probe;
    let mut format_bitrate_kbps = None;

    // Single-provider: one ffmpeg process for metadata + screenshot + bitrate.
    // Avoids 5XX rejections from single-connection IPTV servers.
    let diag_timeout = if profile_bitrate_flag {
        ffmpeg_bitrate_timeout_secs
    } else if want_screenshot {
        ffprobe_timeout_secs.max(MIN_SCREENSHOT_DIAGNOSTIC_TIMEOUT_SECS)
    } else {
        ffprobe_timeout_secs
    };
    let mut combined_retries_used = 0u32;
    let (combined_result, final_attempt_elapsed) = loop {
        let attempt_started_at = Instant::now();
        let clip_guard = match sample_clip_secs {
            Some(_) => Some(clip_write_lock.lock().await),
            None => None,
        };
        let result = ffmpeg::run_combined_diagnostics(
            host,
            target_url,
            Some(channel_url),
            user_agent,
            screenshots_dir.unwrap_or(&String::new()),
            screenshot_file_name,
            screenshot_format,
            want_screenshot,
            sample_clip_secs
                .filter(|_| screenshots_dir.is_some_and(|dir| ctx.has_space_for_clip(dir))),
            profile_bitrate_flag,
            diag_timeout,
            cancel,
        )
        .await;
        drop(clip_guard);
        let attempt_elapsed = attempt_started_at.elapsed();

        let no_tracks_yet = matches!(
            &result,
            Ok(diag) if !(diag.track_presence.has_audio || diag.track_presence.has_video)
        );
        if !no_tracks_yet || combined_retries_used >= retries {
            break (result, attempt_elapsed);
        }

        combined_retries_used = combined_retries_used.saturating_add(1);
        // The semaphore limits active diagnostics, not channels waiting for
        // a provider to free a connection. Release it during the backoff.
        drop(diagnostics_permit.take());
        tokio::select! {
            _ = cancel.cancelled() => {
                return Err(AppError::Cancelled);
            }
            _ = tokio::time::sleep(probe_retry_delay(retry_backoff, combined_retries_used)) => {}
        }
        diagnostics_permit = tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::Cancelled),
            permit = diagnostics_semaphore.clone().acquire_owned() => permit.ok(),
        };
    };
    if dispatcharr_single_pass {
        shared.latency_ms =
            Some(final_attempt_elapsed.as_millis().min(u128::from(u64::MAX)) as u64);
        shared.retry_count = (combined_retries_used > 0).then_some(combined_retries_used);
    }

    match combined_result {
        Ok(diag) => {
            let has_tracks = diag.track_presence.has_audio || diag.track_presence.has_video;
            if !has_tracks {
                let reason = diag.input_error_reason.clone().unwrap_or_else(|| {
                    "No decodable audio/video tracks reported by ffmpeg".to_string()
                });
                // The Dispatcharr pass is also the liveness check.
                if dispatcharr_single_pass {
                    shared.status = ChannelStatus::Dead;
                    shared.error_reason = Some(reason.clone());
                    shared.channel_log.final_verdict = "Dead".to_string();
                    shared.channel_log.final_reason = Some(reason);
                } else {
                    shared.probe_error_reason = Some(reason);
                }
            }
            shared.audio_only = diag.track_presence.has_audio && !diag.track_presence.has_video;
            if let Some(info) = diag.video_info
                && !shared.audio_only
            {
                shared.codec = Some(info.codec);
                shared.resolution = Some(info.resolution.clone());
                shared.width = info.width;
                shared.height = info.height;
                shared.fps = info.fps;
                shared.hdr_format = info.hdr_format;
                shared.low_framerate = info
                    .fps
                    .map(|fps| (fps as f64) <= low_fps_threshold)
                    .unwrap_or(false);
            }
            if let Some(audio) = diag.audio_info {
                shared.audio_codec = Some(audio.codec);
                shared.audio_bitrate = audio.bitrate_kbps.map(|b| format!("{}", b));
                shared.audio_channel_layout = audio.channel_layout;
            }
            shared.apply_profile(diag.profiled_bitrate_kbps, diag.frozen_video);
            format_bitrate_kbps = diag.format_bitrate_kbps;
            shared.sample_clip = diag.sample_clip;
            shared.channel_log.diagnostics_output = Some(
                crate::models::scan_log::cap_diagnostics_output(diag.diagnostics_output),
            );

            // If an artifact output (e.g. screenshot on an audio-only stream)
            // aborted combined profiling early, fall back to standalone bitrate
            // profiling so we don't lose or corrupt bitrate/freeze metrics.
            if profile_bitrate_flag
                && diag.bitrate_aborted_early
                && has_tracks
                && !dispatcharr_single_pass
                && !cancel.is_cancelled()
                && let Ok(profile) = ffmpeg::profile_bitrate(
                    host,
                    target_url,
                    Some(channel_url),
                    user_agent,
                    ffmpeg_bitrate_timeout_secs,
                    cancel,
                )
                .await
            {
                shared.apply_standalone_profile(profile);
            }

            let png_fallback_result = if diag.screenshot_path.is_none()
                && want_screenshot
                && !dispatcharr_single_pass
                && screenshot_format == ScreenshotFormat::Webp
                && ffmpeg::should_retry_screenshot_as_png(diag.screenshot_error_reason.as_deref())
                && !cancel.is_cancelled()
            {
                Some(
                    ffmpeg::capture_screenshot(
                        host,
                        target_url,
                        Some(channel_url),
                        screenshots_dir.unwrap(),
                        screenshot_file_name,
                        user_agent,
                        ScreenshotFormat::Png,
                        cancel,
                    )
                    .await,
                )
            } else {
                None
            };
            apply_combined_screenshot_outcome(
                shared,
                diag.screenshot_path,
                diag.screenshot_error_reason,
                png_fallback_result,
            );

            // A screenshot output that cannot start (no video track, a
            // missing encoder) aborts the whole combined run, clip
            // included. The stream opened, so record the clip on its own.
            // Dispatcharr is skipped: a second connection right after the
            // first hits its channel teardown.
            if let (Some(secs), Some(dir)) = (sample_clip_secs, screenshots_dir)
                && shared.sample_clip.is_none()
                && has_tracks
                && want_screenshot
                && !dispatcharr_single_pass
                && !cancel.is_cancelled()
            {
                let _clip_guard = clip_write_lock.lock().await;
                if ctx.has_space_for_clip(dir) {
                    shared.sample_clip = ffmpeg::capture_sample_clip(
                        host,
                        target_url,
                        Some(channel_url),
                        dir,
                        screenshot_file_name,
                        user_agent,
                        secs,
                        cancel,
                    )
                    .await
                    .ok();
                }
            }
        }
        Err(AppError::Cancelled) => {
            drop(diagnostics_permit);
            return Err(AppError::Cancelled);
        }
        Err(err) => {
            log::warn!(
                "Combined diagnostics failed for {}: {}",
                stream_proxy::redact_url(target_url),
                err
            );
            if want_screenshot {
                set_screenshot_capture_error(shared, err.to_string());
            }
            if dispatcharr_single_pass {
                shared.status = ChannelStatus::Dead;
                shared.error_reason = Some(err.to_string());
                shared.channel_log.final_verdict = "Dead".to_string();
                shared.channel_log.final_reason = Some(err.to_string());
            } else {
                shared.probe_error_reason = Some(err.to_string());
            }
        }
    }
    drop(diagnostics_permit);
    Ok(format_bitrate_kbps)
}

/// The same diagnostics as separate connections: an ffprobe snapshot (for full
/// JSON metadata parity such as Dolby Vision `side_data_list` and stream
/// bitrate) beside a single combined ffmpeg pass for screenshot + sample clip +
/// bitrate profiling. Returns the container bitrate.
async fn probe_in_parallel(
    ctx: &SharedCheckContext<'_>,
    probe: &ProbeTarget<'_>,
    shared: &mut SharedUrlResult,
    active_semaphore: &Arc<Semaphore>,
    mut diagnostics_permit: Option<OwnedSemaphorePermit>,
) -> Option<u32> {
    let &SharedCheckContext {
        host,
        retries,
        retry_backoff,
        user_agent,
        cancel,
        ffmpeg_ok,
        ffprobe_ok,
        profile_bitrate_flag,
        ffprobe_timeout_secs,
        ffmpeg_bitrate_timeout_secs,
        low_fps_threshold,
        screenshot_format,
        clip_write_lock,
        ..
    } = ctx;
    let &ProbeTarget {
        channel_url,
        target_url,
        want_screenshot,
        sample_clip_secs,
        screenshots_dir,
        screenshot_file_name,
        ..
    } = probe;
    let ffprobe_timeout_duration =
        std::time::Duration::from_secs_f64(ffprobe_timeout_secs.clamp(1.0, 300.0));
    let mut format_bitrate_kbps = None;

    // One probe: its snapshot and, when it found no track, why. None
    // when cancelled.
    let probe_once = || async {
        if !ffprobe_ok {
            return Some((None, None));
        }
        match ffmpeg::collect_probe_snapshot_with_timeout(
            host,
            target_url,
            Some(channel_url),
            cancel,
            Some(ffprobe_timeout_duration),
        )
        .await
        {
            Err(AppError::Cancelled) => None,
            Err(error) => Some((None, Some(error.to_string()))),
            Ok(snapshot)
                if snapshot.track_presence.has_audio || snapshot.track_presence.has_video =>
            {
                Some((Some(snapshot), None))
            }
            Ok(snapshot) => Some((
                Some(snapshot),
                Some("No decodable audio/video tracks reported by ffprobe".to_string()),
            )),
        }
    };

    let run_bitrate = ffprobe_ok && profile_bitrate_flag && ffmpeg_ok;
    // Only media capture may overlap ffprobe. A bitrate-only pass must wait
    // for the probe and its retries to release the provider connection.
    let use_combined_ffmpeg = sample_clip_secs.is_some() || (want_screenshot && run_bitrate);
    let combined_diag_timeout = resolve_combined_diag_timeout(
        run_bitrate,
        want_screenshot,
        sample_clip_secs,
        ffmpeg_bitrate_timeout_secs,
        ffprobe_timeout_secs,
    );
    let run_combined_once = || async {
        if cancel.is_cancelled() {
            return Some(Err(AppError::Cancelled));
        }
        let clip_guard = match sample_clip_secs {
            Some(_) => Some(clip_write_lock.lock().await),
            None => None,
        };
        let effective_clip_secs = sample_clip_secs
            .filter(|_| screenshots_dir.is_some_and(|dir| ctx.has_space_for_clip(dir)));
        if !want_screenshot && effective_clip_secs.is_none() {
            return None;
        }
        let result = ffmpeg::run_combined_diagnostics(
            host,
            target_url,
            Some(channel_url),
            user_agent,
            screenshots_dir.map_or("", String::as_str),
            screenshot_file_name,
            screenshot_format,
            want_screenshot,
            effective_clip_secs,
            run_bitrate,
            combined_diag_timeout,
            cancel,
        )
        .await;
        drop(clip_guard);
        Some(result)
    };

    let (first_probe, screenshot_result, mut combined_media) = if use_combined_ffmpeg {
        // Fold screenshot + sample clip + bitrate/freeze profiling into ONE
        // ffmpeg pass running alongside ffprobe, eliminating 1-2 extra
        // upstream connections and overlapping bitrate sampling with probing.
        let (first_probe, combined_res) = tokio::join!(probe_once(), run_combined_once());
        (first_probe, Ok(None), combined_res)
    } else {
        let screenshot_fut = async {
            if !want_screenshot || cancel.is_cancelled() {
                return Ok(None);
            }
            let dir = screenshots_dir.unwrap();
            ffmpeg::capture_screenshot(
                host,
                target_url,
                Some(channel_url),
                dir,
                screenshot_file_name,
                user_agent,
                screenshot_format,
                cancel,
            )
            .await
            .map(Some)
        };
        let (first_probe, screenshot_result) = tokio::join!(probe_once(), screenshot_fut);
        (first_probe, screenshot_result, None)
    };

    let (mut probe_result, mut probe_failure) = first_probe.unwrap_or((None, None));
    let mut probe_retries_used = 0u32;
    while probe_failure.is_some() && probe_retries_used < retries && !cancel.is_cancelled() {
        probe_retries_used += 1;
        drop(diagnostics_permit.take());
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = tokio::time::sleep(probe_retry_delay(retry_backoff, probe_retries_used)) => {}
        }
        diagnostics_permit = tokio::select! {
            _ = cancel.cancelled() => break,
            permit = active_semaphore.clone().acquire_owned() => permit.ok(),
        };
        let Some(next) = probe_once().await else {
            break;
        };
        (probe_result, probe_failure) = next;
    }
    if let Some(Ok(diag)) = combined_media.as_ref() {
        recover_probe_from_combined(&mut probe_result, &mut probe_failure, diag);
    }
    shared.probe_error_reason = probe_failure;

    let probe_found_tracks = probe_result.as_ref().is_some_and(|snapshot| {
        snapshot.track_presence.has_audio || snapshot.track_presence.has_video
    });
    if let Some(snapshot) = probe_result {
        shared.audio_only = snapshot.track_presence.has_audio && !snapshot.track_presence.has_video;
        if let Some(info) = snapshot.video_info
            && !shared.audio_only
        {
            shared.codec = Some(info.codec);
            shared.resolution = Some(info.resolution);
            shared.width = info.width;
            shared.height = info.height;
            shared.fps = info.fps;
            shared.hdr_format = info.hdr_format;
            shared.low_framerate = info
                .fps
                .map(|fps| (fps as f64) <= low_fps_threshold)
                .unwrap_or(false);
            if let Some(kbps) = info.bitrate_kbps {
                shared.video_bitrate = Some(format!("{kbps} kbps"));
            }
        }
        if let Some(audio) = snapshot.audio_info {
            shared.audio_codec = Some(audio.codec);
            shared.audio_bitrate = audio.bitrate_kbps.map(|b| format!("{}", b));
            shared.audio_channel_layout = audio.channel_layout;
        }
        format_bitrate_kbps = snapshot.format_bitrate_kbps;
        shared.channel_log.diagnostics_output = Some(
            crate::models::scan_log::cap_diagnostics_output(snapshot.ffprobe_output),
        );
    }

    // In mixed playlists where a provider still enforces a 1-connection limit,
    // the concurrent combined ffmpeg pass can lose the connection race to
    // ffprobe and fail to open the stream. Now that ffprobe has closed its
    // connection, retry the combined pass once sequentially.
    if let Some(ref combined_res) = combined_media {
        let combined_open_failed = match combined_res {
            Err(AppError::Cancelled) => false,
            Err(_) => true,
            Ok(diag) => diag.input_error_reason.is_some(),
        };
        if combined_open_failed && probe_found_tracks && !cancel.is_cancelled() {
            log::debug!(
                "Retrying combined ffmpeg diagnostics sequentially after ffprobe for {}",
                stream_proxy::redact_url(target_url)
            );
            combined_media = run_combined_once().await;
        }
    }

    let mut profile_separately = run_bitrate && combined_media.is_none();
    if let Some(combined_result) = combined_media {
        match combined_result {
            Ok(diag) => {
                if run_bitrate {
                    profile_separately = diag.bitrate_aborted_early
                        && (diag.track_presence.has_audio
                            || diag.track_presence.has_video
                            || probe_found_tracks);
                    shared.apply_profile(diag.profiled_bitrate_kbps, diag.frozen_video);
                }
                if format_bitrate_kbps.is_none() {
                    format_bitrate_kbps = diag.format_bitrate_kbps;
                }
                shared.sample_clip = diag.sample_clip;

                let png_fallback_result = if diag.screenshot_path.is_none()
                    && want_screenshot
                    && screenshot_format == ScreenshotFormat::Webp
                    && ffmpeg::should_retry_screenshot_as_png(
                        diag.screenshot_error_reason.as_deref(),
                    )
                    && !cancel.is_cancelled()
                {
                    Some(
                        ffmpeg::capture_screenshot(
                            host,
                            target_url,
                            Some(channel_url),
                            screenshots_dir.unwrap(),
                            screenshot_file_name,
                            user_agent,
                            ScreenshotFormat::Png,
                            cancel,
                        )
                        .await,
                    )
                } else {
                    None
                };
                apply_combined_screenshot_outcome(
                    shared,
                    diag.screenshot_path,
                    diag.screenshot_error_reason,
                    png_fallback_result,
                );

                // If a screenshot failure aborted the combined run before the
                // clip finished, record the clip on its own.
                if let (Some(secs), Some(dir)) = (sample_clip_secs, screenshots_dir)
                    && shared.sample_clip.is_none()
                    && want_screenshot
                    && (diag.track_presence.has_audio || diag.track_presence.has_video)
                    && !cancel.is_cancelled()
                {
                    let _clip_guard = clip_write_lock.lock().await;
                    if ctx.has_space_for_clip(dir) {
                        shared.sample_clip = ffmpeg::capture_sample_clip(
                            host,
                            target_url,
                            Some(channel_url),
                            dir,
                            screenshot_file_name,
                            user_agent,
                            secs,
                            cancel,
                        )
                        .await
                        .ok();
                    }
                }
            }
            Err(AppError::Cancelled) => {}
            Err(err) => {
                log::warn!(
                    "Parallel combined ffmpeg pass failed for {}: {}",
                    stream_proxy::redact_url(target_url),
                    err
                );
                if want_screenshot {
                    set_screenshot_capture_error(shared, err.to_string());
                }
            }
        }
    } else {
        apply_parallel_screenshot_outcome(shared, screenshot_result);
    }

    drop(diagnostics_permit);
    if profile_separately && !cancel.is_cancelled() {
        match ffmpeg::profile_bitrate(
            host,
            target_url,
            Some(channel_url),
            user_agent,
            ffmpeg_bitrate_timeout_secs,
            cancel,
        )
        .await
        {
            Ok(profile) => shared.apply_standalone_profile(profile),
            Err(AppError::Cancelled) => {}
            Err(err) => log::warn!(
                "Bitrate profiling failed for {}: {}",
                stream_proxy::redact_url(target_url),
                err
            ),
        }
    }
    format_bitrate_kbps
}

// A longer combined capture can win a single-slot provider connection while
// ffprobe times out. Keep its real metadata instead of the failed probe result.
fn recover_probe_from_combined(
    probe: &mut Option<ffmpeg::ProbeSnapshot>,
    failure: &mut Option<String>,
    combined: &ffmpeg::CombinedDiagnostics,
) {
    if probe.as_ref().is_some_and(|snapshot| {
        snapshot.track_presence.has_audio || snapshot.track_presence.has_video
    }) || !(combined.track_presence.has_audio || combined.track_presence.has_video)
    {
        return;
    }
    *probe = Some(ffmpeg::ProbeSnapshot {
        track_presence: combined.track_presence,
        video_info: combined.video_info.clone(),
        audio_info: combined.audio_info.clone(),
        format_bitrate_kbps: combined.format_bitrate_kbps,
        ffprobe_output: combined.diagnostics_output.clone(),
    });
    *failure = None;
}

/// Keep mixed-provider clip capture within its normal budget while holding the
/// scan-wide clip lock. An incomplete bitrate sample retries after releasing it.
fn resolve_combined_diag_timeout(
    run_bitrate: bool,
    want_screenshot: bool,
    sample_clip_secs: Option<u32>,
    ffmpeg_bitrate_timeout_secs: f64,
    ffprobe_timeout_secs: f64,
) -> f64 {
    let base = if run_bitrate {
        ffmpeg_bitrate_timeout_secs
    } else {
        ffprobe_timeout_secs
    };
    let timeout = if want_screenshot {
        base.max(MIN_SCREENSHOT_DIAGNOSTIC_TIMEOUT_SECS)
    } else {
        base
    };
    if let Some(secs) = sample_clip_secs {
        timeout.min(f64::from(secs) + ffmpeg::SAMPLE_CLIP_OPEN_GRACE.as_secs_f64())
    } else {
        timeout
    }
}

/// Check one stream URL: liveness first, then (for alive streams) metadata,
/// screenshot, sample clip and bitrate.
pub(crate) async fn compute_shared_url_result(
    ctx: &SharedCheckContext<'_>,
    channel_url: &str,
    skip_screenshots: bool,
    sample_clip_secs: Option<u32>,
    screenshots_dir: Option<&String>,
    screenshot_file_name: &str,
) -> Result<(SharedUrlResult, WorkerTiming), AppError> {
    compute_shared_url_result_inner(
        ctx,
        channel_url,
        skip_screenshots,
        sample_clip_secs,
        screenshots_dir,
        screenshot_file_name,
        None,
        None,
    )
    .await
}

async fn compute_shared_url_result_inner(
    ctx: &SharedCheckContext<'_>,
    channel_url: &str,
    skip_screenshots: bool,
    sample_clip_secs: Option<u32>,
    screenshots_dir: Option<&String>,
    screenshot_file_name: &str,
    probe_semaphore: Option<&Arc<Semaphore>>,
    clip_index: Option<&Arc<ScanClipIndex>>,
) -> Result<(SharedUrlResult, WorkerTiming), AppError> {
    let &SharedCheckContext {
        cancel,
        ffmpeg_ok,
        profile_bitrate_flag,
        min_video_bitrate_kbps,
        diagnostics_semaphore,
        single_connection_mode,
        prune_superseded_clips,
        ..
    } = ctx;
    let dispatcharr_single_pass = ffmpeg_ok && checker::is_dispatcharr_proxy_url(channel_url);
    let (mut shared, check_ms) = check_liveness(ctx, channel_url, dispatcharr_single_pass).await?;
    let mut timing = WorkerTiming {
        check_ms,
        diagnostics_ms: 0.0,
    };

    // A cancel that lands after the check finished must not rewrite a
    // completed verdict (possibly Alive) to Dead — that would emit and
    // checkpoint a lie. Bail with Cancelled so the channel stays unscanned
    // and resume re-checks it, matching the diagnostics cancel paths.
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }

    // Only alive streams get diagnostics. DRM-protected ones are reported
    // distinctly without the expensive part.
    if shared.status != ChannelStatus::Alive {
        return Ok((shared, timing));
    }

    let target_url = ffmpeg_target_url(channel_url, shared.stream_url.as_deref());
    let want_screenshot = !skip_screenshots && ffmpeg_ok && screenshots_dir.is_some();
    let effective_clip_secs = sample_clip_secs.filter(|_| ffmpeg_ok && screenshots_dir.is_some());
    let probe = ProbeTarget {
        channel_url,
        target_url: &target_url,
        dispatcharr_single_pass,
        want_screenshot,
        sample_clip_secs: effective_clip_secs,
        screenshots_dir,
        screenshot_file_name,
    };
    let diagnostics_started_at = Instant::now();
    let is_light_probe_only =
        !want_screenshot && effective_clip_secs.is_none() && !profile_bitrate_flag;
    let use_single_conn = (single_connection_mode || dispatcharr_single_pass) && ffmpeg_ok;
    let active_semaphore = if !use_single_conn && is_light_probe_only {
        probe_semaphore.unwrap_or(diagnostics_semaphore)
    } else {
        diagnostics_semaphore
    };
    let diagnostics_permit = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(AppError::Cancelled),
        permit = active_semaphore.clone().acquire_owned() => permit.ok(),
    };
    let format_bitrate_kbps = if use_single_conn {
        probe_over_one_connection(ctx, &probe, &mut shared, diagnostics_permit).await?
    } else {
        probe_in_parallel(
            ctx,
            &probe,
            &mut shared,
            active_semaphore,
            diagnostics_permit,
        )
        .await
    };

    // Fallback: use format-level bitrate when video_bitrate is missing or N/A.
    if profile_bitrate_flag
        && matches!(shared.video_bitrate.as_deref(), None | Some("N/A"))
        && let Some(fmt_kbps) = format_bitrate_kbps
    {
        let audio_kbps = shared
            .audio_bitrate
            .as_deref()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0);
        let video_kbps = fmt_kbps.saturating_sub(audio_kbps);
        if video_kbps > 0 {
            shared.video_bitrate = Some(format!("{video_kbps} kbps"));
        }
    }
    shared.low_bitrate = profile_bitrate_flag && is_low_bitrate(&shared, min_video_bitrate_kbps);
    // Captures swallow cancellation into a missing artifact. A cancelled
    // channel must stay unscanned so resume re-checks it.
    if cancel.is_cancelled() {
        if let Some(clip) = shared.sample_clip.take() {
            let _ = std::fs::remove_file(&clip.path);
        }
        return Err(AppError::Cancelled);
    }
    // Diagnostics can still demote a channel (Dispatcharr single pass); only
    // alive channels keep a sample clip.
    if shared.status != ChannelStatus::Alive
        && let Some(clip) = shared.sample_clip.take()
    {
        let _ = std::fs::remove_file(&clip.path);
    }
    if let (Some(clip), Some(dir), true) =
        (&shared.sample_clip, screenshots_dir, prune_superseded_clips)
    {
        if let Some(index) = clip_index {
            let stale_paths =
                index.take_superseded_clips(screenshot_file_name, std::path::Path::new(&clip.path));
            if !stale_paths.is_empty() {
                let _ = tokio::task::spawn_blocking(move || {
                    for path in stale_paths {
                        if let Err(error) = std::fs::remove_file(&path) {
                            log::debug!("Failed to remove superseded sample clip: {}", error);
                        }
                    }
                })
                .await;
            }
        } else {
            let dir_path = std::path::PathBuf::from(dir);
            let stem = screenshot_file_name.to_string();
            let keep = std::path::PathBuf::from(&clip.path);
            let _ = tokio::task::spawn_blocking(move || {
                crate::commands::media::remove_other_channel_clips(&dir_path, &stem, &keep);
            })
            .await;
        }
    }
    shared.channel_log.probe_error_reason = shared.probe_error_reason.clone();
    timing.diagnostics_ms = diagnostics_started_at.elapsed().as_secs_f64() * 1000.0;

    Ok((shared, timing))
}

fn try_mark_scan_started(scanning: &mut bool) -> Result<(), AppError> {
    if *scanning {
        return Err(AppError::State("A scan is already in progress".to_string()));
    }
    *scanning = true;
    Ok(())
}

fn mark_scan_finished(scanning: &mut bool) {
    *scanning = false;
}

fn sanitize_scope_suffix(value: &str) -> String {
    let sanitized = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>();
    if sanitized.is_empty() {
        "Any".to_string()
    } else {
        sanitized
    }
}

fn cleanup_resume_files(checkpoint: Option<&CheckpointFiles>) {
    if let Some(checkpoint) = checkpoint {
        let _ = std::fs::remove_file(&checkpoint.log_file);
        let _ = std::fs::remove_file(&checkpoint.checkpoint_file);
    }
}

fn emit_scan_error_event(host: &dyn Host, run_id: &str, message: impl Into<String>) {
    host.emit(
        "scan://error",
        ScanEvent {
            run_id: run_id.to_string(),
            payload: ScanErrorPayload {
                message: message.into(),
            },
        },
    );
}

pub(crate) async fn cancel_scan_token(state: &AppState, scan_scope: &str) {
    let (token, pause_notify) = state
        .with_window_scan_state(scan_scope, |scan_state| {
            (
                scan_state.cancel_token.clone(),
                scan_state.pause_notify.clone(),
            )
        })
        .await;
    if let Some(cancel) = token {
        cancel.cancel();
    }
    pause_notify.notify_waiters();
}

/// Permits for a probe against a connection-limited provider account: the
/// account's slot first, then a scan slot. Waiting for a busy account holds
/// no scan slot, so other providers keep scanning meanwhile.
async fn acquire_account_then_scan(
    account: &Arc<Semaphore>,
    scan: &Arc<Semaphore>,
    cancel: &CancellationToken,
) -> Result<(OwnedSemaphorePermit, OwnedSemaphorePermit), AppError> {
    let account_permit = tokio::select! {
        permit = Arc::clone(account).acquire_owned() => permit.map_err(|_| AppError::Cancelled)?,
        _ = cancel.cancelled() => return Err(AppError::Cancelled),
    };
    let scan_permit = tokio::select! {
        permit = Arc::clone(scan).acquire_owned() => permit.map_err(|_| AppError::Cancelled)?,
        _ = cancel.cancelled() => return Err(AppError::Cancelled),
    };
    Ok((account_permit, scan_permit))
}

/// How often a row waiting on an account Dispatcharr's viewers fill checks
/// again.
const BUSY_ACCOUNT_RECHECK: Duration = Duration::from_secs(5);
/// Probes of a row retried because a viewer held its account.
const BUSY_ACCOUNT_RETRIES: usize = 3;

/// Accounts whose rows wait for Dispatcharr's viewers to free a connection,
/// reported as `scan://accounts-busy`.
struct BusyAccounts {
    host: Arc<dyn Host>,
    run_id: String,
    names: std::sync::Mutex<std::collections::BTreeSet<String>>,
}

impl BusyAccounts {
    fn set(&self, account: &str, busy: bool) {
        let Ok(mut names) = self.names.lock() else {
            return;
        };
        let changed = if busy {
            names.insert(account.to_string())
        } else {
            names.remove(account)
        };
        if changed {
            self.host.emit(
                "scan://accounts-busy",
                ScanEvent {
                    run_id: self.run_id.clone(),
                    payload: names.iter().cloned().collect::<Vec<_>>(),
                },
            );
        }
    }
}

/// Rows queued per provider account, relative to the account's own
/// connection limit: enough to keep its probes busy, never enough to crowd
/// out other accounts.
const ACCOUNT_QUEUE_FACTOR: usize = 2;

struct AccountLane {
    rows: VecDeque<Channel>,
    queue_slots: Arc<Semaphore>,
    account_limit: (i64, usize),
    lane_key: String,
}

/// Dispatch order for a scan. Rows of connection-limited provider accounts
/// (Dispatcharr M3U accounts) sit in per-account lanes with a bounded queue
/// each; the scheduler round-robins across lanes and only waits when every
/// lane with rows left is full. One slow account therefore never blocks rows
/// of other accounts. Playlists without account limits keep their order.
struct DispatchQueue {
    unlimited: VecDeque<Channel>,
    lanes: Vec<AccountLane>,
    cursor: usize,
}

struct DispatchedRow {
    channel: Channel,
    account_queue_slot: Option<OwnedSemaphorePermit>,
    account_limit: Option<(i64, usize)>,
    lane_key: String,
}

impl DispatchQueue {
    fn new(channels: Vec<Channel>) -> Self {
        let mut unlimited = VecDeque::new();
        let mut lanes = Vec::<AccountLane>::new();
        // Account ids are only unique within one Dispatcharr server.
        let mut lane_of = HashMap::<(String, i64), usize>::new();
        for channel in channels {
            match crate::engine::dispatcharr::dispatcharr_connection_limit(&channel.extinf_line) {
                Some((account_id, limit)) => {
                    let server =
                        crate::engine::dispatcharr::dispatcharr_server(&channel.extinf_line);
                    let lane = *lane_of
                        .entry((server.clone(), account_id))
                        .or_insert_with(|| {
                            lanes.push(AccountLane {
                                rows: VecDeque::new(),
                                queue_slots: Arc::new(Semaphore::new(0)),
                                account_limit: (account_id, limit),
                                lane_key: format!("{server}|{account_id}"),
                            });
                            lanes.len() - 1
                        });
                    // If rows for the same account declare conflicting limits,
                    // reconcile to the strictest value before dispatching any row.
                    lanes[lane].account_limit.1 = lanes[lane].account_limit.1.min(limit);
                    lanes[lane].rows.push_back(channel);
                }
                None => unlimited.push_back(channel),
            }
        }
        for lane in &mut lanes {
            lane.queue_slots =
                Arc::new(Semaphore::new(lane.account_limit.1 * ACCOUNT_QUEUE_FACTOR));
        }
        Self {
            unlimited,
            lanes,
            cursor: 0,
        }
    }

    fn has_account_limits(&self) -> bool {
        !self.lanes.is_empty()
    }

    /// Count how many queued rows share each `(canonical_url, lane)` probe key
    /// and retain only keys with duplicates (`count > 1`) so unique-URL scans
    /// allocate zero shared-probe state.
    fn count_probe_keys(&self) -> HashMap<String, usize> {
        let total_rows =
            self.unlimited.len() + self.lanes.iter().map(|lane| lane.rows.len()).sum::<usize>();
        let mut counts = HashMap::with_capacity(total_rows);
        for channel in &self.unlimited {
            let key = canonicalize_stream_url(&channel.url);
            *counts.entry(key).or_insert(0) += 1;
        }
        for lane in &self.lanes {
            for channel in &lane.rows {
                let key = format!(
                    "{}\n{}",
                    canonicalize_stream_url(&channel.url),
                    lane.lane_key
                );
                *counts.entry(key).or_insert(0) += 1;
            }
        }
        counts.retain(|_, count| *count > 1);
        counts
    }

    #[cfg(test)]
    async fn next(
        &mut self,
        cancel: &CancellationToken,
    ) -> Option<(Channel, Option<OwnedSemaphorePermit>)> {
        let row = self.next_row(cancel).await?;
        Some((row.channel, row.account_queue_slot))
    }

    /// The next row to dispatch, with its account queue slot and pre-parsed
    /// account metadata when it belongs to a limited account.
    async fn next_row(&mut self, cancel: &CancellationToken) -> Option<DispatchedRow> {
        // Lane 0 is the unlimited rows, then one lane per account.
        let lane_count = self.lanes.len() + 1;
        for step in 0..lane_count {
            let lane = (self.cursor + step) % lane_count;
            if lane == 0 {
                if let Some(channel) = self.unlimited.pop_front() {
                    self.cursor = (lane + 1) % lane_count;
                    return Some(DispatchedRow {
                        channel,
                        account_queue_slot: None,
                        account_limit: None,
                        lane_key: String::new(),
                    });
                }
                continue;
            }
            let account = &mut self.lanes[lane - 1];
            if account.rows.is_empty() {
                continue;
            }
            if let Ok(slot) = Arc::clone(&account.queue_slots).try_acquire_owned() {
                let channel = account.rows.pop_front()?;
                let account_limit = Some(account.account_limit);
                let lane_key = account.lane_key.clone();
                self.cursor = (lane + 1) % lane_count;
                return Some(DispatchedRow {
                    channel,
                    account_queue_slot: Some(slot),
                    account_limit,
                    lane_key,
                });
            }
        }
        // Every lane with rows left is full: wait for any of them.
        let waiting = self
            .lanes
            .iter()
            .enumerate()
            .filter(|(_, account)| !account.rows.is_empty())
            .map(|(index, account)| {
                let slots = Arc::clone(&account.queue_slots);
                Box::pin(async move { (index, slots.acquire_owned().await) })
            })
            .collect::<Vec<_>>();
        if waiting.is_empty() {
            return None;
        }
        // The lane index is into `lanes`; lane 0 of the cursor is unlimited rows.
        let ((lane, slot), _, _) = tokio::select! {
            ready = futures::future::select_all(waiting) => ready,
            _ = cancel.cancelled() => return None,
        };
        let slot = slot.ok()?;
        let account = &mut self.lanes[lane];
        let channel = account.rows.pop_front()?;
        let account_limit = Some(account.account_limit);
        let lane_key = account.lane_key.clone();
        self.cursor = (lane + 2) % lane_count;
        Some(DispatchedRow {
            channel,
            account_queue_slot: Some(slot),
            account_limit,
            lane_key,
        })
    }
}

fn is_scan_paused_fast(paused_flag: &AtomicBool) -> bool {
    paused_flag.load(Ordering::Acquire)
}

async fn wait_if_paused_fast(
    paused_flag: &AtomicBool,
    pause_notify: &Notify,
    cancel: &CancellationToken,
) -> bool {
    if !paused_flag.load(Ordering::Acquire) {
        return !cancel.is_cancelled();
    }
    loop {
        if cancel.is_cancelled() {
            return false;
        }
        let notified = pause_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if !paused_flag.load(Ordering::Acquire) {
            return true;
        }
        tokio::select! {
            _ = cancel.cancelled() => return false,
            _ = notified => {}
        }
    }
}

/// Stop the scope's scan and drop its log. The window resets this whenever it
/// loads a playlist, so a later scan of selected rows never carries over
/// entries from rows the table no longer shows.
pub(crate) async fn reset_scan_state(state: &AppState, scan_scope: &str) {
    cancel_scan_token(state, scan_scope).await;
    clear_pre_spawn_scan_state(state, scan_scope).await;
    state
        .with_window_scan_state(scan_scope, |scan_state| scan_state.scan_log = None)
        .await;
}

async fn clear_pre_spawn_scan_state(state: &AppState, scan_scope: &str) {
    state
        .with_window_scan_state(scan_scope, |scan_state| {
            mark_scan_finished(&mut scan_state.scanning);
            scan_state.paused = false;
            scan_state.current_run_id = None;
            scan_state.cancel_token = None;
            scan_state.pause_notify.notify_waiters();
        })
        .await;
}

/// Clear scan state only if the current run_id still matches the finishing scan.
/// This prevents a finishing scan from accidentally wiping state that belongs to
/// a new scan that started during the cleanup window.
async fn clear_scan_state_for_run(state: &AppState, scan_scope: &str, finished_run_id: &str) {
    state
        .with_window_scan_state(scan_scope, |scan_state| {
            if scan_state.current_run_id.as_deref() != Some(finished_run_id) {
                return;
            }
            scan_state.current_run_id = None;
            mark_scan_finished(&mut scan_state.scanning);
            scan_state.paused = false;
            scan_state.cancel_token = None;
            scan_state.pause_notify.notify_waiters();
        })
        .await;
}

#[derive(Debug, Default, Clone, Copy)]
struct ScanCounters {
    completed: usize,
    alive: usize,
    dead: usize,
    placeholder: usize,
    geoblocked: usize,
    drm: usize,
    low_framerate: usize,
    mislabeled: usize,
}

#[derive(Debug, Clone)]
struct CompletedScanData {
    summary: ScanSummary,
    results: Vec<ChannelResult>,
    channel_logs: Vec<ChannelDebugLog>,
}

#[derive(Debug, Clone)]
struct WorkerOutput {
    result: ChannelResult,
    channel_log: ChannelDebugLog,
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct WorkerTiming {
    check_ms: f64,
    diagnostics_ms: f64,
}

impl ScanCounters {
    fn apply(&mut self, result: &ChannelResult) {
        match result.status {
            ChannelStatus::Alive => self.alive += 1,
            ChannelStatus::Dead => self.dead += 1,
            ChannelStatus::Placeholder => self.placeholder += 1,
            ChannelStatus::Drm => self.drm += 1,
            ChannelStatus::Geoblocked
            | ChannelStatus::GeoblockedConfirmed
            | ChannelStatus::GeoblockedUnconfirmed => self.geoblocked += 1,
            _ => {}
        }

        if result.low_framerate {
            self.low_framerate += 1;
        }
        if !result.label_mismatches.is_empty() {
            self.mislabeled += 1;
        }
        self.completed += 1;
    }

    fn as_progress(&self, total: usize) -> ScanProgress {
        ScanProgress {
            completed: self.completed,
            total,
            alive: self.alive,
            dead: self.dead,
            placeholder: self.placeholder,
            geoblocked: self.geoblocked,
            drm: self.drm,
        }
    }

    fn as_summary(&self, total: usize) -> ScanSummary {
        ScanSummary {
            total,
            alive: self.alive,
            dead: self.dead,
            placeholder: self.placeholder,
            geoblocked: self.geoblocked,
            drm: self.drm,
            low_framerate: self.low_framerate,
            mislabeled: self.mislabeled,
            playlist_score: None,
        }
    }
}

#[cfg(test)]
fn filter_channels_by_selection(
    channels: &mut Vec<Channel>,
    selected_indices: &Option<Vec<usize>>,
) {
    if let Some(selected_indices) = selected_indices {
        let selected: HashSet<usize> = selected_indices.iter().copied().collect();
        channels.retain(|channel| selected.contains(&channel.index));
    }
}

#[cfg(test)]
fn filter_channels_by_content_type(channels: &mut Vec<Channel>, hide_vod_content: bool) {
    if hide_vod_content {
        channels.retain(|channel| {
            matches!(
                channel.content_type,
                crate::models::channel::ContentType::Live
            )
        });
    }
}

/// The rows of `preview` a scan with `config` checks. Filters before cloning
/// so partial or VOD-filtered scans never deep-copy skipped rows.
pub(crate) fn scannable_channels(preview: &PlaylistPreview, config: &ScanConfig) -> Vec<Channel> {
    let selected: Option<HashSet<usize>> = config
        .selected_indices
        .as_ref()
        .map(|indices| indices.iter().copied().collect());
    preview
        .channels
        .iter()
        .filter(|channel| {
            if let Some(selected) = &selected
                && !selected.contains(&channel.index)
            {
                return false;
            }
            if config.hide_vod_content
                && !matches!(
                    channel.content_type,
                    crate::models::channel::ContentType::Live
                )
            {
                return false;
            }
            // A Dispatcharr channel's no-streams row has nothing to probe.
            !crate::engine::dispatcharr::is_empty_channel_row(&channel.extinf_line)
        })
        .cloned()
        .collect()
}

/// Run ids name the history files, so they have to be unique across
/// processes and launches: every CLI scan is a new process, and several can
/// start in the same moment.
fn next_scan_run_id() -> String {
    format!(
        "scan-run-{}-{}-{}",
        now_epoch_ms(),
        std::process::id(),
        NEXT_SCAN_RUN_ID.fetch_add(1, Ordering::Relaxed)
    )
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn log_scan_summary(outcome: &str, run_id: &str, started_at_epoch_ms: u64, summary: &ScanSummary) {
    let elapsed_secs = now_epoch_ms().saturating_sub(started_at_epoch_ms) as f64 / 1000.0;
    log::info!(
        "Scan {} {} in {:.1}s: total={}, alive={}, dead={}, placeholder={}, geoblocked={}, drm={}",
        run_id,
        outcome,
        elapsed_secs,
        summary.total,
        summary.alive,
        summary.dead,
        summary.placeholder,
        summary.geoblocked,
        summary.drm,
    );
}

pub(crate) async fn record_backend_perf(
    host: &dyn Host,
    state: &Arc<AppState>,
    metric: &str,
    value_ms: f64,
    run_id: Option<&str>,
) {
    if !cfg!(debug_assertions) {
        return;
    }

    let sample = BackendPerfSample {
        metric: metric.to_string(),
        value_ms,
        run_id: run_id.map(str::to_string),
        recorded_at_epoch_ms: now_epoch_ms(),
    };
    state.push_backend_perf_sample(sample.clone()).await;
    host.emit("scan://backend-perf", sample);
}

fn hash_source_metadata(
    path: &str,
    metadata: &std::fs::Metadata,
    hasher: &mut DefaultHasher,
) -> Option<()> {
    path.hash(hasher);
    metadata.len().hash(hasher);
    metadata.modified().ok()?.hash(hasher);
    Some(())
}

fn source_fingerprint(path: &str) -> Option<u64> {
    let metadata = std::fs::metadata(path).ok()?;
    let mut hasher = DefaultHasher::new();

    if metadata.is_dir() {
        "directory".hash(&mut hasher);
        let playlist_paths = parser::find_playlists_in_dir(path).ok()?;
        playlist_paths.len().hash(&mut hasher);
        for playlist_path in playlist_paths {
            let playlist_metadata = std::fs::metadata(&playlist_path).ok()?;
            hash_source_metadata(&playlist_path, &playlist_metadata, &mut hasher)?;
        }
    } else {
        "file".hash(&mut hasher);
        hash_source_metadata(path, &metadata, &mut hasher)?;
    }

    Some(hasher.finish())
}

pub(crate) fn playlist_preview_cache_key_from_parts(
    file_path: &str,
    source_identity: Option<&str>,
    playlist_display_name: Option<&str>,
    group_filter: Option<&str>,
    channel_search: Option<&str>,
) -> String {
    format!(
        "{file_path}|i:{}|n:{}|g:{}|s:{}",
        source_identity.unwrap_or("*"),
        playlist_display_name.unwrap_or("*"),
        group_filter.unwrap_or("*"),
        channel_search.unwrap_or("*")
    )
}

fn playlist_preview_cache_key(config: &ScanConfig) -> String {
    playlist_preview_cache_key_from_parts(
        &config.file_path,
        config.source_identity.as_deref(),
        config.playlist_display_name.as_deref(),
        config.group_filter.as_deref(),
        config.channel_search.as_deref(),
    )
}

pub(crate) async fn seed_cached_playlist_preview(
    host: &dyn Host,
    file_path: &str,
    source_identity: Option<&str>,
    playlist_display_name: Option<&str>,
    group_filter: Option<&str>,
    channel_search: Option<&str>,
    preview: &PlaylistPreview,
) {
    let state = host.app_state();
    let cache_key = playlist_preview_cache_key_from_parts(
        file_path,
        source_identity,
        playlist_display_name,
        group_filter,
        channel_search,
    );
    let source_fingerprint = source_fingerprint(file_path);
    state
        .put_cached_playlist_preview(cache_key, Arc::new(preview.clone()), source_fingerprint)
        .await;
}

async fn parse_playlist_with_cache(
    host: &dyn Host,
    state: &Arc<AppState>,
    config: &ScanConfig,
    run_id: &str,
) -> Result<Arc<PlaylistPreview>, AppError> {
    let source_fingerprint = source_fingerprint(&config.file_path);
    let cache_key = playlist_preview_cache_key(config);
    if let Some(cached) = state
        .get_cached_playlist_preview(&cache_key, source_fingerprint)
        .await
    {
        log::info!(
            "Scan {}: using cached playlist preview for {}",
            run_id,
            config.file_path
        );
        return Ok(cached);
    }

    if config.group_filter.is_some() || config.channel_search.is_some() {
        let full_preview_cache_key = playlist_preview_cache_key_from_parts(
            &config.file_path,
            config.source_identity.as_deref(),
            config.playlist_display_name.as_deref(),
            None,
            None,
        );
        if let Some(full_preview) = state
            .get_cached_playlist_preview(&full_preview_cache_key, source_fingerprint)
            .await
        {
            let filter_started_at = Instant::now();
            let group_filter = config.group_filter.clone();
            let channel_search = config.channel_search.clone();
            let filtered_preview = tokio::task::spawn_blocking(move || {
                parser::filter_playlist_preview(
                    full_preview.as_ref(),
                    &group_filter,
                    &channel_search,
                )
            })
            .await
            .map_err(|err| AppError::Other(format!("Playlist filter task failed: {err}")))??;
            let filter_ms = filter_started_at.elapsed().as_secs_f64() * 1000.0;
            record_backend_perf(
                host,
                state,
                "scan.preflight.filter_cached_ms",
                filter_ms,
                Some(run_id),
            )
            .await;

            log::info!(
                "Scan {}: derived filtered playlist preview from full cache for {}",
                run_id,
                config.file_path
            );
            // Derived previews are cheap to recreate and must not evict the
            // reusable full preview, especially for in-memory provider sources.
            return Ok(Arc::new(filtered_preview));
        }
    }

    let parse_started_at = Instant::now();
    // Parsing a big playlist is seconds of CPU-bound work; keep it off the
    // async runtime that is also driving proxies and event emission.
    let mut preview = {
        let file_path = config.file_path.clone();
        let group_filter = config.group_filter.clone();
        let channel_search = config.channel_search.clone();
        tokio::task::spawn_blocking(move || {
            parser::parse_playlist(&file_path, &group_filter, &channel_search)
        })
        .await
        .map_err(|err| AppError::Other(format!("Playlist parse task failed: {err}")))??
    };
    crate::commands::saved::apply_persisted_playlist_metadata(
        host,
        &mut preview,
        config
            .source_identity
            .as_deref()
            .and_then(|value| value.strip_prefix("saved:")),
        config.playlist_display_name.as_deref(),
    )?;
    let parse_ms = parse_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(
        host,
        state,
        "scan.preflight.parse_ms",
        parse_ms,
        Some(run_id),
    )
    .await;
    let preview = Arc::new(preview);
    state
        .put_cached_playlist_preview(cache_key, Arc::clone(&preview), source_fingerprint)
        .await;
    Ok(preview)
}

async fn emit_channel_result_event(
    host: &dyn Host,
    state: &Arc<AppState>,
    run_id: &str,
    result: &ChannelResult,
) {
    if !host.wants_event("scan://channel-result") {
        return;
    }
    let emit_started_at = Instant::now();
    host.emit(
        "scan://channel-result",
        ScanEventRef {
            run_id,
            payload: result,
        },
    );
    let emit_ms = emit_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(host, state, "scan.event_emit_ms", emit_ms, Some(run_id)).await;
}

async fn emit_progress_event(
    host: &dyn Host,
    state: &Arc<AppState>,
    run_id: &str,
    progress: ScanProgress,
) {
    if !host.wants_event("scan://progress") {
        return;
    }
    let emit_started_at = Instant::now();
    host.emit(
        "scan://progress",
        ScanEventRef {
            run_id,
            payload: progress,
        },
    );
    let emit_ms = emit_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(host, state, "scan.event_emit_ms", emit_ms, Some(run_id)).await;
}

async fn emit_result_batch_event(
    host: &dyn Host,
    state: &Arc<AppState>,
    run_id: &str,
    items: &[ChannelResult],
    progress: ScanProgress,
) -> bool {
    if items.is_empty() || !host.wants_event("scan://channel-results-batch") {
        return false;
    }
    let emit_started_at = Instant::now();
    host.emit(
        "scan://channel-results-batch",
        ScanEventRef {
            run_id,
            payload: ScanResultBatchPayloadRef { items, progress },
        },
    );
    let emit_ms = emit_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(host, state, "scan.event_emit_ms", emit_ms, Some(run_id)).await;
    true
}

async fn flush_checkpoint_entries(
    log_file: &str,
    checkpoint_file: &str,
    pending: &mut Vec<resume::CheckpointWriteEntryWithLog>,
    host: &dyn Host,
    state: &Arc<AppState>,
    run_id: &str,
) {
    if pending.is_empty() {
        return;
    }
    let batch = std::mem::take(pending);
    let log_path = log_file.to_string();
    let checkpoint_path = checkpoint_file.to_string();
    let flush_started_at = Instant::now();
    let flush_result = tokio::task::spawn_blocking(move || {
        resume::write_entries_with_channel_logs_owned(&log_path, &checkpoint_path, batch)
    })
    .await;
    let flush_ms = flush_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(
        host,
        state,
        "scan.checkpoint_flush_ms",
        flush_ms,
        Some(run_id),
    )
    .await;

    match flush_result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            log::warn!("Failed to flush checkpoint batch for {}: {}", run_id, error);
        }
        Err(error) => {
            log::warn!(
                "Checkpoint writer task join failure for {}: {}",
                run_id,
                error
            );
        }
    }
}

async fn run_checkpoint_writer(
    mut rx: tokio::sync::mpsc::Receiver<resume::CheckpointWriteEntryWithLog>,
    log_file: String,
    checkpoint_file: String,
    host: Arc<dyn Host>,
    state: Arc<AppState>,
    run_id: String,
) {
    let mut pending =
        Vec::<resume::CheckpointWriteEntryWithLog>::with_capacity(CHECKPOINT_FLUSH_MAX_BATCH);
    let mut ticker = tokio::time::interval(std::time::Duration::from_millis(
        CHECKPOINT_FLUSH_INTERVAL_MS,
    ));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            maybe_entry = rx.recv() => {
                match maybe_entry {
                    Some(entry) => {
                        pending.push(entry);
                        if pending.len() >= CHECKPOINT_FLUSH_MAX_BATCH {
                            flush_checkpoint_entries(
                                &log_file,
                                &checkpoint_file,
                                &mut pending,
                                host.as_ref(),
                                &state,
                                &run_id,
                            )
                            .await;
                        }
                    }
                    None => {
                        break;
                    }
                }
            }
            _ = ticker.tick() => {
                flush_checkpoint_entries(
                    &log_file,
                    &checkpoint_file,
                    &mut pending,
                    host.as_ref(),
                    &state,
                    &run_id,
                )
                .await;
            }
        }
    }

    flush_checkpoint_entries(
        &log_file,
        &checkpoint_file,
        &mut pending,
        host.as_ref(),
        &state,
        &run_id,
    )
    .await;
}

/// Where a scan records its results as it goes, so an interrupted one can
/// be resumed.
struct CheckpointFiles {
    log_file: String,
    checkpoint_file: String,
}

/// Resume/checkpoint state derived from the on-disk files for a scan scope.
struct ResumeState {
    /// `None` for a scan that neither resumes nor can be resumed: it leaves
    /// the files of other scans of this playlist alone.
    checkpoint: Option<CheckpointFiles>,
    resumed_entries: Vec<resume::CheckpointResumeEntry>,
    base_name: String,
    scope_suffix: String,
}

fn refresh_resumed_playlist_metadata(
    entries: &mut [resume::CheckpointResumeEntry],
    channels: &[Channel],
) {
    if entries.is_empty() {
        return;
    }
    let channels_by_index: HashMap<usize, &Channel> = channels
        .iter()
        .map(|channel| (channel.index, channel))
        .collect();

    for entry in entries {
        if let Some(channel) = channels_by_index.get(&entry.result.index) {
            entry.result.playlist = channel.playlist.clone();
            entry.result.tvg_id = channel.tvg_id.clone();
            entry.result.catchup = channel.catchup.clone();
            entry.result.catchup_days = channel.catchup_days;
            entry.result.catchup_source = channel.catchup_source.clone();
            entry.result.extinf_line = channel.extinf_line.clone();
        }
    }
}

/// Derive the resume file paths for this scan scope, load any checkpoint
/// entries that match the current channel set, and prune already-checked
/// channels from `channels`. Starts fresh (truncates the log and removes the
/// checkpoint) when nothing is resumable. With `resume` off, the files are
/// neither read nor written.
async fn load_resume_state(
    host: &dyn Host,
    state: &Arc<AppState>,
    config: &ScanConfig,
    run_id: &str,
    channels: &mut Vec<Channel>,
    resume: bool,
) -> ResumeState {
    let resume_started_at = Instant::now();
    let playlist_path = std::path::Path::new(&config.file_path);
    let base_name = playlist_path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let playlist_dir = playlist_path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| ".".to_string());

    let group_suffix = config
        .group_filter
        .as_deref()
        .map(sanitize_scope_suffix)
        .unwrap_or_else(|| "AllGroups".to_string());
    let search_suffix = config
        .channel_search
        .as_deref()
        .map(sanitize_scope_suffix)
        .unwrap_or_else(|| "AllChannels".to_string());
    let scope_suffix = format!("{}_{}", group_suffix, search_suffix);

    let log_file = format!(
        "{}/{}_{}_checklog.txt",
        playlist_dir, base_name, scope_suffix
    );
    let checkpoint_file = format!(
        "{}/{}_{}_checkpoint.jsonl",
        playlist_dir, base_name, scope_suffix
    );

    if !resume {
        return ResumeState {
            checkpoint: None,
            resumed_entries: Vec::new(),
            base_name,
            scope_suffix,
        };
    }

    let checkpoint_entries = {
        let checkpoint_file = checkpoint_file.clone();
        tokio::task::spawn_blocking(move || resume::load_checkpoint_entries(&checkpoint_file))
            .await
            .unwrap_or_default()
    };
    let resumed_entries = if checkpoint_entries.is_empty() {
        Vec::new()
    } else {
        let channel_indices: HashSet<usize> =
            channels.iter().map(|channel| channel.index).collect();
        let mut resumed = checkpoint_entries
            .into_iter()
            .filter(|entry| channel_indices.contains(&entry.result.index))
            .collect::<Vec<_>>();
        resumed.sort_by_key(|entry| entry.result.index);
        refresh_resumed_playlist_metadata(&mut resumed, channels);
        resumed
    };

    if resumed_entries.is_empty() {
        let log_file_clone = log_file.clone();
        let checkpoint_file_clone = checkpoint_file.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = std::fs::write(&log_file_clone, "");
            let _ = std::fs::remove_file(&checkpoint_file_clone);
        })
        .await;
    } else {
        let resumed_indices: HashSet<usize> = resumed_entries
            .iter()
            .map(|entry| entry.result.index)
            .collect();
        channels.retain(|channel| !resumed_indices.contains(&channel.index));
        log::info!(
            "Resuming scan {} with {} completed channels and {} remaining",
            run_id,
            resumed_entries.len(),
            channels.len()
        );
    }
    let resume_ms = resume_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(
        host,
        state,
        "scan.preflight.resume_load_ms",
        resume_ms,
        Some(run_id),
    )
    .await;

    ResumeState {
        checkpoint: Some(CheckpointFiles {
            log_file,
            checkpoint_file,
        }),
        resumed_entries,
        base_name,
        scope_suffix,
    }
}

/// Load the proxy list when geoblock testing is enabled and a proxy file is
/// configured. A configured-but-unreadable file aborts the scan.
fn load_proxy_list_if_configured(config: &ScanConfig) -> Result<Option<Vec<String>>, AppError> {
    if !config.test_geoblock {
        return Ok(None);
    }
    let Some(ref proxy_file) = config.proxy_file else {
        return Ok(None);
    };
    match proxy::load_proxy_list(proxy_file) {
        Ok(proxy_list) => {
            log::info!("Loaded {} proxies from {}", proxy_list.len(), proxy_file);
            Ok(Some(proxy_list))
        }
        Err(error) => {
            log::error!("Failed to load proxy file '{}': {}", proxy_file, error);
            Err(AppError::Other(format!(
                "Failed to load proxy file '{}': {}",
                proxy_file, error
            )))
        }
    }
}

/// Resolve and create the screenshots directory for this run (app temp cache
/// by default, or a user-specified folder), write the eviction metadata, and
/// evict old cached runs per the retention policy. Returns `None` when
/// neither screenshots nor sample clips are captured, or ffmpeg is unavailable.
async fn prepare_screenshots_dir(
    host: &dyn Host,
    config: &ScanConfig,
    base_name: &str,
    scope_suffix: &str,
    scan_started_at_epoch_ms: u64,
    screenshot_retention_count: u32,
    ffmpeg_available: bool,
) -> Result<Option<String>, AppError> {
    if (config.skip_screenshots && !config.auto_capture_sample_clips) || !ffmpeg_available {
        return Ok(None);
    }

    let using_custom_screenshots_dir = config.screenshots_dir.is_some();
    let dir = match config.screenshots_dir.clone() {
        Some(d) => d,
        None => {
            host.temp_dir()
                .join("iptv-checker-screenshots")
                // The readable suffix drops punctuation, so filters like
                // "News-HD" and "News HD" collide. Key the folder on the exact
                // source and scope so scans, and post-scan sweeps, stay apart.
                .join(format!(
                    "{}_{}_{}",
                    base_name,
                    scope_suffix,
                    crate::commands::media::source_key(&format!(
                        "{}\n{}\n{}\n{}",
                        config
                            .source_identity
                            .as_deref()
                            .unwrap_or(&config.file_path),
                        config.group_filter.as_deref().unwrap_or_default(),
                        config.channel_search.as_deref().unwrap_or_default(),
                        config.hide_vod_content
                    ))
                ))
                .to_string_lossy()
                .to_string()
        }
    };
    {
        let dir_clone = dir.clone();
        tokio::task::spawn_blocking(move || std::fs::create_dir_all(&dir_clone))
            .await
            .map_err(|e| AppError::Other(format!("Failed to create screenshots directory: {}", e)))?
            .map_err(|e| {
                AppError::Other(format!("Failed to create screenshots directory: {}", e))
            })?;
    }

    // Write scan metadata for eviction logic
    if !using_custom_screenshots_dir {
        let meta = serde_json::json!({
            "scan_started_at_epoch_ms": scan_started_at_epoch_ms,
            "source_identity": config.source_identity.clone().unwrap_or_default(),
            "playlist_file": config.file_path.clone(),
        });
        let meta_path = std::path::Path::new(&dir).join(".scan-meta.json");
        let meta_str = meta.to_string();
        match tokio::task::spawn_blocking(move || std::fs::write(&meta_path, meta_str)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => log::warn!("Failed to write scan metadata: {}", error),
            Err(error) => log::warn!("Failed to write scan metadata (join): {}", error),
        }

        // Pre-scan eviction: remove old dirs per retention policy off the async worker
        let cache_root = std::path::Path::new(&dir)
            .parent()
            .unwrap_or_else(|| std::path::Path::new(&dir))
            .to_path_buf();
        let current_dir_name = std::path::Path::new(&dir)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let mut keep = HashSet::new();
        keep.insert(current_dir_name);
        let freed = tokio::task::spawn_blocking(move || {
            settings::evict_old_screenshot_dirs(&cache_root, &keep, screenshot_retention_count)
        })
        .await
        .unwrap_or(0);
        if freed > 0 {
            log::info!(
                "Pre-scan eviction freed {} bytes of screenshot cache",
                freed
            );
        }
    }

    settings::register_media_root(host, std::path::Path::new(&dir));
    Ok(Some(dir))
}

/// When enough consecutive network-level failures have accumulated, verify
/// connectivity and, if offline, emit `scan://network-paused` and block until
/// the network recovers (emitting `scan://network-resumed` afterwards).
/// Returns false when cancelled while waiting for recovery.
async fn pause_if_network_down(
    host: &dyn Host,
    run_id: &str,
    cancel: &CancellationToken,
    consecutive_net_failures: &AtomicU32,
) -> bool {
    if consecutive_net_failures.load(Ordering::Relaxed)
        < connectivity::CONSECUTIVE_FAILURE_THRESHOLD
    {
        return true;
    }

    if !connectivity::check_connectivity().await {
        log::warn!("Network connectivity lost — pausing scan until recovery");
        host.emit(
            "scan://network-paused",
            ScanEvent {
                run_id: run_id.to_string(),
                payload: (),
            },
        );
        let recovered = connectivity::wait_for_connectivity_recovery(cancel).await;
        if !recovered {
            return false; // cancelled while waiting
        }
        log::info!("Network connectivity restored — resuming scan");
        host.emit(
            "scan://network-resumed",
            ScanEvent {
                run_id: run_id.to_string(),
                payload: (),
            },
        );
    }
    consecutive_net_failures.store(0, Ordering::Relaxed);
    true
}

/// Halves a counter atomically. `fetch_update` is deprecated on stable, while
/// its replacement `try_update` is still unstable on the fuzz job's nightly.
fn halve(counter: &AtomicU32) {
    let mut current = counter.load(Ordering::Relaxed);
    while let Err(actual) =
        counter.compare_exchange_weak(current, current / 2, Ordering::Relaxed, Ordering::Relaxed)
    {
        current = actual;
    }
}

/// Adaptive concurrency throttle — workers report pressure signals (timeouts,
/// HTTP 429s, retries) versus clean successes, and the dispatch loop delays
/// new work when the pressure ratio climbs. Emits `scan://adaptive-throttle`
/// events on engage/disengage transitions.
#[derive(Clone)]
struct AdaptiveThrottle {
    timeout_pressure: Arc<AtomicU32>,
    success_count: Arc<AtomicU32>,
    engaged: Arc<AtomicBool>,
}

impl AdaptiveThrottle {
    fn new() -> Self {
        Self {
            timeout_pressure: Arc::new(AtomicU32::new(0)),
            success_count: Arc::new(AtomicU32::new(0)),
            engaged: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Worker-side: record whether a completed channel showed server pressure.
    fn record_outcome(&self, pressure: bool) {
        if pressure {
            self.timeout_pressure.fetch_add(1, Ordering::Relaxed);
        } else {
            self.success_count.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Dispatcher-side: sleep before dispatching the next channel when servers
    /// show pressure; decays the counters so the ratio tracks recent behavior.
    async fn before_dispatch(&self, host: &dyn Host, run_id: &str) {
        let pressure = self.timeout_pressure.load(Ordering::Relaxed);
        let successes = self.success_count.load(Ordering::Relaxed);
        let total_so_far = pressure + successes;
        if total_so_far < 25 {
            return;
        }

        let pressure_ratio = pressure as f64 / total_so_far as f64;
        let delay_ms = if pressure_ratio > 0.5 {
            1000u64
        } else if pressure_ratio > 0.3 {
            300
        } else if pressure_ratio > 0.15 {
            50
        } else {
            0
        };

        if delay_ms > 0 {
            if !self.engaged.swap(true, Ordering::Relaxed) {
                log::info!(
                    "Adaptive throttle engaged: pressure_ratio={:.2} ({}/{} channels), delay={}ms",
                    pressure_ratio,
                    pressure,
                    total_so_far,
                    delay_ms
                );
                host.emit(
                    "scan://adaptive-throttle",
                    ScanEvent {
                        run_id: run_id.to_string(),
                        payload: serde_json::json!({
                            "engaged": true,
                            "pressure_ratio": pressure_ratio,
                            "delay_ms": delay_ms,
                        }),
                    },
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        } else if self.engaged.swap(false, Ordering::Relaxed) {
            log::info!(
                "Adaptive throttle disengaged: pressure_ratio={:.2}",
                pressure_ratio
            );
            host.emit(
                "scan://adaptive-throttle",
                ScanEvent {
                    run_id: run_id.to_string(),
                    payload: serde_json::json!({
                        "engaged": false,
                        "pressure_ratio": pressure_ratio,
                        "delay_ms": 0,
                    }),
                },
            );
        }

        // Decay pressure counters periodically to make the system responsive to changes
        if total_so_far > 100 {
            halve(&self.timeout_pressure);
            halve(&self.success_count);
        }
    }
}

/// Disk-space guard for media capture (screenshots and sample clips). Every
/// 20 channels (every channel when capturing clips) it re-checks free space
/// on the media volume, evicting old cached runs (app cache only) when space
/// is low and pausing capture (emitting `scan://screenshots-paused` once) when
/// space is critical. Cloned into each worker task.
#[derive(Clone)]
struct ScreenshotDiskGuard {
    paused: Arc<AtomicBool>,
    paused_emitted: Arc<AtomicBool>,
    check_counter: Arc<AtomicUsize>,
    /// Channels between free-space checks. Screenshots are small, but a
    /// clip can take hundreds of MB, so clip scans check every channel.
    check_interval: usize,
    eviction_in_progress: Arc<AtomicBool>,
    using_custom_dir: bool,
    low_space_threshold_gb: f64,
}

impl ScreenshotDiskGuard {
    fn new(using_custom_dir: bool, low_space_threshold_gb: f64, captures_clips: bool) -> Self {
        Self {
            paused: Arc::new(AtomicBool::new(false)),
            paused_emitted: Arc::new(AtomicBool::new(false)),
            check_counter: Arc::new(AtomicUsize::new(0)),
            check_interval: if captures_clips { 1 } else { 20 },
            eviction_in_progress: Arc::new(AtomicBool::new(false)),
            using_custom_dir,
            low_space_threshold_gb,
        }
    }

    fn pause_and_emit(&self, host: &dyn Host, run_id: &str) {
        self.paused.store(true, Ordering::Relaxed);
        if !self.paused_emitted.swap(true, Ordering::Relaxed) {
            host.emit(
                "scan://screenshots-paused",
                ScanEvent {
                    run_id: run_id.to_string(),
                    payload: (),
                },
            );
        }
    }

    /// Decide whether this channel should skip media capture, re-checking
    /// disk space every `check_interval` channels on a blocking thread.
    async fn effective_skip(
        &self,
        host: &dyn Host,
        run_id: &str,
        skip_media: bool,
        screenshots_dir: Option<&String>,
    ) -> bool {
        if skip_media || self.paused.load(Ordering::Relaxed) {
            return true;
        }
        let count = self.check_counter.fetch_add(1, Ordering::Relaxed);
        if !count.is_multiple_of(self.check_interval) {
            return false;
        }
        let Some(dir) = screenshots_dir else {
            return false;
        };
        let dir_owned = dir.clone();
        let threshold = self.low_space_threshold_gb;
        let tier = tokio::task::spawn_blocking(move || {
            disk::classify_space(std::path::Path::new(&dir_owned), threshold)
        })
        .await
        .unwrap_or(disk::DiskSpaceTier::Plenty);

        match tier {
            disk::DiskSpaceTier::Critical => {
                self.pause_and_emit(host, run_id);
                true
            }
            // A custom folder is the user's, so never evict from it; it still
            // pauses on critical space above.
            disk::DiskSpaceTier::Low if self.using_custom_dir => false,
            disk::DiskSpaceTier::Low => {
                // Try eviction if not already running
                if self.eviction_in_progress.swap(true, Ordering::Relaxed) {
                    return false;
                }
                let dir_owned = dir.clone();
                let eviction_flag = Arc::clone(&self.eviction_in_progress);
                let (freed, tier_after) = tokio::task::spawn_blocking(move || {
                    let dir_path = std::path::Path::new(dir_owned.as_str());
                    let cache_root = dir_path.parent().unwrap_or(dir_path);
                    let freed =
                        settings::evict_for_disk_space(cache_root, dir_owned.as_str(), threshold);
                    let tier_after = disk::classify_space(dir_path, threshold);
                    eviction_flag.store(false, Ordering::Relaxed);
                    (freed, tier_after)
                })
                .await
                .unwrap_or_else(|_| {
                    self.eviction_in_progress.store(false, Ordering::Relaxed);
                    (0, disk::DiskSpaceTier::Plenty)
                });
                if freed > 0 {
                    log::info!("Disk space eviction freed {} bytes", freed);
                }
                if matches!(tier_after, disk::DiskSpaceTier::Critical) {
                    self.pause_and_emit(host, run_id);
                    true
                } else {
                    false
                }
            }
            _ => false,
        }
    }
}

/// Accumulates channel results and forwards them to the frontend, batching
/// `scan://channel-results-batch` events (when the client supports them) from
/// slices of `completed_results` (avoiding per-result cloning) and throttling
/// `scan://progress` emissions.
struct ScanEventEmitter {
    host: Arc<dyn Host>,
    state: Arc<AppState>,
    run_id: String,
    total: usize,
    batch_events_enabled: bool,
    counters: ScanCounters,
    completed_results: Vec<ChannelResult>,
    channel_logs: Vec<ChannelDebugLog>,
    pending_batch_start: usize,
    last_progress_emit: Instant,
}

impl ScanEventEmitter {
    fn new(
        host: Arc<dyn Host>,
        state: Arc<AppState>,
        run_id: String,
        total: usize,
        batch_events_enabled: bool,
    ) -> Self {
        Self {
            host,
            state,
            run_id,
            total,
            batch_events_enabled,
            counters: ScanCounters::default(),
            completed_results: Vec::with_capacity(total),
            channel_logs: Vec::with_capacity(total),
            pending_batch_start: 0,
            last_progress_emit: Instant::now()
                .checked_sub(std::time::Duration::from_millis(PROGRESS_EMIT_INTERVAL_MS))
                .unwrap_or_else(Instant::now),
        }
    }

    async fn flush_pending_batch(&mut self) -> bool {
        if !self.batch_events_enabled || self.pending_batch_start >= self.completed_results.len() {
            return false;
        }
        let start = self.pending_batch_start;
        self.pending_batch_start = self.completed_results.len();
        emit_result_batch_event(
            self.host.as_ref(),
            &self.state,
            &self.run_id,
            &self.completed_results[start..],
            self.counters.as_progress(self.total),
        )
        .await
    }

    /// Record one completed channel and emit it (batched or as a single
    /// `scan://channel-result`), plus a throttled progress event.
    async fn ingest_with_batch_limit(
        &mut self,
        result: ChannelResult,
        channel_log: Option<ChannelDebugLog>,
        batch_limit: usize,
    ) {
        self.counters.apply(&result);
        self.completed_results.push(result);
        if let Some(channel_log) = channel_log {
            self.channel_logs.push(channel_log);
        }
        if self.batch_events_enabled {
            if self.completed_results.len() - self.pending_batch_start >= batch_limit {
                let emitted = self.flush_pending_batch().await;
                if emitted {
                    self.last_progress_emit = Instant::now();
                }
            }
        } else {
            let last = self.completed_results.last().expect("just pushed");
            emit_channel_result_event(self.host.as_ref(), &self.state, &self.run_id, last).await;
        }

        if self.last_progress_emit.elapsed().as_millis() as u64 >= PROGRESS_EMIT_INTERVAL_MS {
            self.flush_pending_and_emit_progress().await;
            self.last_progress_emit = Instant::now();
        }
    }

    async fn ingest(&mut self, result: ChannelResult, channel_log: Option<ChannelDebugLog>) {
        self.ingest_with_batch_limit(result, channel_log, RESULT_BATCH_MAX_ITEMS)
            .await;
    }

    /// Flush any pending result batch, then emit `scan://progress` unless the
    /// batch payload already carried progress to a batch-consuming host.
    async fn flush_pending_and_emit_progress(&mut self) {
        let emitted_batch = self.flush_pending_batch().await;
        if !emitted_batch || !self.host.wants_event("scan://channel-results-batch") {
            emit_progress_event(
                self.host.as_ref(),
                &self.state,
                &self.run_id,
                self.counters.as_progress(self.total),
            )
            .await;
        }
    }

    /// Emit the trailing batch plus a final progress event and hand back the
    /// accumulated scan data.
    async fn finish(mut self) -> CompletedScanData {
        self.flush_pending_and_emit_progress().await;
        CompletedScanData {
            summary: self.counters.as_summary(self.total),
            results: self.completed_results,
            channel_logs: self.channel_logs,
        }
    }
}

/// Event-emitter task body: replay resumed checkpoint entries, then stream
/// worker outputs until the channel closes, and return the completed data.
async fn run_event_emitter(
    host: Arc<dyn Host>,
    state: Arc<AppState>,
    run_id: String,
    total: usize,
    scan_started_at_epoch_ms: u64,
    batch_events_enabled: bool,
    resumed_entries: Vec<resume::CheckpointResumeEntry>,
    mut rx: tokio::sync::mpsc::Receiver<WorkerOutput>,
) -> CompletedScanData {
    let mut emitter = ScanEventEmitter::new(host, state, run_id, total, batch_events_enabled);
    let mut first_result_emitted = false;

    if !resumed_entries.is_empty() {
        for resumed_entry in resumed_entries {
            emitter
                .ingest_with_batch_limit(
                    resumed_entry.result,
                    resumed_entry.channel_log,
                    RESUME_REPLAY_BATCH_MAX_ITEMS,
                )
                .await;
        }
        emitter.flush_pending_and_emit_progress().await;
        emitter.last_progress_emit = Instant::now();
    }

    while let Some(worker) = rx.recv().await {
        if !first_result_emitted {
            first_result_emitted = true;
            let time_to_first_ms = now_epoch_ms().saturating_sub(scan_started_at_epoch_ms) as f64;
            record_backend_perf(
                emitter.host.as_ref(),
                &emitter.state,
                "scan.time_to_first_result_ms",
                time_to_first_ms,
                Some(&emitter.run_id),
            )
            .await;
        }

        emitter
            .ingest(worker.result, Some(worker.channel_log))
            .await;
    }

    emitter.finish().await
}

/// Feed a finished channel's outcome into the connectivity and adaptive
/// throttle trackers.
fn track_worker_signals(
    shared: &SharedUrlResult,
    consecutive_net_failures: &AtomicU32,
    adaptive_throttle: &AdaptiveThrottle,
) {
    // Track consecutive network-level failures for connectivity detection
    let is_network_failure = shared.status == ChannelStatus::Dead
        && shared
            .error_reason
            .as_deref()
            .map(connectivity::is_network_level_error)
            .unwrap_or(false);
    if is_network_failure {
        consecutive_net_failures.fetch_add(1, Ordering::Relaxed);
    } else {
        consecutive_net_failures.store(0, Ordering::Relaxed);
    }

    // Adaptive concurrency — track pressure signals
    let is_pressure_signal = if shared.status == ChannelStatus::Dead {
        // Timeout or rate limit errors are pressure signals
        shared
            .error_reason
            .as_deref()
            .is_some_and(|reason| reason == "Timeout" || reason.starts_with("HTTP 429"))
    } else {
        false
    };
    // Retries indicate the server is under strain even if the channel eventually succeeded
    let had_retries = shared.retry_count.is_some_and(|count| count > 0);

    adaptive_throttle.record_outcome(is_pressure_signal || had_retries);
}

/// Combine a channel's playlist metadata with its shared check outcome into
/// the `ChannelResult` emitted to the frontend and checkpoint file.
pub(crate) fn build_channel_result(channel: &Channel, shared: &SharedUrlResult) -> ChannelResult {
    let mut result = ChannelResult {
        index: channel.index,
        playlist: channel.playlist.clone(),
        name: channel.name.clone(),
        group: channel.group.clone(),
        language: channel.language.clone(),
        tvg_id: channel.tvg_id.clone(),
        tvg_name: channel.tvg_name.clone(),
        tvg_logo: channel.tvg_logo.clone(),
        tvg_chno: channel.tvg_chno.clone(),
        catchup: channel.catchup.clone(),
        catchup_days: channel.catchup_days,
        catchup_source: channel.catchup_source.clone(),
        url: channel.url.clone(),
        content_type: channel.content_type,
        status: shared.status,
        codec: shared.codec.clone(),
        resolution: shared.resolution.clone(),
        width: shared.width,
        height: shared.height,
        fps: shared.fps,
        latency_ms: shared.latency_ms,
        hdr_format: shared.hdr_format.clone(),
        video_bitrate: shared.video_bitrate.clone(),
        audio_bitrate: shared.audio_bitrate.clone(),
        audio_codec: shared.audio_codec.clone(),
        audio_channel_layout: shared.audio_channel_layout.clone(),
        audio_only: shared.audio_only,
        screenshot_path: shared.screenshot_path.clone(),
        screenshot_error_reason: shared.screenshot_error_reason.clone(),
        probe_error_reason: shared.probe_error_reason.clone(),
        sample_clip_path: shared.sample_clip.as_ref().map(|clip| clip.path.clone()),
        sample_clip_format: shared.sample_clip.as_ref().map(|clip| clip.format),
        label_mismatches: Vec::new(),
        low_framerate: shared.low_framerate,
        frozen_video: shared.frozen_video,
        low_bitrate: shared.low_bitrate,
        error_message: None,
        channel_id: parser::get_channel_id(&channel.url),
        extinf_line: channel.extinf_line.clone(),
        metadata_lines: channel.metadata_lines.clone(),
        stream_url: shared.stream_url.clone(),
        retry_count: shared.retry_count,
        error_reason: shared.error_reason.clone(),
        drm_system: shared.drm_system.clone(),
    };

    if result.status == ChannelStatus::Alive
        && let Some(ref resolution) = result.resolution
    {
        let label = crate::engine::dispatcharr::stream_name(&channel.extinf_line);
        result.label_mismatches =
            ffmpeg::check_label_mismatch(label.as_deref().unwrap_or(&channel.name), resolution);
    }

    result
}

/// Owned fast path for [`build_channel_result`] that moves `Channel` and
/// `SharedUrlResult` fields directly without deep cloning.
fn into_channel_result(
    channel: Channel,
    shared: SharedUrlResult,
) -> (ChannelResult, ChannelDebugLog) {
    let SharedUrlResult {
        status,
        drm_system,
        latency_ms,
        codec,
        resolution,
        width,
        height,
        fps,
        hdr_format,
        video_bitrate,
        audio_bitrate,
        audio_codec,
        audio_channel_layout,
        audio_only,
        screenshot_path,
        screenshot_error_reason,
        probe_error_reason,
        sample_clip,
        low_framerate,
        frozen_video,
        low_bitrate,
        stream_url,
        retry_count,
        error_reason,
        mut channel_log,
    } = shared;

    channel_log.channel_index = channel.index;
    channel_log.channel_name = channel.name.clone();
    channel_log.channel_url = channel.url.clone();

    let (sample_clip_path, sample_clip_format) = match sample_clip {
        Some(clip) => (Some(clip.path), Some(clip.format)),
        None => (None, None),
    };
    let channel_id = parser::get_channel_id(&channel.url);
    let label_mismatches = if status == ChannelStatus::Alive
        && let Some(ref res) = resolution
    {
        let label = crate::engine::dispatcharr::stream_name(&channel.extinf_line);
        ffmpeg::check_label_mismatch(label.as_deref().unwrap_or(&channel.name), res)
    } else {
        Vec::new()
    };

    let result = ChannelResult {
        index: channel.index,
        playlist: channel.playlist,
        name: channel.name,
        group: channel.group,
        language: channel.language,
        tvg_id: channel.tvg_id,
        tvg_name: channel.tvg_name,
        tvg_logo: channel.tvg_logo,
        tvg_chno: channel.tvg_chno,
        catchup: channel.catchup,
        catchup_days: channel.catchup_days,
        catchup_source: channel.catchup_source,
        url: channel.url,
        content_type: channel.content_type,
        status,
        codec,
        resolution,
        width,
        height,
        fps,
        latency_ms,
        hdr_format,
        video_bitrate,
        audio_bitrate,
        audio_codec,
        audio_channel_layout,
        audio_only,
        screenshot_path,
        screenshot_error_reason,
        probe_error_reason,
        sample_clip_path,
        sample_clip_format,
        label_mismatches,
        low_framerate,
        frozen_video,
        low_bitrate,
        error_message: None,
        channel_id,
        extinf_line: channel.extinf_line,
        metadata_lines: channel.metadata_lines,
        stream_url,
        retry_count,
        error_reason,
        drm_system,
    };

    (result, channel_log)
}

/// Read the history limit from settings and append this run to scan history
/// on a blocking thread — serializing and writing the full results Vec (plus
/// reading the previous run for the diff) is blocking file IO. Hands the
/// results back, with the reason when the run could not be written.
async fn append_history_blocking(
    host: &dyn Host,
    state: &Arc<AppState>,
    run_id: &str,
    config: &ScanConfig,
    summary: &ScanSummary,
    results: Vec<ChannelResult>,
) -> (Vec<ChannelResult>, Option<String>) {
    let history_limit = {
        let settings = state.settings.lock().await;
        settings.scan_history_limit as usize
    };
    let host = host.share();
    let run_id = run_id.to_string();
    let config = config.clone();
    let summary = summary.clone();
    let results = Arc::new(results);
    let persisted = Arc::clone(&results);
    let written = tokio::task::spawn_blocking(move || {
        history::append_scan_history(
            host.as_ref(),
            &run_id,
            &config,
            &summary,
            &persisted,
            history_limit,
        )
        .inspect_err(|error| log::warn!("Failed to write scan history for {run_id}: {error}"))
        .map_err(|error| error.to_string())
    })
    .await
    .unwrap_or_else(|error| Err(format!("The history task failed: {error}")));
    // The task has ended, so this is the only handle left.
    let results = Arc::try_unwrap(results).unwrap_or_else(|shared| shared.as_ref().clone());
    (results, written.err())
}

fn redact_url_cached(url: &str, primary_raw: &str, primary_redacted: &str) -> String {
    if url == primary_raw {
        primary_redacted.to_string()
    } else {
        stream_proxy::redact_url(url)
    }
}

fn redact_channel_debug_log(mut channel_log: ChannelDebugLog) -> ChannelDebugLog {
    let primary_raw = std::mem::take(&mut channel_log.channel_url);
    let primary_redacted = stream_proxy::redact_url(&primary_raw);
    channel_log.channel_url = primary_redacted.clone();
    for url in &mut channel_log.redirect_chain {
        *url = redact_url_cached(url, &primary_raw, &primary_redacted);
    }
    for attempt in &mut channel_log.attempts {
        for url in &mut attempt.redirect_chain {
            *url = redact_url_cached(url, &primary_raw, &primary_redacted);
        }
    }
    channel_log.diagnostics_output = channel_log
        .diagnostics_output
        .map(redact_urls_in_text_owned);
    channel_log.final_reason = channel_log.final_reason.map(redact_urls_in_text_owned);
    channel_log.screenshot_error_reason = channel_log
        .screenshot_error_reason
        .map(redact_urls_in_text_owned);
    channel_log.probe_error_reason = channel_log
        .probe_error_reason
        .map(redact_urls_in_text_owned);
    channel_log
}

fn redact_urls_in_text_owned(text: String) -> String {
    if !text.contains("://") {
        return text;
    }
    match DIAGNOSTIC_URL_RE.replace_all(&text, |captures: &regex::Captures<'_>| {
        stream_proxy::redact_url(&captures[0])
    }) {
        std::borrow::Cow::Borrowed(_) => text,
        std::borrow::Cow::Owned(replaced) => replaced,
    }
}

/// Store the finished scan's debug log on the window scan state, together
/// with the entries it carried over (already redacted) from earlier scans.
/// Redaction and sorting run on a blocking thread before acquiring the state mutex.
async fn store_scan_log(
    state: &Arc<AppState>,
    scan_scope: &str,
    run_id: &str,
    config: &ScanConfig,
    started_at_epoch_ms: u64,
    summary: ScanSummary,
    channel_logs: Vec<ChannelDebugLog>,
    carried_channel_logs: Vec<ChannelDebugLog>,
) {
    let run_id = run_id.to_string();
    let playlist_path = config.file_path.clone();
    let source_identity = config.source_identity.clone();
    let channels = tokio::task::spawn_blocking(move || {
        let mut channels: Vec<ChannelDebugLog> = channel_logs
            .into_iter()
            .map(redact_channel_debug_log)
            .chain(carried_channel_logs)
            .collect();
        channels.sort_by_key(|entry| entry.channel_index);
        channels
    })
    .await
    .unwrap_or_default();
    let finished_at_epoch_ms = now_epoch_ms();
    state
        .with_window_scan_state(scan_scope, |scan_state| {
            scan_state.scan_log = Some(ScanDebugLog {
                run_id,
                playlist_path,
                source_identity,
                started_at_epoch_ms,
                finished_at_epoch_ms,
                summary,
                channels,
            });
        })
        .await;
}

/// Emit completion events and record history/debug state for a scan whose
/// filtered channel set is empty.
async fn finish_empty_scan(
    host: &dyn Host,
    state: &Arc<AppState>,
    scan_scope: &str,
    run_id: &str,
    scan_started_at_epoch_ms: u64,
    config: &ScanConfig,
    carried_channel_logs: Vec<ChannelDebugLog>,
) -> ScanOutcome {
    let summary = ScanSummary {
        total: 0,
        alive: 0,
        dead: 0,
        placeholder: 0,
        geoblocked: 0,
        drm: 0,
        low_framerate: 0,
        mislabeled: 0,
        playlist_score: None,
    };

    log_scan_summary("completed", run_id, scan_started_at_epoch_ms, &summary);

    let (results, history_error) =
        append_history_blocking(host, state, run_id, config, &summary, Vec::new()).await;
    store_scan_log(
        state,
        scan_scope,
        run_id,
        config,
        scan_started_at_epoch_ms,
        summary.clone(),
        Vec::new(),
        carried_channel_logs,
    )
    .await;
    host.emit(
        "scan://complete",
        ScanEvent {
            run_id: run_id.to_string(),
            payload: summary.clone(),
        },
    );
    ScanOutcome {
        summary,
        results,
        cancelled: false,
        history_error,
    }
}

/// Handles and settings shared by every channel worker of one scan.
struct ScanWorkers {
    host: Arc<dyn Host>,
    state: Arc<AppState>,
    run_id: String,
    paused_flag: Arc<AtomicBool>,
    pause_notify: Arc<Notify>,
    config: ScanConfig,
    cancel: CancellationToken,
    client: reqwest::Client,
    dns_resolver: Arc<checker::CachingDnsResolver>,
    proxy_list: Option<Vec<String>>,
    ffmpeg_ok: bool,
    ffprobe_ok: bool,
    low_fps_threshold: f64,
    min_video_bitrate_kbps: Option<u32>,
    screenshot_format: ScreenshotFormat,
    low_space_threshold_gb: f64,
    screenshots_dir: Option<String>,
    clip_index: Option<Arc<ScanClipIndex>>,
    single_provider: bool,
    /// Viewer counts come through the session this source was loaded with.
    dispatcharr_connection: Option<String>,
    scan_semaphore: Arc<Semaphore>,
    diagnostics_semaphore: Arc<Semaphore>,
    probe_semaphore: Arc<Semaphore>,
    clip_write_lock: tokio::sync::Mutex<()>,
    disk_guard: ScreenshotDiskGuard,
    consecutive_net_failures: AtomicU32,
    adaptive_throttle: AdaptiveThrottle,
    busy_accounts: BusyAccounts,
    results: tokio::sync::mpsc::Sender<WorkerOutput>,
    /// `None` when the scan keeps no checkpoint.
    checkpoints: Option<tokio::sync::mpsc::Sender<resume::CheckpointWriteEntryWithLog>>,
}

/// One playlist row handed to a worker.
struct ChannelJob {
    channel: Channel,
    /// Held until the worker ends: the account's queue slot, a scan slot, or
    /// a waiting-pool slot for a duplicate URL.
    dispatch_permit: OwnedSemaphorePermit,
    /// `Some` only when 2+ rows in this scan share the same `(url, lane)`.
    /// Unique URLs bypass `OnceCell`/cloning completely.
    probe: Option<Arc<SharedUrlProbe>>,
    /// Another row registered the probe first.
    duplicate_url: bool,
    account_limit: Option<(i64, usize)>,
    account_semaphore: Option<Arc<Semaphore>>,
    prune_superseded_clips: bool,
}

impl ScanWorkers {
    /// Check one row and report its result. A cancelled row reports nothing,
    /// so it stays unscanned and a resumed scan checks it again.
    async fn check_channel(self: Arc<Self>, job: ChannelJob) {
        let ChannelJob {
            channel,
            dispatch_permit: _dispatch_permit,
            probe: shared_probe,
            duplicate_url,
            account_limit,
            account_semaphore,
            prune_superseded_clips,
        } = job;
        let config = &self.config;
        let cancel = &self.cancel;
        if cancel.is_cancelled() {
            return;
        }

        let screenshot_file_name = ffmpeg::build_screenshot_file_name(channel.index, &channel.name);

        // Check disk space periodically (every ~20 channels)
        let media_paused = self
            .disk_guard
            .effective_skip(
                self.host.as_ref(),
                &self.run_id,
                config.skip_screenshots && !config.auto_capture_sample_clips,
                self.screenshots_dir.as_ref(),
            )
            .await;
        let effective_skip_screenshots = config.skip_screenshots || media_paused;
        let sample_clip_secs = (config.auto_capture_sample_clips && !media_paused)
            .then_some(config.sample_clip_duration_secs);

        let check_ctx = SharedCheckContext {
            host: self.host.as_ref(),
            client: &self.client,
            dns_resolver: Some(self.dns_resolver.as_ref()),
            timeout: config.timeout,
            retries: config.retries,
            retry_backoff: config.retry_backoff,
            extended_timeout: config.extended_timeout,
            user_agent: &config.user_agent,
            cancel,
            proxy_list: &self.proxy_list,
            test_geoblock: config.test_geoblock,
            ffmpeg_ok: self.ffmpeg_ok,
            ffprobe_ok: self.ffprobe_ok,
            profile_bitrate_flag: config.profile_bitrate,
            ffprobe_timeout_secs: config.ffprobe_timeout_secs,
            ffmpeg_bitrate_timeout_secs: config.ffmpeg_bitrate_timeout_secs,
            low_fps_threshold: self.low_fps_threshold,
            min_video_bitrate_kbps: self.min_video_bitrate_kbps,
            screenshot_format: self.screenshot_format,
            diagnostics_semaphore: &self.diagnostics_semaphore,
            // A limited provider account counts every connection, so its rows
            // probe over one connection like a single-provider playlist.
            single_connection_mode: self.single_provider || account_limit.is_some(),
            prune_superseded_clips,
            low_space_threshold_gb: self.low_space_threshold_gb,
            clip_write_lock: &self.clip_write_lock,
        };

        let owned_outcome = if let Some(result_cell) = shared_probe {
            let owner = (!duplicate_url).then(|| SharedUrlOwner(Arc::clone(&result_cell)));
            if duplicate_url {
                let mut owner_done = result_cell.owner_done.subscribe();
                tokio::select! {
                    _ = owner_done.wait_for(|done| *done) => {}
                    _ = cancel.cancelled() => return,
                }
            }
            let shared_result = result_cell
                .cell
                .get_or_init(|| {
                    self.probe_shared_url(
                        &check_ctx,
                        &channel,
                        duplicate_url,
                        account_limit,
                        account_semaphore.as_ref(),
                        effective_skip_screenshots,
                        sample_clip_secs,
                        &screenshot_file_name,
                    )
                })
                .await;
            drop(owner);
            match shared_result {
                Ok(value) => Ok(value.clone()),
                Err(AppError::Cancelled) => Err(AppError::Cancelled),
                Err(error) => Err(AppError::Other(error.to_string())),
            }
        } else {
            // Fast path for unique URLs: move result by value with zero
            // OnceCell/watch overhead and zero deep clone.
            self.probe_shared_url(
                &check_ctx,
                &channel,
                false,
                account_limit,
                account_semaphore.as_ref(),
                effective_skip_screenshots,
                sample_clip_secs,
                &screenshot_file_name,
            )
            .await
        };

        let (shared, timing) = match owned_outcome {
            Ok(value) => value,
            Err(AppError::Cancelled) => return,
            Err(error) => {
                let reason = error.to_string();
                (
                    SharedUrlResult::dead(
                        None,
                        None,
                        None,
                        Some(reason.clone()),
                        ChannelDebugLog {
                            final_verdict: "Dead".to_string(),
                            final_reason: Some(reason),
                            ..ChannelDebugLog::default()
                        },
                    ),
                    WorkerTiming::default(),
                )
            }
        };

        track_worker_signals(
            &shared,
            &self.consecutive_net_failures,
            &self.adaptive_throttle,
        );

        if timing.check_ms > 0.0 {
            record_backend_perf(
                self.host.as_ref(),
                &self.state,
                "scan.worker.check_ms",
                timing.check_ms,
                Some(&self.run_id),
            )
            .await;
        }
        if timing.diagnostics_ms > 0.0 {
            record_backend_perf(
                self.host.as_ref(),
                &self.state,
                "scan.worker.diagnostics_ms",
                timing.diagnostics_ms,
                Some(&self.run_id),
            )
            .await;
        }

        if log::log_enabled!(log::Level::Info) {
            log::info!(
                "[Scan] #{} {} → {} (bitrate: {}, latency: {}, url: {})",
                channel.index,
                channel.name,
                shared.status,
                shared.video_bitrate.as_deref().unwrap_or("—"),
                shared
                    .latency_ms
                    .map(|ms| format!("{ms} ms"))
                    .unwrap_or_else(|| "—".to_string()),
                stream_proxy::redact_url(&channel.url),
            );
        }

        let log_entry = self
            .checkpoints
            .as_ref()
            .map(|_| format!("{} - {} {}", channel.index + 1, channel.name, channel.url));
        let (result, channel_log) = into_channel_result(channel, shared);

        if let (Some(checkpoints), Some(log_entry)) = (&self.checkpoints, log_entry) {
            let _ = checkpoints
                .send(resume::CheckpointWriteEntryWithLog {
                    log_entry,
                    result: result.clone(),
                    channel_log: channel_log.clone(),
                })
                .await;
        }
        let _ = self
            .results
            .send(WorkerOutput {
                result,
                channel_log,
            })
            .await;
    }

    /// Probe the URL a row owns. Rows of a connection-limited provider
    /// account hold one of the account's connections for the probe, and wait
    /// while Dispatcharr's viewers fill the account.
    async fn probe_shared_url(
        &self,
        check_ctx: &SharedCheckContext<'_>,
        channel: &Channel,
        duplicate_url: bool,
        account_limit: Option<(i64, usize)>,
        account_semaphore: Option<&Arc<Semaphore>>,
        effective_skip_screenshots: bool,
        sample_clip_secs: Option<u32>,
        screenshot_file_name: &str,
    ) -> Result<(SharedUrlResult, WorkerTiming), AppError> {
        let cancel = &self.cancel;
        // Dispatcharr's viewers use the same provider connections.
        let viewers = account_limit.and_then(|_| {
            self.dispatcharr_connection
                .as_deref()
                .and_then(crate::engine::dispatcharr::account_viewers)
        });
        let account_label = viewers
            .as_ref()
            .map(|_| crate::engine::dispatcharr::account_label(&channel.extinf_line));

        let mut busy_retries = 0;
        loop {
            let _probe_permits = match account_semaphore {
                Some(account) => {
                    // Rows queued for a busy account passed the dispatch
                    // pause check long ago. Honour a pause without holding
                    // the account's shared slot, so a paused window never
                    // blocks another scan of the same provider.
                    let permits = loop {
                        if !wait_if_paused_fast(&self.paused_flag, &self.pause_notify, cancel).await
                        {
                            return Err(AppError::Cancelled);
                        }
                        let permits =
                            acquire_account_then_scan(account, &self.scan_semaphore, cancel)
                                .await?;
                        if is_scan_paused_fast(&self.paused_flag) {
                            continue;
                        }
                        // Viewers watching through Dispatcharr hold
                        // connections too. Wait, holding no slot, until the
                        // account has one free.
                        if let (Some(viewers), Some((account_id, limit)), Some(label)) =
                            (&viewers, account_limit, account_label.as_deref())
                        {
                            let ours = limit.saturating_sub(account.available_permits());
                            if ours + viewers.on_account(account_id, false).await > limit {
                                drop(permits);
                                self.busy_accounts.set(label, true);
                                // Rows that backed off together come back at
                                // different times, so one takes a free
                                // connection instead of all retreating.
                                let stagger =
                                    Duration::from_millis((channel.index % 8) as u64 * 400);
                                tokio::select! {
                                    _ = tokio::time::sleep(BUSY_ACCOUNT_RECHECK + stagger) => {}
                                    _ = cancel.cancelled() => {
                                        return Err(AppError::Cancelled);
                                    }
                                }
                                continue;
                            }
                            self.busy_accounts.set(label, false);
                        }
                        break permits;
                    };
                    vec![permits.0, permits.1]
                }
                // A duplicate only probes when the owning row stopped before
                // probing; it holds no scan slot yet.
                None if duplicate_url => vec![tokio::select! {
                    permit = Arc::clone(&self.scan_semaphore).acquire_owned() => {
                        permit.map_err(|_| AppError::Cancelled)?
                    }
                    _ = cancel.cancelled() => return Err(AppError::Cancelled),
                }],
                None => Vec::new(),
            };
            let outcome = compute_shared_url_result_inner(
                check_ctx,
                &channel.url,
                effective_skip_screenshots,
                sample_clip_secs,
                self.screenshots_dir.as_ref(),
                screenshot_file_name,
                Some(&self.probe_semaphore),
                self.clip_index.as_ref(),
            )
            .await;
            // A probe refused while a viewer holds the account says nothing
            // about the stream: probe again once a connection is free.
            if let (Ok((shared, _)), Some(viewers), Some((account_id, limit)), Some(account)) =
                (&outcome, &viewers, account_limit, account_semaphore)
            {
                // Only when viewers filled the account: this probe's own slot
                // is still held, so it counts in `ours`.
                let ours = limit.saturating_sub(account.available_permits());
                if shared.status == ChannelStatus::Dead
                    && busy_retries < BUSY_ACCOUNT_RETRIES
                    && ours + viewers.on_account(account_id, true).await > limit
                {
                    busy_retries += 1;
                    continue;
                }
            }
            break outcome;
        }
    }
}

async fn execute_scan_run(
    host: Arc<dyn Host>,
    state: Arc<AppState>,
    scan_scope: String,
    run_id: String,
    scan_started_at_epoch_ms: u64,
    config: ScanConfig,
    cancel_token: CancellationToken,
    resume: bool,
    carried_channel_logs: Vec<ChannelDebugLog>,
) -> Result<ScanOutcome, AppError> {
    log::info!(
        "Starting scan {} for scope '{}': {} (concurrency: {}, retries: {}, retry_backoff: {:?})",
        run_id,
        scan_scope,
        config.file_path,
        config.concurrency,
        config.retries,
        config.retry_backoff
    );

    let preview = parse_playlist_with_cache(host.as_ref(), &state, &config, &run_id).await?;
    let preview_single_provider = preview.single_provider;
    let using_custom_screenshots_dir = config.screenshots_dir.is_some();
    let full_scope_scan = config
        .selected_indices
        .as_ref()
        .is_none_or(|indices| indices.is_empty());
    // A partial rescan must keep old clips of URLs shared with unselected
    // rows: those rows still point at the file. Skip scanning all preview URLs
    // when clip pruning cannot consult this set.
    let shared_urls: HashSet<String> =
        if !using_custom_screenshots_dir && !full_scope_scan && config.auto_capture_sample_clips {
            let mut url_counts: HashMap<String, usize> = HashMap::new();
            for channel in &preview.channels {
                *url_counts
                    .entry(canonicalize_stream_url(&channel.url))
                    .or_default() += 1;
            }
            url_counts
                .into_iter()
                .filter_map(|(url, count)| (count > 1).then_some(url))
                .collect()
        } else {
            HashSet::new()
        };
    // Viewer counts come through the session this source was loaded with.
    let dispatcharr_connection = preview.dispatcharr_connection.clone();
    let mut channels = scannable_channels(&preview, &config);
    let total = channels.len();

    if total == 0 {
        return Ok(finish_empty_scan(
            host.as_ref(),
            &state,
            &scan_scope,
            &run_id,
            scan_started_at_epoch_ms,
            &config,
            carried_channel_logs,
        )
        .await);
    }

    // Resume support
    let ResumeState {
        checkpoint,
        resumed_entries,
        base_name,
        scope_suffix,
    } = load_resume_state(
        host.as_ref(),
        &state,
        &config,
        &run_id,
        &mut channels,
        resume,
    )
    .await;

    // Compute single_provider from the filtered (and resume-pruned) channel set.
    let single_provider = if preview_single_provider {
        true
    } else {
        // The cached preview from parse_playlist may not have single_provider
        // set (it's populated separately during playlist open). Recompute.
        crate::commands::playlist::is_single_provider_check(&channels)
    };
    log::info!(
        "Scan {}: {} channels to check (single_provider: {})",
        run_id,
        total,
        single_provider
    );

    // Load proxies if configured
    let proxy_list = load_proxy_list_if_configured(&config)?;

    // Check ffmpeg availability
    let ffmpeg_check_started_at = Instant::now();
    let (ffmpeg_available, ffprobe_available) = ffmpeg::check_availability(host.as_ref()).await;
    let ffmpeg_check_ms = ffmpeg_check_started_at.elapsed().as_secs_f64() * 1000.0;
    record_backend_perf(
        host.as_ref(),
        &state,
        "scan.preflight.ffmpeg_check_ms",
        ffmpeg_check_ms,
        Some(&run_id),
    )
    .await;

    // Screenshots directory — use app temp dir by default (in-app preview only),
    // or a user-specified folder if configured.
    let (screenshot_retention_count, low_space_threshold_gb) = {
        let s = state.settings.lock().await;
        (s.screenshot_retention_count, s.low_space_threshold_gb)
    };
    let screenshots_dir = prepare_screenshots_dir(
        host.as_ref(),
        &config,
        &base_name,
        &scope_suffix,
        scan_started_at_epoch_ms,
        screenshot_retention_count,
        ffmpeg_available,
    )
    .await?;

    // Pre-scan the app cache directory once for O(1) clip pruning during the scan.
    let clip_index = if config.auto_capture_sample_clips
        && !using_custom_screenshots_dir
        && let Some(dir) = screenshots_dir.clone()
    {
        tokio::task::spawn_blocking(move || {
            ScanClipIndex::scan_dir(std::path::Path::new(&dir)).map(Arc::new)
        })
        .await
        .ok()
        .and_then(Result::ok)
    } else {
        None
    };

    let mut dispatch_queue = DispatchQueue::new(channels);
    // Rows of connection-limited provider accounts (Dispatcharr) get the same
    // one-connection treatment as a single-provider playlist, per row.
    let has_account_limits = dispatch_queue.has_account_limits();
    let dns_resolver = Arc::new(checker::CachingDnsResolver::new());
    let client = {
        let mut builder = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .danger_accept_invalid_certs(config.accept_invalid_certs)
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::clone(&dns_resolver));
        if single_provider || has_account_limits {
            // Single-provider IPTV servers enforce connection limits.
            // Disable connection pooling so the checker's HTTP connection
            // is closed before the combined ffmpeg diagnostics connect.
            builder = builder.pool_max_idle_per_host(0);
        }
        builder.build().unwrap_or_default()
    };
    let semaphore = Arc::new(Semaphore::new(config.concurrency as usize));
    // Duplicates of a URL another row probes are dispatched against this
    // bounded pool and take a scan slot only if they end up probing, so they
    // never hold scan slots that probes need. Rows of limited provider
    // accounts are bounded by their account's queue (see `DispatchQueue`).
    let waiting_rows = Arc::new(Semaphore::new((config.concurrency as usize).max(1) * 4));
    let diagnostics_limit = if single_provider {
        1
    } else {
        usize::max(1, usize::min(config.concurrency as usize, 4))
    };
    let probe_limit = if single_provider {
        1
    } else {
        usize::max(1, config.concurrency as usize)
    };
    let diagnostics_semaphore = Arc::new(Semaphore::new(diagnostics_limit));
    let probe_semaphore = Arc::new(Semaphore::new(probe_limit));
    let (low_fps_threshold, min_video_bitrate_kbps, screenshot_format) = {
        let settings = state.settings.lock().await;
        (
            settings.low_fps_threshold,
            settings.min_video_bitrate_kbps,
            settings.screenshot_format,
        )
    };
    let (paused_flag, pause_notify) = state.window_pause_handle(&scan_scope).await;
    let (tx, rx) = tokio::sync::mpsc::channel::<WorkerOutput>(256);
    let (checkpoint_tx, checkpoint_task) = match &checkpoint {
        Some(files) => {
            let (tx, rx) = tokio::sync::mpsc::channel::<resume::CheckpointWriteEntryWithLog>(1024);
            let task = tokio::spawn(run_checkpoint_writer(
                rx,
                files.log_file.clone(),
                files.checkpoint_file.clone(),
                Arc::clone(&host),
                state.clone(),
                run_id.clone(),
            ));
            (Some(tx), Some(task))
        }
        None => (None, None),
    };

    let batch_events_enabled = config
        .client_capabilities
        .as_ref()
        .map(|caps| caps.event_batch_v1)
        .unwrap_or(false);
    let event_task = tokio::spawn(run_event_emitter(
        Arc::clone(&host),
        state.clone(),
        run_id.clone(),
        total,
        scan_started_at_epoch_ms,
        batch_events_enabled,
        resumed_entries,
        rx,
    ));

    // Pre-count how many rows share each `(canonical_url, lane)` probe key:
    // unique URLs bypass the map/OnceCell/cloning altogether, and shared URLs
    // are removed from the map as soon as their last duplicate row is dispatched.
    let mut remaining_by_key = dispatch_queue.count_probe_keys();
    let mut shared_url_results: HashMap<String, Arc<SharedUrlProbe>> = HashMap::new();

    let workers = Arc::new(ScanWorkers {
        host: Arc::clone(&host),
        state: Arc::clone(&state),
        run_id: run_id.clone(),
        paused_flag: Arc::clone(&paused_flag),
        pause_notify: Arc::clone(&pause_notify),
        config: config.clone(),
        cancel: cancel_token.clone(),
        client,
        dns_resolver,
        proxy_list,
        ffmpeg_ok: ffmpeg_available,
        ffprobe_ok: ffprobe_available,
        low_fps_threshold,
        min_video_bitrate_kbps,
        screenshot_format,
        low_space_threshold_gb,
        screenshots_dir: screenshots_dir.clone(),
        clip_index,
        single_provider,
        dispatcharr_connection,
        scan_semaphore: Arc::clone(&semaphore),
        diagnostics_semaphore,
        probe_semaphore,
        clip_write_lock: tokio::sync::Mutex::new(()),
        // Disk space tracking for screenshot pause
        disk_guard: ScreenshotDiskGuard::new(
            using_custom_screenshots_dir,
            low_space_threshold_gb,
            config.auto_capture_sample_clips,
        ),
        // Network connectivity tracking — consecutive network-level failures trigger a check
        consecutive_net_failures: AtomicU32::new(0),
        // Adaptive concurrency — track pressure signals and successes to throttle dispatch
        adaptive_throttle: AdaptiveThrottle::new(),
        busy_accounts: BusyAccounts {
            host: Arc::clone(&host),
            run_id: run_id.clone(),
            names: std::sync::Mutex::new(Default::default()),
        },
        results: tx,
        checkpoints: checkpoint_tx,
    });

    let mut worker_tasks = JoinSet::new();
    let mut panicked_workers = 0u32;
    while let Some(DispatchedRow {
        channel,
        account_queue_slot,
        account_limit,
        lane_key,
    }) = dispatch_queue.next_row(&cancel_token).await
    {
        // Continuously reap completed worker handles so JoinSet stays O(concurrency).
        while let Some(joined) = worker_tasks.try_join_next() {
            if let Err(err) = joined {
                panicked_workers += 1;
                log::error!("Scan worker task failed: {err}");
            }
        }

        if cancel_token.is_cancelled() {
            break;
        }

        if is_scan_paused_fast(&paused_flag) {
            let pause_wait_started_at = Instant::now();
            if !wait_if_paused_fast(&paused_flag, &pause_notify, &cancel_token).await {
                break;
            }
            let pause_wait_ms = pause_wait_started_at.elapsed().as_secs_f64() * 1000.0;
            if pause_wait_ms >= 1.0 {
                record_backend_perf(
                    host.as_ref(),
                    &state,
                    "scan.pause_wait_ms",
                    pause_wait_ms,
                    Some(&run_id),
                )
                .await;
            }
        }

        // Check if enough consecutive network failures have occurred to warrant a connectivity check
        if !pause_if_network_down(
            host.as_ref(),
            &run_id,
            &cancel_token,
            &workers.consecutive_net_failures,
        )
        .await
        {
            break; // cancelled while waiting for connectivity
        }

        // Adaptive concurrency throttle — slow down dispatch when servers show pressure
        workers
            .adaptive_throttle
            .before_dispatch(host.as_ref(), &run_id)
            .await;

        let account_semaphore = account_limit.map(|(account_id, limit)| {
            crate::engine::dispatcharr::account_connection_slots(
                &channel.extinf_line,
                account_id,
                limit,
            )
        });
        let need_shared_url_check =
            !using_custom_screenshots_dir && !full_scope_scan && !shared_urls.is_empty();
        let need_probe_dedup = !remaining_by_key.is_empty();
        let canonical_url = (need_shared_url_check || need_probe_dedup)
            .then(|| canonicalize_stream_url(&channel.url));
        let prune_superseded_clips = !using_custom_screenshots_dir
            && (full_scope_scan
                || canonical_url
                    .as_deref()
                    .is_none_or(|url| !shared_urls.contains(url)));

        // Rows sharing a URL within one provider lane wait on one probe.
        // Unique URLs skip the shared map and OnceCell completely.
        let (result_cell, duplicate_url) = if need_probe_dedup {
            let canonical_url = canonical_url.unwrap_or_default();
            let probe_key = if lane_key.is_empty() {
                canonical_url
            } else {
                format!("{canonical_url}\n{lane_key}")
            };
            match remaining_by_key.get_mut(&probe_key) {
                Some(remaining)
                    if *remaining > 1 || shared_url_results.contains_key(&probe_key) =>
                {
                    *remaining = remaining.saturating_sub(1);
                    let last_row_for_key = *remaining == 0;
                    let (cell, is_dup) = if let Some(existing) = shared_url_results.get(&probe_key)
                    {
                        (Arc::clone(existing), true)
                    } else {
                        let probe = Arc::new(SharedUrlProbe::new());
                        shared_url_results.insert(probe_key.clone(), Arc::clone(&probe));
                        (probe, false)
                    };
                    if last_row_for_key {
                        shared_url_results.remove(&probe_key);
                        remaining_by_key.remove(&probe_key);
                    }
                    (Some(cell), is_dup)
                }
                _ => (None, false),
            }
        } else {
            (None, false)
        };

        // Account rows already hold their account's queue slot; duplicates
        // wait in the shared waiting pool; everything else takes a scan slot.
        let permit = match account_queue_slot {
            Some(slot) => slot,
            None => {
                let dispatch_slots = if duplicate_url {
                    &waiting_rows
                } else {
                    &semaphore
                };
                match Arc::clone(dispatch_slots).acquire_owned().await {
                    Ok(permit) => permit,
                    Err(_) => break,
                }
            }
        };
        worker_tasks.spawn(Arc::clone(&workers).check_channel(ChannelJob {
            channel,
            dispatch_permit: permit,
            probe: result_cell,
            duplicate_url,
            account_limit,
            account_semaphore,
            prune_superseded_clips,
        }));
    }

    // Drop dispatch-side probe maps promptly so shared results free as workers end.
    drop(shared_url_results);
    drop(remaining_by_key);

    // The workers hold the only other handles: once the last one ends, the
    // result and checkpoint channels close.
    drop(workers);

    while let Some(joined) = worker_tasks.join_next().await {
        if let Err(err) = joined {
            panicked_workers += 1;
            log::error!("Scan worker task failed: {err}");
        }
    }
    if panicked_workers > 0 {
        log::error!(
            "{panicked_workers} scan worker(s) panicked — those channels are missing from results"
        );
    }

    let event_result = event_task.await;
    if let Some(task) = checkpoint_task
        && let Err(error) = task.await
    {
        log::warn!("Checkpoint writer task failed for {}: {}", run_id, error);
    }

    let completed_scan = match event_result {
        Ok(data) => data,
        Err(error) => {
            log::error!("Scan failed while dispatching progress events: {}", error);
            cleanup_resume_files(checkpoint.as_ref());
            return Err(AppError::Other(format!(
                "Scan failed while dispatching progress events: {}",
                error
            )));
        }
    };

    // A completed full-scope scan saw every channel of this cache folder, so
    // clips none of its results reference (removed, renamed, now dead, or
    // failed recapture) can never be reached again.
    let sweepable_clips_dir = (full_scope_scan && !using_custom_screenshots_dir)
        .then_some(screenshots_dir)
        .flatten();
    Ok(finish_scan(
        host.as_ref(),
        &state,
        &scan_scope,
        &run_id,
        scan_started_at_epoch_ms,
        &config,
        &cancel_token,
        sweepable_clips_dir,
        checkpoint.as_ref(),
        completed_scan,
        carried_channel_logs,
    )
    .await)
}

/// Close a scan whose workers have all ended: sweep stale clips, score the
/// playlist, write history (unless cancelled) and report the outcome.
async fn finish_scan(
    host: &dyn Host,
    state: &Arc<AppState>,
    scan_scope: &str,
    run_id: &str,
    scan_started_at_epoch_ms: u64,
    config: &ScanConfig,
    cancel_token: &CancellationToken,
    sweepable_clips_dir: Option<String>,
    checkpoint: Option<&CheckpointFiles>,
    mut completed_scan: CompletedScanData,
    carried_channel_logs: Vec<ChannelDebugLog>,
) -> ScanOutcome {
    if !cancel_token.is_cancelled()
        && let Some(dir) = sweepable_clips_dir
    {
        let referenced: HashSet<std::path::PathBuf> = completed_scan
            .results
            .iter()
            .filter_map(|result| result.sample_clip_path.as_deref())
            .map(std::path::PathBuf::from)
            .collect();
        let _ = tokio::task::spawn_blocking(move || {
            crate::commands::media::sweep_unreferenced_clips(
                std::path::Path::new(&dir),
                &referenced,
            )
        })
        .await;
    }

    if !cancel_token.is_cancelled()
        && let Some(source_identity) = config.source_identity.as_deref()
    {
        let archive_flags = tokio::select! {
            flags = state.wait_for_xtream_archive_flags(source_identity) => flags,
            _ = cancel_token.cancelled() => None,
            _ = tokio::time::sleep(XTREAM_ARCHIVE_SCAN_COMPLETION_TIMEOUT) => None,
        };
        if let Some(archive_flags) = archive_flags {
            apply_xtream_archive_flags_to_results(
                &mut completed_scan.results,
                archive_flags.as_ref(),
            );
        }
    }

    let mut summary = completed_scan.summary.clone();
    summary.playlist_score = crate::engine::playlist_score::compute_playlist_score(
        &completed_scan.results,
        summary.total,
    );
    if cancel_token.is_cancelled() {
        log_scan_summary("cancelled", run_id, scan_started_at_epoch_ms, &summary);
        host.emit(
            "scan://cancelled",
            ScanEvent {
                run_id: run_id.to_string(),
                payload: summary.clone(),
            },
        );
        state
            .with_window_scan_state(scan_scope, |scan_state| {
                scan_state.scan_log = None;
            })
            .await;
        cleanup_resume_files(checkpoint);
        return ScanOutcome {
            summary,
            results: completed_scan.results,
            cancelled: true,
            history_error: None,
        };
    }

    // Serializing and writing the full results Vec (plus reading the previous
    // run for the diff) is blocking file IO — keep it off the runtime.
    let (results, history_error) = append_history_blocking(
        host,
        state,
        run_id,
        config,
        &summary,
        completed_scan.results,
    )
    .await;

    log_scan_summary("completed", run_id, scan_started_at_epoch_ms, &summary);

    store_scan_log(
        state,
        scan_scope,
        run_id,
        config,
        scan_started_at_epoch_ms,
        summary.clone(),
        completed_scan.channel_logs,
        carried_channel_logs,
    )
    .await;

    host.emit(
        "scan://complete",
        ScanEvent {
            run_id: run_id.to_string(),
            payload: summary.clone(),
        },
    );
    cleanup_resume_files(checkpoint);
    ScanOutcome {
        summary,
        results,
        cancelled: false,
        history_error,
    }
}

/// How a scan ended and what it found.
#[derive(Debug)]
pub struct ScanOutcome {
    pub summary: ScanSummary,
    /// Every channel the scan has a result for, resumed ones included.
    pub results: Vec<ChannelResult>,
    /// Stopped before the end. A cancelled scan is not written to history.
    pub cancelled: bool,
    /// Why a finished scan could not be written to history, when it could not.
    pub history_error: Option<String>,
}

/// A scan that holds its scope and is ready to run.
pub struct PendingScan {
    scope: String,
    run_id: String,
    started_at_epoch_ms: u64,
    config: ScanConfig,
    cancel: CancellationToken,
    resume: bool,
    carried_channel_logs: Vec<ChannelDebugLog>,
}

/// Validate `config` and claim `scope` (a window's label, or the CLI's) for a
/// new scan. Fails while another scan holds the scope.
pub async fn begin_scan(
    state: &AppState,
    scope: &str,
    config: ScanConfig,
) -> Result<PendingScan, AppError> {
    config.validate()?;
    let cancel = CancellationToken::new();
    let run_id = next_scan_run_id();
    let started_at_epoch_ms = now_epoch_ms();

    let previous_log = state
        .with_window_scan_state(scope, |scan_state| -> Result<_, AppError> {
            try_mark_scan_started(&mut scan_state.scanning)?;
            scan_state.paused = false;
            scan_state.cancel_token = Some(cancel.clone());
            scan_state.current_run_id = Some(run_id.clone());
            scan_state.pause_notify.notify_waiters();
            // No log until this run finishes, so none is exported mid-scan.
            Ok(scan_state.scan_log.take())
        })
        .await?;
    let carried_channel_logs = carried_channel_logs(previous_log, &config);

    Ok(PendingScan {
        scope: scope.to_string(),
        run_id,
        started_at_epoch_ms,
        config,
        cancel,
        resume: true,
        carried_channel_logs,
    })
}

/// Entries a new scan keeps from the scope's previous log. A scan of
/// selected rows leaves the other rows' results in the table, so it keeps
/// their entries too and a scoped export still finds them. Any other scan
/// starts the log over, as it does the table.
fn carried_channel_logs(
    previous_log: Option<ScanDebugLog>,
    config: &ScanConfig,
) -> Vec<ChannelDebugLog> {
    let (Some(previous_log), Some(selected)) = (previous_log, &config.selected_indices) else {
        return Vec::new();
    };
    if previous_log.playlist_path != config.file_path
        || previous_log.source_identity != config.source_identity
    {
        return Vec::new();
    }
    let rescanned: HashSet<usize> = selected.iter().copied().collect();
    previous_log
        .channels
        .into_iter()
        .filter(|channel| !rescanned.contains(&channel.channel_index))
        .collect()
}

impl PendingScan {
    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    /// Check every channel again and keep no checkpoint. An unattended run
    /// must not report an interrupted scan's old results as its own, and
    /// then has no use for a checkpoint of its own.
    pub fn fresh(mut self) -> Self {
        self.resume = false;
        self
    }

    /// Cancelling this stops the run; it then ends as a cancelled outcome.
    pub fn cancel_token(&self) -> CancellationToken {
        self.cancel.clone()
    }

    /// Run the scan to its end and release the scope. A failure is reported
    /// as `scan://error` as well as returned.
    pub async fn run(self, host: Arc<dyn Host>) -> Result<ScanOutcome, AppError> {
        let state = Arc::clone(host.app_state());
        let outcome = execute_scan_run(
            Arc::clone(&host),
            Arc::clone(&state),
            self.scope.clone(),
            self.run_id.clone(),
            self.started_at_epoch_ms,
            self.config,
            self.cancel,
            self.resume,
            self.carried_channel_logs,
        )
        .await;
        if let Err(error) = &outcome {
            let elapsed_secs =
                now_epoch_ms().saturating_sub(self.started_at_epoch_ms) as f64 / 1000.0;
            log::error!(
                "Scan {} failed after {:.1}s: {}",
                self.run_id,
                elapsed_secs,
                error
            );
            emit_scan_error_event(host.as_ref(), &self.run_id, error.to_string());
        }
        clear_scan_state_for_run(state.as_ref(), &self.scope, &self.run_id).await;
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combined_metadata_recovers_failed_probes_but_keeps_successful_snapshots() {
        let combined = ffmpeg::CombinedDiagnostics {
            track_presence: ffmpeg::StreamTrackPresence {
                has_audio: true,
                has_video: true,
            },
            video_info: Some(ffmpeg::VideoInfo {
                codec: "H264".into(),
                width: Some(1920),
                height: Some(1080),
                fps: Some(25),
                resolution: "1080p".into(),
                bitrate_kbps: None,
                hdr_format: None,
            }),
            audio_info: Some(ffmpeg::AudioInfo {
                codec: "AAC".into(),
                bitrate_kbps: Some(128),
                channel_layout: Some("stereo".into()),
            }),
            format_bitrate_kbps: Some(2000),
            screenshot_path: None,
            screenshot_error_reason: None,
            sample_clip: None,
            profiled_bitrate_kbps: None,
            bitrate_aborted_early: false,
            frozen_video: false,
            diagnostics_output: "combined tracks".into(),
            input_error_reason: None,
        };
        for initial in [
            None,
            Some(ffmpeg::ProbeSnapshot {
                track_presence: ffmpeg::StreamTrackPresence::default(),
                video_info: None,
                audio_info: None,
                format_bitrate_kbps: None,
                ffprobe_output: "no tracks".into(),
            }),
        ] {
            let mut probe = initial;
            let mut failure = Some("ffprobe timeout".into());
            recover_probe_from_combined(&mut probe, &mut failure, &combined);
            let snapshot = probe.unwrap();
            assert!(failure.is_none());
            assert_eq!(snapshot.video_info.unwrap().width, Some(1920));
            assert_eq!(snapshot.audio_info.unwrap().codec, "AAC");
            assert_eq!(snapshot.format_bitrate_kbps, Some(2000));
            assert_eq!(snapshot.ffprobe_output, "combined tracks");
        }
        let mut probe = Some(ffmpeg::ProbeSnapshot {
            track_presence: ffmpeg::StreamTrackPresence {
                has_audio: true,
                has_video: false,
            },
            video_info: None,
            audio_info: Some(ffmpeg::AudioInfo {
                codec: "EAC3".into(),
                bitrate_kbps: Some(384),
                channel_layout: Some("5.1".into()),
            }),
            format_bitrate_kbps: Some(384),
            ffprobe_output: "richer ffprobe snapshot".into(),
        });
        let mut failure = None;
        recover_probe_from_combined(&mut probe, &mut failure, &combined);
        let snapshot = probe.unwrap();
        assert!(!snapshot.track_presence.has_video);
        assert_eq!(snapshot.audio_info.unwrap().codec, "EAC3");
        assert_eq!(snapshot.ffprobe_output, "richer ffprobe snapshot");

        let mut no_tracks = combined;
        no_tracks.track_presence = ffmpeg::StreamTrackPresence::default();
        let mut probe = None;
        let mut failure = Some("ffprobe timeout".into());
        recover_probe_from_combined(&mut probe, &mut failure, &no_tracks);
        assert!(probe.is_none());
        assert_eq!(failure.as_deref(), Some("ffprobe timeout"));
    }

    fn dispatch_row(index: usize, account: Option<(i64, usize)>) -> Channel {
        Channel {
            index,
            playlist: "p".into(),
            name: format!("row {}", index),
            group: "g".into(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: format!("http://provider.example/{}.ts", index),
            content_type: crate::models::channel::ContentType::Live,
            extinf_line: match account {
                Some((id, limit)) => format!(
                    "#EXTINF:-1 x-dispatcharr-account-id=\"{}\" x-dispatcharr-max-streams=\"{}\",row",
                    id, limit
                ),
                None => "#EXTINF:-1,row".into(),
            },
            metadata_lines: Vec::new(),
        }
    }

    #[tokio::test]
    async fn a_full_account_queue_does_not_block_other_rows() {
        let cancel = CancellationToken::new();
        // Account 1 allows one stream (queue of two); account 2 allows five.
        let mut queue = DispatchQueue::new(vec![
            dispatch_row(0, Some((1, 1))),
            dispatch_row(1, Some((1, 1))),
            dispatch_row(2, Some((1, 1))),
            dispatch_row(3, Some((2, 5))),
            dispatch_row(4, Some((2, 5))),
            dispatch_row(5, None),
        ]);
        let mut held = Vec::new();
        let mut order = Vec::new();
        for _ in 0..5 {
            let (channel, slot) = queue.next(&cancel).await.unwrap();
            order.push(channel.index);
            held.push(slot);
        }
        // Row 2 waits for account 1's queue; everything else went out.
        assert_eq!(order, vec![5, 0, 3, 1, 4]);
        let blocked =
            tokio::time::timeout(std::time::Duration::from_millis(50), queue.next(&cancel));
        assert!(blocked.await.is_err());
        held.remove(1); // row 0 finishes
        assert_eq!(queue.next(&cancel).await.unwrap().0.index, 2);
        assert!(queue.next(&cancel).await.is_none());
    }

    #[test]
    fn plain_playlists_keep_their_order() {
        let order = futures::executor::block_on(async {
            let cancel = CancellationToken::new();
            let mut queue = DispatchQueue::new(vec![dispatch_row(0, None), dispatch_row(1, None)]);
            let mut order = Vec::new();
            while let Some((channel, _)) = queue.next(&cancel).await {
                order.push(channel.index);
            }
            order
        });
        assert_eq!(order, vec![0, 1]);
    }

    #[tokio::test]
    async fn dispatch_queue_reconciles_conflicting_account_limits_to_strictest() {
        let cancel = CancellationToken::new();
        let mut queue = DispatchQueue::new(vec![
            dispatch_row(0, Some((7, 2))),
            dispatch_row(1, Some((7, 1))),
        ]);
        let first = queue.next_row(&cancel).await.unwrap();
        let second = queue.next_row(&cancel).await.unwrap();
        assert_eq!(first.account_limit, Some((7, 1)));
        assert_eq!(second.account_limit, Some((7, 1)));
        assert!(queue.next_row(&cancel).await.is_none());
    }

    #[tokio::test]
    async fn scan_complete_event_observes_stored_scan_log() {
        let dir =
            std::env::temp_dir().join(format!("iptv-scan-complete-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let saw_log_on_complete = Arc::new(AtomicBool::new(false));
        let saw_flag = Arc::clone(&saw_log_on_complete);
        let state_slot: Arc<std::sync::Mutex<Option<Arc<AppState>>>> =
            Arc::new(std::sync::Mutex::new(None));
        let state_slot_cb = Arc::clone(&state_slot);
        let host = crate::engine::host::HeadlessHost::new(
            dir.clone(),
            serde_json::Map::new(),
            move |event, _payload| {
                if event == "scan://complete"
                    && let Some(state) = state_slot_cb.lock().unwrap().as_ref()
                    && futures::executor::block_on(
                        state.with_window_scan_state("test-scope", |ws| ws.scan_log.is_some()),
                    )
                {
                    saw_flag.store(true, Ordering::SeqCst);
                }
            },
        );
        let state = crate::engine::host::Host::app_state(&host).clone();
        *state_slot.lock().unwrap() = Some(Arc::clone(&state));
        let config = ScanConfig {
            file_path: dir.join("empty.m3u").to_string_lossy().to_string(),
            source_identity: None,
            playlist_display_name: None,
            group_filter: None,
            channel_search: None,
            selected_indices: None,
            hide_vod_content: false,
            timeout: 2.0,
            extended_timeout: None,
            concurrency: 1,
            retries: 0,
            retry_backoff: RetryBackoff::None,
            user_agent: "Test/1.0".to_string(),
            skip_screenshots: true,
            profile_bitrate: false,
            ffprobe_timeout_secs: 5.0,
            ffmpeg_bitrate_timeout_secs: 10.0,
            accept_invalid_certs: false,
            proxy_file: None,
            test_geoblock: false,
            screenshots_dir: None,
            auto_capture_sample_clips: false,
            sample_clip_duration_secs: 5,
            client_capabilities: None,
        };
        let _ =
            finish_empty_scan(&host, &state, "test-scope", "run-1", 0, &config, Vec::new()).await;
        assert!(
            saw_log_on_complete.load(Ordering::SeqCst),
            "scan_log must be stored before scan://complete is emitted"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn waiting_on_a_busy_account_holds_no_scan_slot() {
        let scan = Arc::new(Semaphore::new(1));
        let account = Arc::new(Semaphore::new(1));
        let busy = Arc::clone(&account).try_acquire_owned().unwrap();
        let cancel = CancellationToken::new();

        let waiter = {
            let (scan, account, cancel) = (Arc::clone(&scan), Arc::clone(&account), cancel.clone());
            tokio::spawn(async move {
                acquire_account_then_scan(&account, &scan, &cancel)
                    .await
                    .is_ok()
            })
        };
        tokio::task::yield_now().await;
        // Another provider (or a duplicate-URL row) can use the scan slot
        // while the waiter's account is busy.
        let other = Arc::clone(&scan)
            .try_acquire_owned()
            .expect("scan slot free while the account is busy");
        drop(other);
        drop(busy);
        assert!(waiter.await.unwrap());
    }
    use tokio_util::sync::CancellationToken;

    fn make_result(
        index: usize,
        status: ChannelStatus,
        low_framerate: bool,
        mismatched: bool,
    ) -> ChannelResult {
        ChannelResult {
            index,
            playlist: "fixture.m3u8".to_string(),
            name: format!("Channel {}", index),
            group: "Test".to_string(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: format!("http://example.com/{}.m3u8", index),
            content_type: crate::models::channel::ContentType::Live,
            status,
            codec: None,
            resolution: None,
            width: None,
            height: None,
            fps: None,
            latency_ms: None,
            hdr_format: None,
            video_bitrate: None,
            audio_bitrate: None,
            audio_codec: None,
            audio_channel_layout: None,
            audio_only: false,
            screenshot_path: None,
            screenshot_error_reason: None,
            probe_error_reason: None,
            sample_clip_path: None,
            sample_clip_format: None,
            label_mismatches: if mismatched {
                vec!["Label mismatch".to_string()]
            } else {
                Vec::new()
            },
            low_framerate,
            frozen_video: false,
            low_bitrate: false,
            error_message: None,
            channel_id: "id".to_string(),
            extinf_line: "#EXTINF:-1,Test".to_string(),
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: None,
            error_reason: None,
            drm_system: None,
        }
    }

    fn make_channel(index: usize) -> Channel {
        Channel {
            index,
            playlist: "fixture.m3u8".to_string(),
            name: format!("Channel {}", index),
            group: "Test".to_string(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: format!("http://example.com/{}.m3u8", index),
            content_type: crate::models::channel::ContentType::Live,
            extinf_line: "#EXTINF:-1,Test".to_string(),
            metadata_lines: Vec::new(),
        }
    }

    fn make_shared_result() -> SharedUrlResult {
        SharedUrlResult {
            status: ChannelStatus::Alive,
            drm_system: None,
            latency_ms: None,
            codec: None,
            resolution: None,
            width: None,
            height: None,
            fps: None,
            hdr_format: None,
            video_bitrate: None,
            audio_bitrate: None,
            audio_codec: None,
            audio_channel_layout: None,
            audio_only: false,
            screenshot_path: None,
            screenshot_error_reason: None,
            probe_error_reason: None,
            sample_clip: None,
            low_framerate: false,
            frozen_video: false,
            low_bitrate: false,
            stream_url: Some("https://example.com/live.m3u8".to_string()),
            retry_count: None,
            error_reason: None,
            channel_log: ChannelDebugLog::default(),
        }
    }

    #[test]
    fn empty_standalone_profile_uses_na_only_without_a_probed_bitrate() {
        let mut shared = make_shared_result();
        let empty = ffmpeg::BitrateProfile {
            bitrate_kbps: None,
            frozen_video: false,
        };
        shared.apply_standalone_profile(empty.clone());
        assert_eq!(shared.video_bitrate.as_deref(), Some("N/A"));

        shared.video_bitrate = Some("3200 kbps".to_string());
        shared.apply_standalone_profile(empty);
        assert_eq!(shared.video_bitrate.as_deref(), Some("3200 kbps"));
        shared.apply_profile(None, false);
        assert_eq!(shared.video_bitrate.as_deref(), Some("3200 kbps"));
        shared.apply_profile(Some(2100), false);
        assert_eq!(shared.video_bitrate.as_deref(), Some("2100 kbps"));
    }

    #[test]
    fn low_bitrate_flags_only_measured_alive_video_below_minimum() {
        let with_bitrate = |bitrate: &str| SharedUrlResult {
            video_bitrate: Some(bitrate.to_string()),
            ..make_shared_result()
        };
        assert!(is_low_bitrate(&with_bitrate("300 kbps"), Some(500)));
        assert!(!is_low_bitrate(&with_bitrate("500 kbps"), Some(500)));
        assert!(!is_low_bitrate(&with_bitrate("300 kbps"), None));
        assert!(!is_low_bitrate(&with_bitrate("N/A"), Some(500)));
        assert!(!is_low_bitrate(&make_shared_result(), Some(500)));
        assert!(!is_low_bitrate(
            &SharedUrlResult {
                audio_only: true,
                ..with_bitrate("64 kbps")
            },
            Some(500)
        ));
        assert!(!is_low_bitrate(
            &SharedUrlResult {
                status: ChannelStatus::Dead,
                ..with_bitrate("300 kbps")
            },
            Some(500)
        ));
    }

    #[test]
    fn scan_debug_log_redacts_all_url_fields_before_storage() {
        let sensitive_url = "http://provider.example/live/user/pass/42.ts?token=secret";
        let redacted = redact_channel_debug_log(ChannelDebugLog {
            channel_url: sensitive_url.to_string(),
            redirect_chain: vec![sensitive_url.to_string()],
            diagnostics_output: Some(format!(r#"{{"filename":"{sensitive_url}"}}"#)),
            final_reason: Some(format!("Probe failed for {sensitive_url}")),
            screenshot_error_reason: Some(format!("Screenshot failed for {sensitive_url}")),
            probe_error_reason: Some(format!("ffprobe failed for {sensitive_url}")),
            attempts: vec![crate::models::scan_log::ChannelAttemptDebugLog {
                redirect_chain: vec![sensitive_url.to_string()],
                ..Default::default()
            }],
            ..Default::default()
        });

        assert_eq!(
            redacted.channel_url,
            "http://provider.example/live/***/***/42.ts?***"
        );
        assert_eq!(
            redacted.redirect_chain.as_slice(),
            std::slice::from_ref(&redacted.channel_url)
        );
        assert_eq!(
            redacted.attempts[0].redirect_chain.as_slice(),
            std::slice::from_ref(&redacted.channel_url)
        );
        assert_eq!(
            redacted.diagnostics_output.as_deref(),
            Some(r#"{"filename":"http://provider.example/live/***/***/42.ts?***"}"#)
        );
        assert_eq!(
            redacted.final_reason.as_deref(),
            Some("Probe failed for http://provider.example/live/***/***/42.ts?***")
        );
        assert_eq!(
            redacted.screenshot_error_reason.as_deref(),
            Some("Screenshot failed for http://provider.example/live/***/***/42.ts?***")
        );
        assert_eq!(
            redacted.probe_error_reason.as_deref(),
            Some("ffprobe failed for http://provider.example/live/***/***/42.ts?***")
        );
    }

    #[test]
    fn resumed_results_use_current_playlist_metadata() {
        let mut result = make_result(1, ChannelStatus::Alive, false, false);
        result.catchup = Some("stale".to_string());
        result.catchup_days = Some(1);
        result.catchup_source = Some("https://old.example/archive".to_string());
        let mut entries = vec![resume::CheckpointResumeEntry {
            result,
            channel_log: None,
        }];
        let mut channel = make_channel(1);
        channel.playlist = "provider/current.m3u".to_string();
        channel.tvg_id = Some("current-epg-id".to_string());
        channel.catchup = Some("xc".to_string());
        channel.catchup_days = Some(7);
        channel.catchup_source = Some("https://new.example/archive".to_string());
        channel.extinf_line = "#EXTINF:-1 catchup=\"xc\" catchup-days=\"7\",Test".to_string();

        refresh_resumed_playlist_metadata(&mut entries, std::slice::from_ref(&channel));

        assert_eq!(entries[0].result.playlist, channel.playlist);
        assert_eq!(entries[0].result.tvg_id.as_deref(), Some("current-epg-id"));
        assert_eq!(entries[0].result.catchup.as_deref(), Some("xc"));
        assert_eq!(entries[0].result.catchup_days, Some(7));
        assert_eq!(
            entries[0].result.catchup_source.as_deref(),
            Some("https://new.example/archive")
        );
        assert_eq!(entries[0].result.extinf_line, channel.extinf_line);
    }

    #[test]
    fn canonicalize_stream_url_removes_default_port_and_fragment() {
        assert_eq!(
            canonicalize_stream_url(" http://Example.com:80/live/stream#frag "),
            "http://example.com/live/stream"
        );
        assert_eq!(
            canonicalize_stream_url("https://Example.com:443/live/stream?token=abc#part"),
            "https://example.com/live/stream?token=abc"
        );
    }

    #[test]
    fn canonicalize_stream_url_for_non_url_is_trim_only() {
        assert_eq!(
            canonicalize_stream_url("  not-a-valid-url  "),
            "not-a-valid-url"
        );
    }

    #[test]
    fn playlist_preview_cache_key_from_parts_matches_scan_config_shape() {
        assert_eq!(
            playlist_preview_cache_key_from_parts(
                "/tmp/playlist.m3u8",
                Some("saved:abc"),
                Some("My Playlist"),
                Some("Sports"),
                Some("arsenal"),
            ),
            "/tmp/playlist.m3u8|i:saved:abc|n:My Playlist|g:Sports|s:arsenal"
        );
    }

    #[test]
    fn source_fingerprint_tracks_nested_playlist_changes() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("iptv-scan-fingerprint-{unique}"));
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).expect("nested fixture dir should be created");

        let first_playlist = nested.join("first.m3u8");
        std::fs::write(
            &first_playlist,
            "#EXTM3U\n#EXTINF:-1,One\nhttp://example.com/one.m3u8\n",
        )
        .expect("first fixture should be writable");
        let initial = source_fingerprint(&root.to_string_lossy())
            .expect("directory fingerprint should be available");

        std::fs::write(
            &first_playlist,
            "#EXTM3U\n#EXTINF:-1,One Updated\nhttp://example.com/one.m3u8\n",
        )
        .expect("nested fixture should be editable");
        let after_edit = source_fingerprint(&root.to_string_lossy())
            .expect("edited directory fingerprint should be available");
        assert_ne!(initial, after_edit);

        let second_playlist = root.join("second.m3u");
        std::fs::write(
            &second_playlist,
            "#EXTM3U\n#EXTINF:-1,Two\nhttp://example.com/two.m3u8\n",
        )
        .expect("second fixture should be writable");
        let after_add = source_fingerprint(&root.to_string_lossy())
            .expect("expanded directory fingerprint should be available");
        assert_ne!(after_edit, after_add);

        std::fs::remove_file(&second_playlist).expect("second fixture should be removable");
        let after_remove = source_fingerprint(&root.to_string_lossy())
            .expect("reduced directory fingerprint should be available");
        assert_ne!(after_add, after_remove);

        std::fs::remove_dir_all(root).expect("fixture directory should be removable");
    }

    #[test]
    fn selected_channel_filter_keeps_all_when_none() {
        let mut channels = vec![make_channel(0), make_channel(1), make_channel(2)];
        filter_channels_by_selection(&mut channels, &None);
        assert_eq!(channels.len(), 3);
    }

    #[test]
    fn selected_channel_filter_keeps_only_selected_indices() {
        let mut channels = vec![make_channel(0), make_channel(1), make_channel(2)];
        let selected = Some(vec![2, 0]);
        filter_channels_by_selection(&mut channels, &selected);
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].index, 0);
        assert_eq!(channels[1].index, 2);
    }

    #[test]
    fn selected_channel_filter_handles_sparse_indices() {
        let mut channels = vec![make_channel(0), make_channel(2), make_channel(5)];
        let selected = Some(vec![5, 0]);
        filter_channels_by_selection(&mut channels, &selected);
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].index, 0);
        assert_eq!(channels[1].index, 5);
    }

    #[test]
    fn content_type_filter_keeps_all_when_disabled() {
        let mut live = make_channel(0);
        let mut movie = make_channel(1);
        let mut series = make_channel(2);
        live.content_type = crate::models::channel::ContentType::Live;
        movie.content_type = crate::models::channel::ContentType::Movie;
        series.content_type = crate::models::channel::ContentType::Series;
        let mut channels = vec![live, movie, series];
        filter_channels_by_content_type(&mut channels, false);
        assert_eq!(channels.len(), 3);
    }

    #[test]
    fn content_type_filter_drops_movies_and_series_when_enabled() {
        let mut live = make_channel(0);
        let mut movie = make_channel(1);
        let mut series = make_channel(2);
        live.content_type = crate::models::channel::ContentType::Live;
        movie.content_type = crate::models::channel::ContentType::Movie;
        series.content_type = crate::models::channel::ContentType::Series;
        let mut channels = vec![live, movie, series];
        filter_channels_by_content_type(&mut channels, true);
        assert_eq!(channels.len(), 1);
        assert_eq!(channels[0].index, 0);
        assert!(matches!(
            channels[0].content_type,
            crate::models::channel::ContentType::Live
        ));
    }

    #[test]
    fn concurrent_start_guard_rejects_second_start() {
        let mut scanning = false;
        assert!(try_mark_scan_started(&mut scanning).is_ok());
        assert!(try_mark_scan_started(&mut scanning).is_err());
    }

    #[test]
    fn generated_run_ids_are_unique() {
        let first = next_scan_run_id();
        let second = next_scan_run_id();
        assert_ne!(first, second);
    }

    #[test]
    fn scan_counters_follow_event_order() {
        let mut counters = ScanCounters::default();
        let total = 4usize;

        let alive = make_result(0, ChannelStatus::Alive, true, true);
        counters.apply(&alive);
        let progress = counters.as_progress(total);
        assert_eq!(progress.completed, 1);
        assert_eq!(progress.alive, 1);
        assert_eq!(progress.dead, 0);
        assert_eq!(progress.geoblocked, 0);
        assert_eq!(progress.drm, 0);

        let geoblocked = make_result(1, ChannelStatus::Geoblocked, false, false);
        counters.apply(&geoblocked);
        let drm = make_result(2, ChannelStatus::Drm, false, false);
        counters.apply(&drm);
        let dead = make_result(3, ChannelStatus::Dead, false, false);
        counters.apply(&dead);

        let summary = counters.as_summary(total);
        assert_eq!(summary.total, 4);
        assert_eq!(summary.alive, 1);
        assert_eq!(summary.dead, 1);
        assert_eq!(summary.geoblocked, 1);
        assert_eq!(summary.drm, 1);
        assert_eq!(summary.low_framerate, 1);
        assert_eq!(summary.mislabeled, 1);
        assert!(summary.playlist_score.is_none());
    }

    #[test]
    fn label_check_reads_the_dispatcharr_stream_name() {
        let mut channel = make_channel(0);
        channel.name = "Demo News".to_string();
        channel.extinf_line =
            "#EXTINF:-1 x-dispatcharr-stream-id=\"7\" x-dispatcharr-stream-name=\"US: DEMO NEWS 4K\",Demo News"
                .to_string();
        let mut shared = make_shared_result();
        shared.resolution = Some("720p".to_string());

        let result = build_channel_result(&channel, &shared);

        assert_eq!(result.label_mismatches, vec!["Expected 4K, got 720p"]);
    }

    #[test]
    fn parallel_screenshot_outcome_preserves_success_path() {
        let mut shared = make_shared_result();
        shared.screenshot_error_reason = Some("old error".to_string());
        shared.channel_log.screenshot_error_reason = Some("old error".to_string());

        apply_parallel_screenshot_outcome(&mut shared, Ok(Some("/tmp/channel.png".to_string())));

        assert_eq!(shared.screenshot_path.as_deref(), Some("/tmp/channel.png"));
        assert!(shared.screenshot_error_reason.is_none());
        assert!(shared.channel_log.screenshot_error_reason.is_none());
    }

    #[test]
    fn parallel_screenshot_outcome_preserves_error_reason() {
        let mut shared = make_shared_result();

        apply_parallel_screenshot_outcome(
            &mut shared,
            Err(AppError::Other(
                "ffmpeg exited with 1 - no stderr output".to_string(),
            )),
        );

        assert!(shared.screenshot_path.is_none());
        assert_eq!(
            shared.screenshot_error_reason.as_deref(),
            Some("ffmpeg exited with 1 - no stderr output")
        );
        assert_eq!(
            shared.channel_log.screenshot_error_reason.as_deref(),
            Some("ffmpeg exited with 1 - no stderr output")
        );
    }

    #[test]
    fn combined_screenshot_outcome_uses_primary_path() {
        let mut shared = make_shared_result();
        shared.screenshot_error_reason = Some("old error".to_string());
        shared.channel_log.screenshot_error_reason = Some("old error".to_string());

        apply_combined_screenshot_outcome(
            &mut shared,
            Some("/tmp/combined.webp".to_string()),
            Some("ignored error".to_string()),
            Some(Ok("/tmp/fallback.png".to_string())),
        );

        assert_eq!(
            shared.screenshot_path.as_deref(),
            Some("/tmp/combined.webp")
        );
        assert!(shared.screenshot_error_reason.is_none());
        assert!(shared.channel_log.screenshot_error_reason.is_none());
    }

    #[test]
    fn combined_screenshot_outcome_preserves_fallback_failure_reason() {
        let mut shared = make_shared_result();

        apply_combined_screenshot_outcome(
            &mut shared,
            None,
            Some("primary failure".to_string()),
            Some(Err(AppError::Other("fallback failure".to_string()))),
        );

        assert!(shared.screenshot_path.is_none());
        assert_eq!(
            shared.screenshot_error_reason.as_deref(),
            Some("fallback failure")
        );
        assert_eq!(
            shared.channel_log.screenshot_error_reason.as_deref(),
            Some("fallback failure")
        );
    }

    #[tokio::test]
    async fn cancel_scan_token_cancels_active_token() {
        let state = AppState::new();
        let token = CancellationToken::new();
        let scan_scope = "main";

        state
            .with_window_scan_state(scan_scope, |scan_state| {
                scan_state.cancel_token = Some(token.clone());
            })
            .await;

        cancel_scan_token(state.as_ref(), scan_scope).await;
        assert!(token.is_cancelled());
    }

    #[tokio::test]
    async fn cancel_quick_check_cancels_registered_token() {
        let state = AppState::new();
        let token = CancellationToken::new();

        state
            .register_quick_check("archive-probe".to_string(), token.clone())
            .await;
        state.cancel_quick_check("archive-probe").await;

        assert!(token.is_cancelled());
    }

    fn logged_scan(playlist_path: &str, channel_indices: &[usize]) -> ScanDebugLog {
        ScanDebugLog {
            run_id: "scan-run-earlier".to_string(),
            playlist_path: playlist_path.to_string(),
            source_identity: None,
            started_at_epoch_ms: 0,
            finished_at_epoch_ms: 0,
            summary: ScanSummary {
                total: channel_indices.len(),
                alive: 0,
                dead: 0,
                placeholder: 0,
                geoblocked: 0,
                drm: 0,
                low_framerate: 0,
                mislabeled: 0,
                playlist_score: None,
            },
            channels: channel_indices
                .iter()
                .map(|&channel_index| ChannelDebugLog {
                    channel_index,
                    ..Default::default()
                })
                .collect(),
        }
    }

    #[tokio::test]
    async fn a_scan_of_selected_rows_keeps_the_other_rows_log_entries() {
        let state = AppState::new();
        let config = ScanConfig {
            selected_indices: Some(vec![1]),
            ..crate::models::scan::tests::valid_config()
        };
        state
            .with_window_scan_state("main", |scan_state| {
                scan_state.scan_log = Some(logged_scan(&config.file_path, &[0, 1, 2]));
            })
            .await;

        let pending = begin_scan(&state, "main", config.clone()).await.unwrap();
        state
            .with_window_scan_state("main", |scan_state| assert!(scan_state.scan_log.is_none()))
            .await;
        let rescanned = ChannelDebugLog {
            channel_index: 1,
            final_verdict: "alive".to_string(),
            ..Default::default()
        };
        store_scan_log(
            &state,
            "main",
            &pending.run_id,
            &config,
            0,
            logged_scan(&config.file_path, &[1]).summary,
            vec![rescanned],
            pending.carried_channel_logs,
        )
        .await;

        let channels = state
            .with_window_scan_state("main", |scan_state| scan_state.scan_log.clone())
            .await
            .unwrap()
            .channels;
        let logged: Vec<(usize, &str)> = channels
            .iter()
            .map(|channel| (channel.channel_index, channel.final_verdict.as_str()))
            .collect();
        assert_eq!(logged, vec![(0, ""), (1, "alive"), (2, "")]);
    }

    #[test]
    fn only_a_scan_of_selected_rows_in_the_same_source_carries_entries() {
        let config = crate::models::scan::tests::valid_config();
        let earlier = || Some(logged_scan(&config.file_path, &[0, 1]));
        let selected = ScanConfig {
            selected_indices: Some(vec![0]),
            ..config.clone()
        };

        assert!(carried_channel_logs(earlier(), &config).is_empty());
        let other_source = ScanConfig {
            file_path: "/tmp/other.m3u8".to_string(),
            ..selected.clone()
        };
        assert!(carried_channel_logs(earlier(), &other_source).is_empty());
        let carried = carried_channel_logs(earlier(), &selected);
        assert_eq!(carried.len(), 1);
        assert_eq!(carried[0].channel_index, 1);
    }

    #[tokio::test]
    async fn reset_scan_state_cancels_token_and_clears_flag() {
        let state = AppState::new();
        let token = CancellationToken::new();
        let scan_scope = "main";
        let other_scope = "secondary";

        state
            .with_window_scan_state(scan_scope, |scan_state| {
                scan_state.cancel_token = Some(token.clone());
                scan_state.scanning = true;
                scan_state.paused = true;
                scan_state.current_run_id = Some("scan-run-test".to_string());
                scan_state.scan_log = Some(logged_scan("/tmp/test.m3u8", &[0]));
            })
            .await;
        state
            .with_window_scan_state(other_scope, |scan_state| {
                scan_state.scanning = true;
                scan_state.current_run_id = Some("scan-run-other".to_string());
            })
            .await;

        reset_scan_state(state.as_ref(), scan_scope).await;

        assert!(token.is_cancelled());
        state
            .with_window_scan_state(scan_scope, |scan_state| {
                assert!(!scan_state.scanning);
                assert!(!scan_state.paused);
                assert!(scan_state.current_run_id.is_none());
                assert!(scan_state.scan_log.is_none());
            })
            .await;
        state
            .with_window_scan_state(other_scope, |scan_state| {
                assert!(scan_state.scanning);
                assert_eq!(scan_state.current_run_id.as_deref(), Some("scan-run-other"));
            })
            .await;
    }

    #[tokio::test]
    async fn clear_pre_spawn_scan_state_clears_flag_and_token() {
        let state = AppState::new();
        let token = CancellationToken::new();
        let scan_scope = "main";

        state
            .with_window_scan_state(scan_scope, |scan_state| {
                scan_state.cancel_token = Some(token);
                scan_state.scanning = true;
                scan_state.paused = true;
                scan_state.current_run_id = Some("scan-run-test".to_string());
            })
            .await;

        clear_pre_spawn_scan_state(state.as_ref(), scan_scope).await;

        state
            .with_window_scan_state(scan_scope, |scan_state| {
                assert!(!scan_state.scanning);
                assert!(scan_state.cancel_token.is_none());
                assert!(!scan_state.paused);
                assert!(scan_state.current_run_id.is_none());
            })
            .await;
    }

    #[tokio::test]
    async fn window_pause_handle_stays_synced_with_state_mutations() {
        let state = AppState::new();
        let (paused_flag, _notify) = state.window_pause_handle("main").await;
        assert!(!paused_flag.load(Ordering::Acquire));

        state
            .with_window_scan_state("main", |scan_state| {
                scan_state.paused = true;
            })
            .await;
        assert!(paused_flag.load(Ordering::Acquire));

        state
            .with_window_scan_state("main", |scan_state| {
                scan_state.paused = false;
            })
            .await;
        assert!(!paused_flag.load(Ordering::Acquire));
    }

    #[test]
    fn into_channel_result_matches_build_channel_result_field_for_field() {
        let channel = Channel {
            index: 7,
            playlist: "synthetic.m3u8".to_string(),
            name: "Synthetic 7 HD".to_string(),
            group: "Sports".to_string(),
            language: Some("en".to_string()),
            tvg_id: Some("epg-7".to_string()),
            tvg_name: Some("Synthetic 7".to_string()),
            tvg_logo: Some("https://cdn.example.invalid/7.png".to_string()),
            tvg_chno: Some("7".to_string()),
            catchup: Some("default".to_string()),
            catchup_days: Some(7),
            catchup_source: Some("https://cdn.example.invalid/catchup/7".to_string()),
            url: "https://stream.example.invalid/live/7.ts".to_string(),
            content_type: crate::models::channel::ContentType::Live,
            extinf_line: "#EXTINF:-1,Synthetic 7 HD".to_string(),
            metadata_lines: vec!["#EXTVLCOPT:http-user-agent=test".to_string()],
        };
        let mut shared = make_shared_result();
        shared.codec = Some("h264".to_string());
        shared.resolution = Some("1080p".to_string());
        shared.width = Some(1920);
        shared.height = Some(1080);
        shared.fps = Some(50);
        shared.latency_ms = Some(123);
        shared.video_bitrate = Some("4500 kbps".to_string());
        shared.audio_codec = Some("AAC".to_string());
        shared.audio_bitrate = Some("128".to_string());
        shared.audio_channel_layout = Some("Stereo".to_string());
        shared.stream_url = Some("https://cdn.example.invalid/resolved/7.ts".to_string());
        shared.retry_count = Some(1);

        let expected = build_channel_result(&channel, &shared);
        let (actual, actual_log) = into_channel_result(channel.clone(), shared);
        assert_eq!(
            serde_json::to_value(&actual).unwrap(),
            serde_json::to_value(&expected).unwrap()
        );
        assert_eq!(actual_log.channel_index, channel.index);
        assert_eq!(actual_log.channel_name, channel.name);
        assert_eq!(actual_log.channel_url, channel.url);
    }

    #[tokio::test]
    async fn probe_in_parallel_retries_combined_ffmpeg_after_single_connection_rejection() {
        check_single_slot_diagnostics(true).await;
    }

    #[tokio::test]
    async fn bitrate_only_waits_for_ffprobe_without_retries() {
        check_single_slot_diagnostics(false).await;
    }

    async fn check_single_slot_diagnostics(want_screenshot: bool) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!(
            "iptv-single-conn-retry-{want_screenshot}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let host =
            crate::engine::host::HeadlessHost::new(dir.clone(), serde_json::Map::new(), |_, _| {});
        let (ffmpeg_ok, ffprobe_ok) = ffmpeg::check_availability(&host).await;
        if !ffmpeg_ok || !ffprobe_ok {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        // Generate a tiny real MPEG-TS clip with bundled ffmpeg.
        let ffmpeg_bin = ffmpeg::resolve_binary(&host, "ffmpeg");
        let ts_out = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=1:size=160x120:rate=25",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1",
                "-c:v",
                "mpeg2video",
                "-c:a",
                "mp2",
                "-f",
                "mpegts",
                "pipe:1",
            ])
            .output()
            .expect("ffmpeg generates synthetic TS");
        assert!(ts_out.status.success() && !ts_out.stdout.is_empty());
        let ts_bytes = Arc::new(ts_out.stdout);

        // Distinguish combined `ffmpeg` (which sends `ctx.user_agent`) from
        // `ffprobe` (which uses Lavf's default UA): deterministically reject
        // the first combined `ffmpeg` request with HTTP 503 while letting
        // `ffprobe` succeed, then serve 200 OK to the sequential retry.
        const COMBINED_FFMPEG_UA: &str = "IPTVChecker-FFmpeg-Combined";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ffprobe_requests = Arc::new(AtomicUsize::new(0));
        let ffmpeg_requests = Arc::new(AtomicUsize::new(0));
        let ffprobe_s = Arc::clone(&ffprobe_requests);
        let ffmpeg_s = Arc::clone(&ffmpeg_requests);
        let ts_s = Arc::clone(&ts_bytes);
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let ffprobe_reqs = Arc::clone(&ffprobe_s);
                let ffmpeg_reqs = Arc::clone(&ffmpeg_s);
                let ts = Arc::clone(&ts_s);
                tokio::spawn(async move {
                    let mut raw = Vec::with_capacity(512);
                    let mut buf = [0u8; 1024];
                    while !raw.windows(4).any(|window| window == b"\r\n\r\n") && raw.len() < 8192 {
                        match socket.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => raw.extend_from_slice(&buf[..n]),
                        }
                    }
                    let req = String::from_utf8_lossy(&raw);
                    if req.contains(COMBINED_FFMPEG_UA) {
                        let attempt = ffmpeg_reqs.fetch_add(1, Ordering::AcqRel);
                        if want_screenshot && attempt == 0 {
                            let _ = socket
                                .write_all(
                                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                )
                                .await;
                            return;
                        }
                    } else {
                        ffprobe_reqs.fetch_add(1, Ordering::AcqRel);
                        if !want_screenshot {
                            // Reject the probe if profiling starts while it holds the slot.
                            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                            if ffmpeg_reqs.load(Ordering::Acquire) != 0 {
                                return;
                            }
                        }
                    }
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        ts.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&ts).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        // Use an extensionless live path so ffprobe/ffmpeg connect directly to
        // our mock server instead of rewriting User-Agent through stream_proxy.
        let url = format!("http://{addr}/live/single_slot");
        let cancel = CancellationToken::new();
        let client = reqwest::Client::new();
        let diagnostics_semaphore = Arc::new(Semaphore::new(2));
        let clip_write_lock = tokio::sync::Mutex::new(());
        let ctx = SharedCheckContext {
            host: &host,
            client: &client,
            dns_resolver: None,
            timeout: 5.0,
            retries: 0,
            retry_backoff: RetryBackoff::None,
            extended_timeout: None,
            user_agent: COMBINED_FFMPEG_UA,
            cancel: &cancel,
            proxy_list: &None,
            test_geoblock: false,
            ffmpeg_ok,
            ffprobe_ok,
            profile_bitrate_flag: true,
            ffprobe_timeout_secs: 8.0,
            ffmpeg_bitrate_timeout_secs: 18.0,
            low_fps_threshold: 23.0,
            min_video_bitrate_kbps: None,
            screenshot_format: ScreenshotFormat::Webp,
            low_space_threshold_gb: 0.0,
            diagnostics_semaphore: &diagnostics_semaphore,
            clip_write_lock: &clip_write_lock,
            single_connection_mode: false,
            prune_superseded_clips: false,
        };
        let shots_dir = dir.to_string_lossy().to_string();
        let probe = ProbeTarget {
            channel_url: &url,
            target_url: &url,
            dispatcharr_single_pass: false,
            want_screenshot,
            sample_clip_secs: None,
            screenshots_dir: Some(&shots_dir),
            screenshot_file_name: "single-slot-test",
        };
        let mut shared = make_shared_result();
        let permit = diagnostics_semaphore.clone().acquire_owned().await.ok();
        let _ = probe_in_parallel(&ctx, &probe, &mut shared, &diagnostics_semaphore, permit).await;

        server.abort();
        assert!(
            ffprobe_requests.load(Ordering::Acquire) >= 1,
            "expected ffprobe request to succeed"
        );
        assert_eq!(
            ffmpeg_requests.load(Ordering::Acquire),
            if want_screenshot { 2 } else { 1 }
        );
        assert!(
            shared.codec.is_some(),
            "ffprobe metadata should be populated"
        );
        assert!(
            shared.screenshot_path.is_some() == want_screenshot,
            "unexpected screenshot outcome: {:?}",
            shared.screenshot_error_reason
        );
        assert!(
            shared.video_bitrate.as_deref().is_some_and(|v| v != "N/A"),
            "expected a measured bitrate, got: {:?}",
            shared.video_bitrate
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn combined_diag_timeout_preserves_screenshot_floor_when_bitrate_timeout_is_low() {
        assert_eq!(
            resolve_combined_diag_timeout(true, true, None, 5.0, 8.0),
            MIN_SCREENSHOT_DIAGNOSTIC_TIMEOUT_SECS
        );
        assert_eq!(
            resolve_combined_diag_timeout(true, true, None, 30.0, 8.0),
            30.0
        );
        assert_eq!(
            resolve_combined_diag_timeout(true, false, None, 5.0, 8.0),
            5.0
        );
        assert_eq!(
            resolve_combined_diag_timeout(false, true, None, 5.0, 8.0),
            MIN_SCREENSHOT_DIAGNOSTIC_TIMEOUT_SECS
        );
        assert_eq!(
            resolve_combined_diag_timeout(false, false, None, 5.0, 8.0),
            8.0
        );
    }

    #[test]
    fn combined_clip_capture_does_not_hold_lock_for_extended_diagnostics_timeout() {
        for run_bitrate in [false, true] {
            for want_screenshot in [false, true] {
                for secs in [5, 10] {
                    assert_eq!(
                        resolve_combined_diag_timeout(
                            run_bitrate,
                            want_screenshot,
                            Some(secs),
                            300.0,
                            300.0,
                        ),
                        f64::from(secs) + 20.0,
                    );
                }
                assert_eq!(
                    resolve_combined_diag_timeout(run_bitrate, want_screenshot, None, 300.0, 300.0,),
                    300.0,
                );
            }
        }
    }
}
