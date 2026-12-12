//! Manual sample clip capture and access to saved media artifacts
//! (screenshots and sample clips) from the selected-channel sidebar.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use sha2::{Digest, Sha256};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use tokio_util::sync::CancellationToken;

use crate::commands::player::open_local_media;
use crate::commands::settings::{
    ArtifactKind, MAX_SCREENSHOT_BYTES, allowed_artifact_roots, media_cache_root,
    register_media_root, validate_artifact_path,
};
use crate::engine::host::Host;
use crate::engine::proxy_common::parse_byte_range;
use crate::engine::scan::ffmpeg_target_url;
use crate::engine::{cast_proxy, checker, disk, ffmpeg, stream_proxy};
use crate::error::AppError;
use crate::models::channel::SampleClipFormat;
use crate::state::AppState;

/// Path prefix on the localhost streaming proxy that serves a saved sample
/// clip for inline `<video>` preview: `/artifact/<token>/<base64url path>`.
const PREVIEW_ROUTE_PREFIX: &str = "/artifact/";
/// Per-launch secret for preview URLs. The streaming proxy port is reachable
/// by any local process, so only URLs minted by the app are served.
static PREVIEW_TOKEN: LazyLock<String> = LazyLock::new(cast_proxy::generate_token);
/// Cache subdirectory for clips captured outside a scan. Its scan metadata
/// keeps it under the same retention and low-space eviction as scan runs.
const MANUAL_CAPTURE_DIR: &str = "manual-samples";
const DISPATCHARR_TEARDOWN_RETRIES: u32 = 3;
const CAPTURE_URL_SCHEMES: &[&str] = &[
    "http", "https", "rtmp", "rtmps", "rtsp", "rtsps", "rtp", "udp",
];

/// Only hand ffmpeg network stream URLs, never local files or protocol
/// wrappers such as `concat:`.
fn ensure_capture_url(url: &str) -> Result<(), AppError> {
    let allowed = url::Url::parse(url)
        .map(|parsed| CAPTURE_URL_SCHEMES.contains(&parsed.scheme()))
        .unwrap_or(false);
    if allowed {
        Ok(())
    } else {
        Err(AppError::Other(
            "Sample clips can only be captured from network streams".to_string(),
        ))
    }
}

/// Resolve where a manual capture is written: the custom media folder when
/// set, otherwise a dedicated cache directory. Refuses to capture when space
/// is critical. Eviction stays with scans, so a capture never deletes the
/// screenshots of the results on screen.
fn prepare_manual_capture_dir(
    cache_root: &Path,
    custom_dir: Option<&str>,
    low_space_threshold_gb: f64,
) -> Result<PathBuf, AppError> {
    let dir = match custom_dir {
        Some(dir) => PathBuf::from(dir),
        None => cache_root.join(MANUAL_CAPTURE_DIR),
    };
    std::fs::create_dir_all(&dir).map_err(|error| {
        AppError::Other(format!("Failed to create sample clip directory: {}", error))
    })?;

    if custom_dir.is_none() {
        let scan_started_at_epoch_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        let meta = serde_json::json!({
            "scan_started_at_epoch_ms": scan_started_at_epoch_ms,
            "source_identity": MANUAL_CAPTURE_DIR,
        });
        if let Err(error) = std::fs::write(dir.join(".scan-meta.json"), meta.to_string()) {
            log::warn!("Failed to write manual capture metadata: {}", error);
        }
    }

    if disk::classify_space(&dir, low_space_threshold_gb) == disk::DiskSpaceTier::Critical {
        return Err(AppError::Other(
            "Not enough free disk space to capture a sample clip".to_string(),
        ));
    }
    Ok(dir)
}

#[tauri::command]
pub async fn capture_sample_clip(
    app: tauri::AppHandle,
    channel_index: usize,
    channel_name: String,
    url: String,
    stream_url: Option<String>,
    source: String,
) -> Result<ffmpeg::SampleClip, AppError> {
    ensure_capture_url(&url)?;
    let stream_url = stream_url.filter(|value| ensure_capture_url(value).is_ok());
    let state = app.state::<Arc<AppState>>().inner().clone();
    let _capture_guard = state
        .sample_capture_lock
        .try_lock()
        .map_err(|_| AppError::Other("Another sample is being captured.".to_string()))?;
    let (ffmpeg_available, _) = ffmpeg::check_availability(&app).await;
    if !ffmpeg_available {
        return Err(AppError::FfmpegNotAvailable);
    }

    let (user_agent, duration_secs, custom_dir, low_space_threshold_gb) = {
        let state = app.state::<Arc<AppState>>();
        let settings = state.settings.lock().await;
        (
            settings.user_agent.clone(),
            settings.sample_clip_duration_secs,
            settings.screenshots_dir.clone(),
            settings.low_space_threshold_gb,
        )
    };
    let custom_dir_is_none = custom_dir.is_none();
    let cache_root = media_cache_root(&app);
    let output_dir = tokio::task::spawn_blocking(move || {
        prepare_manual_capture_dir(&cache_root, custom_dir.as_deref(), low_space_threshold_gb)
    })
    .await
    .map_err(|error| AppError::Other(format!("Failed to prepare sample clip: {}", error)))??;
    register_media_root(&app, &output_dir);

    // Channel indices and names repeat across playlists, so key manual clips
    // by source too; otherwise one window's recapture prunes another's clip.
    let file_name = format!(
        "{}-{}",
        source_key(&source),
        ffmpeg::build_screenshot_file_name(channel_index, &channel_name)
    );
    let target_url = ffmpeg_target_url(&url, stream_url.as_deref());
    let output_dir_str = output_dir.to_string_lossy();
    // Dispatcharr answers 503 for about a second while tearing a channel down
    // after its last client leaves, which is exactly the state right after
    // the in-app player was stopped to free the connection.
    let teardown_retries = if checker::is_dispatcharr_proxy_url(&url) {
        DISPATCHARR_TEARDOWN_RETRIES
    } else {
        0
    };
    let mut attempt = 0;
    let clip = loop {
        let result = ffmpeg::capture_sample_clip(
            &app,
            &target_url,
            Some(&url),
            &output_dir_str,
            &file_name,
            &user_agent,
            duration_secs,
            &CancellationToken::new(),
        )
        .await;
        match result {
            Err(AppError::Other(reason))
                if attempt < teardown_retries
                    && reason.starts_with("server rejected ffmpeg connection") =>
            {
                attempt += 1;
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            }
            result => break result?,
        }
    };

    // A recapture supersedes this channel's earlier manual clips. Only the
    // app's own cache is pruned; a custom folder holds the user's files.
    if custom_dir_is_none {
        let prune_dir = output_dir.clone();
        let prune_stem = file_name.clone();
        let prune_keep = PathBuf::from(&clip.path);
        let _ = tokio::task::spawn_blocking(move || {
            remove_other_channel_clips(&prune_dir, &prune_stem, &prune_keep);
        })
        .await;
    }
    Ok(clip)
}

fn validate_screenshot_payload(
    format: &str,
    data_base64: &str,
) -> Result<(&'static str, Vec<u8>), AppError> {
    let ext = match format.trim().to_ascii_lowercase().as_str() {
        "webp" => "webp",
        "png" => "png",
        _ => {
            return Err(AppError::Other(
                "Unsupported playback screenshot format".to_string(),
            ));
        }
    };

    let max_b64_len = ((MAX_SCREENSHOT_BYTES as usize) / 3 + 2) * 4;
    if data_base64.is_empty() || data_base64.len() > max_b64_len {
        return Err(AppError::Other(
            "Playback screenshot exceeds size limits".to_string(),
        ));
    }

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64)
        .map_err(|error| {
            AppError::Other(format!("Invalid playback screenshot payload: {}", error))
        })?;

    if bytes.is_empty() || bytes.len() as u64 > MAX_SCREENSHOT_BYTES {
        return Err(AppError::Other(
            "Playback screenshot exceeds size limits".to_string(),
        ));
    }

    let valid_magic = match ext {
        "webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "png" => bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n",
        _ => false,
    };
    if !valid_magic {
        return Err(AppError::Other(
            "Playback screenshot payload does not match declared image format".to_string(),
        ));
    }

    Ok((ext, bytes))
}

fn write_playback_screenshot_file(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    // Publish atomically so concurrent captures never expose a partial image
    // or follow a pre-existing destination symlink.
    let temporary = path.with_file_name(format!(
        ".playback-save-{:032x}.tmp",
        rand::random::<u128>()
    ));
    let mut file = std::fs::File::create_new(&temporary)?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = std::fs::remove_file(&temporary);
        return Err(error.into());
    }
    drop(file);
    let result = std::fs::rename(&temporary, path);
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    Ok(result?)
}

fn playback_screenshot_stem(source: &str, url: &str) -> String {
    let mut hash = Sha256::new();
    hash.update((source.len() as u64).to_le_bytes());
    hash.update(source.as_bytes());
    hash.update(url.as_bytes());
    format!(
        "playback-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash.finalize())
    )
}

fn playback_screenshot_destination(dir: &Path, stem: &str, ext: &str, custom: bool) -> PathBuf {
    if custom {
        // User-selected folders retain captures; only the app cache reuses paths.
        let suffix = format!("-{:016x}.{ext}", rand::random::<u64>());
        let mut end = stem.len().min(255 - suffix.len());
        while !stem.is_char_boundary(end) {
            end -= 1;
        }
        dir.join(format!("{}{suffix}", &stem[..end]))
    } else {
        dir.join(format!("{stem}.{ext}"))
    }
}

fn playback_screenshot_name(
    source: &str,
    url: &str,
    index: usize,
    name: &str,
    custom: bool,
) -> String {
    if custom {
        format!(
            "{}-{}",
            source_key(source),
            ffmpeg::build_screenshot_file_name(index, name)
        )
    } else {
        playback_screenshot_stem(source, url)
    }
}

fn publish_playback_screenshot(
    staged: &Path,
    cache_root: &Path,
    custom_dir: Option<&str>,
    low_space_threshold_gb: f64,
    stem: &str,
) -> Result<PathBuf, AppError> {
    let result = (|| {
        let dir = if custom_dir.is_some() {
            prepare_manual_capture_dir(cache_root, custom_dir, low_space_threshold_gb)?
        } else {
            cache_root.join(MANUAL_CAPTURE_DIR)
        };
        let destination = playback_screenshot_destination(
            &dir,
            stem,
            staged
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or("png"),
            custom_dir.is_some(),
        );
        if custom_dir.is_some() {
            // The destination may be on another filesystem. Copy into its own
            // temporary file, then publish with a rename inside that directory.
            write_playback_screenshot_file(&destination, &std::fs::read(staged)?)?;
        } else {
            std::fs::rename(staged, &destination)?;
        }
        Ok(destination)
    })();
    let _ = std::fs::remove_file(staged);
    result
}

/// Save a frame captured from the in-app `<video>` player into the media
/// folder so channels played without a prior scan keep a real thumbnail.
#[tauri::command]
pub async fn save_playback_screenshot(
    app: tauri::AppHandle,
    channel_index: usize,
    channel_name: String,
    channel_url: String,
    source: String,
    format: String,
    data_base64: String,
) -> Result<String, AppError> {
    let (ext, bytes) = validate_screenshot_payload(&format, &data_base64)?;

    let (skip_screenshots, custom_dir, low_space_threshold_gb) = {
        let state = app.state::<Arc<AppState>>();
        let settings = state.settings.lock().await;
        (
            settings.skip_screenshots,
            settings.screenshots_dir.clone(),
            settings.low_space_threshold_gb,
        )
    };
    if skip_screenshots {
        return Err(AppError::Other("Screenshots are disabled".to_string()));
    }

    let cache_root = media_cache_root(&app);
    let stem = playback_screenshot_name(
        &source,
        &channel_url,
        channel_index,
        &channel_name,
        custom_dir.is_some(),
    );
    let (output_dir, saved_path) = tokio::task::spawn_blocking(move || {
        let dir =
            prepare_manual_capture_dir(&cache_root, custom_dir.as_deref(), low_space_threshold_gb)?;
        let path = playback_screenshot_destination(&dir, &stem, ext, custom_dir.is_some());
        write_playback_screenshot_file(&path, &bytes)?;
        Ok::<(PathBuf, PathBuf), AppError>((dir, path))
    })
    .await
    .map_err(|error| AppError::Other(format!("Failed to save playback screenshot: {}", error)))??;

    register_media_root(&app, &output_dir);
    let saved_path = saved_path.to_string_lossy().into_owned();
    (&app as &dyn Host).emit("playback-screenshot://saved", &saved_path);
    Ok(saved_path)
}

/// With no reservation change, cancel only this window's capture.
#[tauri::command]
pub async fn cancel_playback_screenshot(window: tauri::Window, blocked: Option<bool>) {
    let state = window.state::<Arc<AppState>>();
    match blocked {
        Some(false) => state.release_playback_capture_block(window.label()),
        _ => {
            state
                .interrupt_playback_capture(window.label(), blocked == Some(true))
                .await
        }
    }
}

/// None means a foreground operation or another window interrupted the capture.
/// Other failures are terminal for this play and can be retried on a later play.
#[tauri::command]
pub async fn capture_playback_screenshot(
    app: tauri::AppHandle,
    window: tauri::Window,
    channel_index: usize,
    channel_name: String,
    url: String,
    stream_url: Option<String>,
    source: String,
) -> Result<Option<String>, AppError> {
    ensure_capture_url(&url)?;
    let stream_url = stream_url.filter(|value| ensure_capture_url(value).is_ok());

    let state = app.state::<Arc<AppState>>();
    let Some(capture) = state.try_playback_capture(window.label()).await else {
        return Ok(None);
    };
    let cancel = &capture.cancel;
    let cache_root = media_cache_root(&app);
    let setup = async {
        let (skip_screenshots, user_agent, screenshot_format, custom_dir, low_space_threshold_gb) = {
            let settings = state.settings.lock().await;
            (
                settings.skip_screenshots,
                settings.user_agent.clone(),
                settings.screenshot_format,
                settings.screenshots_dir.clone(),
                settings.low_space_threshold_gb,
            )
        };
        if skip_screenshots {
            return Err(AppError::State("Screenshots are disabled".to_string()));
        }
        let (ffmpeg_available, _) = ffmpeg::check_availability(&app).await;
        if !ffmpeg_available {
            return Err(AppError::FfmpegNotAvailable);
        }
        let staging_root = cache_root.clone();
        let custom_output = custom_dir.is_some();
        // FFmpeg and its validation/cleanup touch only the app cache. Slow
        // custom folders are accessed after the provider reservation is freed.
        let staging_dir = tokio::task::spawn_blocking(move || {
            if custom_output {
                // This is temporary staging, not the media destination whose
                // free-space policy is checked when the frame is published.
                let dir = staging_root.join(MANUAL_CAPTURE_DIR);
                std::fs::create_dir_all(&dir)?;
                Ok(dir)
            } else {
                prepare_manual_capture_dir(&staging_root, None, low_space_threshold_gb)
            }
        })
        .await
        .map_err(|error| {
            AppError::Other(format!("Failed to prepare playback screenshot: {}", error))
        })??;
        Ok::<_, AppError>((
            user_agent,
            screenshot_format,
            staging_dir,
            custom_dir,
            low_space_threshold_gb,
        ))
    };
    // Setup has not opened a provider connection. Do not make Play wait for
    // settings, ffmpeg discovery, or filesystem preparation to finish.
    let (user_agent, screenshot_format, staging_dir, custom_dir, low_space_threshold_gb) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(None),
        setup = setup => setup?,
    };

    let file_name = playback_screenshot_name(
        &source,
        &url,
        channel_index,
        &channel_name,
        custom_dir.is_some(),
    );
    let target_url = ffmpeg_target_url(&url, stream_url.as_deref());
    let output_dir_str = staging_dir.to_string_lossy().to_string();

    let result = ffmpeg::capture_playback_screenshot(
        &app,
        &target_url,
        &output_dir_str,
        &file_name,
        &user_agent,
        screenshot_format,
        cancel,
    )
    .await;
    // The process and its upstream are gone. Publishing on a slow custom
    // folder must not delay foreground playback or block an async worker.
    drop(capture);
    match result {
        Ok(saved_path) => {
            let destination = tokio::task::spawn_blocking(move || {
                publish_playback_screenshot(
                    Path::new(&saved_path),
                    &cache_root,
                    custom_dir.as_deref(),
                    low_space_threshold_gb,
                    &file_name,
                )
            })
            .await
            .map_err(|error| {
                AppError::Other(format!("Failed to publish playback screenshot: {error}"))
            })??;
            if let Some(dir) = destination.parent() {
                register_media_root(&app, dir);
            }
            let destination = destination.to_string_lossy().into_owned();
            (&app as &dyn Host).emit("playback-screenshot://saved", &destination);
            Ok(Some(destination))
        }
        Err(AppError::Cancelled) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Short key for a playlist source, used in media file and folder names.
/// FNV-1a rather than `DefaultHasher`, whose output may change between Rust
/// releases and would silently rename existing folders.
pub(crate) fn source_key(source: &str) -> String {
    let hash = source.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    format!("{hash:08x}")
}

/// Delete clips in a scan folder that no result references.
pub(crate) fn sweep_unreferenced_clips(dir: &Path, referenced: &HashSet<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for path in entries.flatten().map(|entry| entry.path()) {
        let is_clip = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| matches!(ext, "mp4" | "ts"));
        if is_clip
            && !referenced.contains(&path)
            && let Err(error) = std::fs::remove_file(&path)
        {
            log::debug!("Failed to remove unreferenced sample clip: {}", error);
        }
    }
}

fn is_clip_file_name(name: &str) -> bool {
    name.ends_with(".mp4") || name.ends_with(".ts")
}

fn clip_file_stem(name: &str) -> Option<&str> {
    name.strip_suffix(".mp4")
        .or_else(|| name.strip_suffix(".ts"))
}

/// Pre-scanned index of existing `.mp4`/`.ts` sample clips in a scan directory,
/// allowing O(1) superseded-clip pruning per channel instead of re-reading the
/// entire directory on every alive channel.
pub struct ScanClipIndex {
    entries: std::sync::Mutex<std::collections::HashMap<String, Vec<PathBuf>>>,
}

impl ScanClipIndex {
    pub fn scan_dir(dir: &Path) -> std::io::Result<Self> {
        let mut by_key = std::collections::HashMap::<String, Vec<PathBuf>>::new();

        for entry_res in std::fs::read_dir(dir)? {
            let entry = entry_res?;
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            let Some(file_stem) = clip_file_stem(name_str) else {
                continue;
            };
            let path = entry.path();
            Self::insert_into(&mut by_key, file_stem, path);
        }

        Ok(Self {
            entries: std::sync::Mutex::new(by_key),
        })
    }

    fn insert_into(
        by_key: &mut std::collections::HashMap<String, Vec<PathBuf>>,
        file_stem: &str,
        path: PathBuf,
    ) {
        by_key
            .entry(file_stem.to_string())
            .or_default()
            .push(path.clone());
        if let Some((prefix, digits)) = file_stem.rsplit_once('-')
            && !digits.is_empty()
            && digits.len() <= 4
            && digits.as_bytes()[0] != b'0'
            && digits.bytes().all(|b| b.is_ascii_digit())
            && digits
                .parse::<usize>()
                .is_ok_and(|n| (2..=9_999).contains(&n))
        {
            by_key.entry(prefix.to_string()).or_default().push(path);
        }
    }

    fn prune_bucket(
        by_key: &mut std::collections::HashMap<String, Vec<PathBuf>>,
        key: &str,
        base: &str,
        keep: &Path,
        to_remove: &mut Vec<PathBuf>,
    ) {
        if let Some(candidates) = by_key.get_mut(key) {
            candidates.retain(|path| {
                let Some(file_stem) = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .and_then(clip_file_stem)
                else {
                    return true;
                };
                if path != keep && ffmpeg::is_output_name_for_base(file_stem, base) {
                    if !to_remove.contains(path) {
                        to_remove.push(path.clone());
                    }
                    false
                } else {
                    true
                }
            });
        }
    }

    /// Prune any earlier clips belonging to `stem` other than `keep`, and
    /// record `keep` in the index. Returns the paths that should be deleted
    /// from disk so callers can unlink them off the lock (e.g. via
    /// `spawn_blocking`).
    pub fn take_superseded_clips(&self, stem: &str, keep: &Path) -> Vec<PathBuf> {
        let base = ffmpeg::output_base(stem);
        let mut to_remove = Vec::new();
        let Ok(mut by_key) = self.entries.lock() else {
            return to_remove;
        };

        Self::prune_bucket(&mut by_key, &base, &base, keep, &mut to_remove);
        // Long bases shortened for `-N` suffixes can also trim newly exposed
        // trailing punctuation, producing a much shorter prefix key. Check all
        // distinct collision prefixes directly in O(1).
        for prefix in ffmpeg::output_collision_prefixes(&base) {
            Self::prune_bucket(&mut by_key, &prefix, &base, keep, &mut to_remove);
        }

        if let Some(keep_stem) = keep
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(clip_file_stem)
        {
            Self::insert_into(&mut by_key, keep_stem, keep.to_path_buf());
        }

        to_remove
    }
}

/// Delete a channel's earlier clips (`stem.{mp4,ts}`, `stem-N.{mp4,ts}`) in
/// `dir`, except `keep`.
pub fn remove_other_channel_clips(dir: &Path, stem: &str, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let base = ffmpeg::output_base(stem);
    let keep_file_name = keep.file_name();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_clip_file_name(name_str) {
            continue;
        }
        if keep_file_name == Some(file_name.as_os_str()) {
            let path = entry.path();
            if path == keep {
                continue;
            }
        }
        let Some(file_stem) = clip_file_stem(name_str) else {
            continue;
        };
        if ffmpeg::is_output_name_for_base(file_stem, &base) {
            let path = entry.path();
            if path != keep
                && let Err(error) = std::fs::remove_file(&path)
            {
                log::debug!("Failed to remove superseded sample clip: {}", error);
            }
        }
    }
}

async fn validated_media_path(
    host: &dyn Host,
    path: &str,
    kinds: &[ArtifactKind],
) -> Result<(PathBuf, ArtifactKind), AppError> {
    let allowed_roots = allowed_artifact_roots(host).await;
    validate_artifact_path(Path::new(path.trim()), &allowed_roots, kinds)
}

/// Open a saved sample clip in the configured external player (or the
/// system default application).
#[tauri::command]
pub async fn open_media_artifact(app: tauri::AppHandle, path: String) -> Result<(), AppError> {
    let (path, _) = validated_media_path(&app, &path, &[ArtifactKind::SampleClip]).await?;
    open_local_media(&app, &path).await
}

/// Reveal a saved screenshot or sample clip in the system file manager.
#[tauri::command]
pub async fn reveal_media_artifact(app: tauri::AppHandle, path: String) -> Result<(), AppError> {
    let (path, _) = validated_media_path(
        &app,
        &path,
        &[ArtifactKind::Screenshot, ArtifactKind::SampleClip],
    )
    .await?;
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|error| AppError::Other(format!("Failed to reveal media file: {}", error)))
}

/// Mint a localhost URL that streams a saved sample clip, with byte ranges,
/// for an inline `<video>`. Native HTTP playback works in every webview,
/// unlike media served from a custom URI scheme.
#[tauri::command]
pub async fn get_sample_clip_preview_url(
    app: tauri::AppHandle,
    path: String,
) -> Result<String, AppError> {
    let (path, _) = validated_media_path(&app, &path, &[ArtifactKind::SampleClip]).await?;
    let port = stream_proxy::ensure_streaming_proxy_port(&app).await;
    if port == 0 {
        return Err(AppError::Other("Preview server is unavailable".to_string()));
    }
    Ok(format!(
        "http://127.0.0.1:{port}{PREVIEW_ROUTE_PREFIX}{}/{}",
        *PREVIEW_TOKEN,
        stream_proxy::encode_proxy_url(&path.to_string_lossy())
    ))
}

#[derive(Debug, PartialEq, Eq)]
struct PreviewRequest<'a> {
    head_only: bool,
    encoded_path: &'a str,
    range: Option<&'a str>,
}

/// Parse a request head for the preview route. `None` when the path is not
/// a preview path; `Some(Err(()))` when it is one but the token or method is
/// not accepted.
fn parse_preview_request<'a>(
    request: &'a str,
    token: &str,
) -> Option<Result<PreviewRequest<'a>, ()>> {
    let mut lines = request.lines();
    let mut request_line = lines.next()?.split_whitespace();
    let method = request_line.next()?;
    let rest = request_line.next()?.strip_prefix(PREVIEW_ROUTE_PREFIX)?;
    let Some((request_token, encoded_path)) = rest.split_once('/') else {
        return Some(Err(()));
    };
    if request_token != token || !matches!(method, "GET" | "HEAD") {
        return Some(Err(()));
    }
    let range = lines.take_while(|line| !line.is_empty()).find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("range")
            .then(|| value.trim())
    });
    Some(Ok(PreviewRequest {
        head_only: method == "HEAD",
        encoded_path,
        range,
    }))
}

/// Byte span to serve for an optional `Range` header: `Some(None)` means the
/// whole file, `None` means the range is unsatisfiable.
fn artifact_byte_span(range: Option<&str>, total_len: u64) -> Option<Option<(u64, u64)>> {
    match range {
        None => Some(None),
        Some(range) => parse_byte_range(range, total_len).map(Some),
    }
}

async fn write_status(socket: &mut tokio::net::TcpStream, status: &str) {
    use tokio::io::AsyncWriteExt;

    let response = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let _ = socket.write_all(response.as_bytes()).await;
}

async fn stream_file_span(
    socket: &mut tokio::net::TcpStream,
    path: &Path,
    head: String,
    span: (u64, u64),
    head_only: bool,
) -> std::io::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

    socket.write_all(head.as_bytes()).await?;
    if head_only {
        return Ok(());
    }
    let (start, end) = span;
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    tokio::io::copy(&mut file.take(end - start + 1), socket).await?;
    Ok(())
}

/// Serve a preview request on the localhost streaming proxy. Returns `false`
/// when the request is not for the preview route, leaving it to the proxy.
pub async fn try_serve_preview_request(
    host: &dyn Host,
    request: &str,
    socket: &mut tokio::net::TcpStream,
) -> bool {
    let request = match parse_preview_request(request, &PREVIEW_TOKEN) {
        None => return false,
        Some(Err(())) => {
            log::warn!("[StreamProxy] Rejected media preview request with a bad token");
            write_status(socket, "403 Forbidden").await;
            return true;
        }
        Some(Ok(request)) => request,
    };
    let Some(path) = stream_proxy::decode_proxy_url(request.encoded_path) else {
        write_status(socket, "400 Bad Request").await;
        return true;
    };
    let path = match validated_media_path(host, &path, &[ArtifactKind::SampleClip]).await {
        Ok((path, _)) => path,
        Err(error) => {
            log::warn!("Media preview request rejected: {}", error);
            write_status(socket, "403 Forbidden").await;
            return true;
        }
    };
    let Ok(total_len) = tokio::fs::metadata(&path).await.map(|meta| meta.len()) else {
        write_status(socket, "404 Not Found").await;
        return true;
    };
    let Some(span) = artifact_byte_span(request.range, total_len) else {
        use tokio::io::AsyncWriteExt;
        let response = format!(
            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let _ = socket.write_all(response.as_bytes()).await;
        return true;
    };

    let format = match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("ts") => SampleClipFormat::Ts,
        _ => SampleClipFormat::Mp4,
    };
    let (status, content_range, (start, end)) = match span {
        Some((start, end)) => (
            "206 Partial Content",
            format!("Content-Range: bytes {start}-{end}/{total_len}\r\n"),
            (start, end),
        ),
        None => ("200 OK", String::new(), (0, total_len.saturating_sub(1))),
    };
    let content_length = if total_len == 0 { 0 } else { end - start + 1 };
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {content_length}\r\n{content_range}Accept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        format.mime_type()
    );
    let head_only = request.head_only || content_length == 0;
    if let Err(error) = stream_file_span(socket, &path, head, (start, end), head_only).await {
        log::debug!("Media preview response ended early: {}", error);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::{
        PreviewRequest, artifact_byte_span, ensure_capture_url, parse_preview_request,
        playback_screenshot_destination, playback_screenshot_name, playback_screenshot_stem,
        prepare_manual_capture_dir, publish_playback_screenshot, remove_other_channel_clips,
        source_key, validate_screenshot_payload, write_playback_screenshot_file,
    };

    #[test]
    fn capture_url_must_be_a_network_stream() {
        assert!(ensure_capture_url("https://example.com/live/1.m3u8").is_ok());
        assert!(ensure_capture_url("rtmp://example.com/live/1").is_ok());
        assert!(ensure_capture_url("rtsps://example.com/live/1").is_ok());
        assert!(ensure_capture_url("file:///etc/passwd").is_err());
        assert!(ensure_capture_url("concat:/tmp/a.ts|/tmp/b.ts").is_err());
    }

    #[test]
    fn recapture_prunes_only_this_channels_clips() {
        let dir = std::env::temp_dir().join(format!("iptv-manual-prune-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("fixture dir");
        for name in [
            "3-News.ts",
            "3-News-2.mp4",
            "3-News-2.webp",
            "3-News-HD.mp4",
            "30-News.mp4",
            "3-News-3.mp4",
        ] {
            std::fs::write(dir.join(name), b"x").expect("fixture file");
        }

        remove_other_channel_clips(&dir, "3-News", &dir.join("3-News-3.mp4"));

        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .expect("fixture dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert_eq!(
            left,
            [
                "3-News-2.webp",
                "3-News-3.mp4",
                "3-News-HD.mp4",
                "30-News.mp4"
            ]
        );

        // A later recapture takes the freed base name; the gap before the
        // previous suffix must not stop the prune.
        std::fs::write(dir.join("3-News.mp4"), b"x").expect("fixture file");
        remove_other_channel_clips(&dir, "3-News", &dir.join("3-News.mp4"));
        assert!(!dir.join("3-News-3.mp4").exists());
        assert!(dir.join("3-News.mp4").exists());
        std::fs::remove_dir_all(&dir).expect("fixture cleanup");
    }

    #[test]
    fn source_key_is_stable_fnv1a() {
        assert_eq!(source_key(""), "811c9dc5");
        assert_eq!(source_key("a"), "e40c292c");
    }

    #[test]
    fn preview_request_requires_the_session_token() {
        let request = "GET /artifact/secret/L2NsaXAubXA0 HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-99\r\n\r\n";
        assert_eq!(
            parse_preview_request(request, "secret"),
            Some(Ok(PreviewRequest {
                head_only: false,
                encoded_path: "L2NsaXAubXA0",
                range: Some("bytes=0-99"),
            }))
        );
        assert_eq!(parse_preview_request(request, "other"), Some(Err(())));
        assert_eq!(
            parse_preview_request(
                "POST /artifact/secret/L2NsaXAubXA0 HTTP/1.1\r\n\r\n",
                "secret"
            ),
            Some(Err(()))
        );
    }

    #[test]
    fn preview_request_leaves_stream_requests_to_the_proxy() {
        let request = "GET /stream?url=https%3A%2F%2Fexample.com%2Flive.ts HTTP/1.1\r\n\r\n";
        assert_eq!(parse_preview_request(request, "secret"), None);
    }

    #[test]
    fn artifact_span_serves_requested_ranges() {
        assert_eq!(artifact_byte_span(None, 1_000), Some(None));
        assert_eq!(
            artifact_byte_span(Some("bytes=0-"), 1_000),
            Some(Some((0, 999)))
        );
        assert_eq!(
            artifact_byte_span(Some("bytes=100-199"), 1_000),
            Some(Some((100, 199)))
        );
        assert_eq!(artifact_byte_span(Some("bytes=5000-"), 1_000), None);
    }

    #[test]
    fn playback_screenshot_payload_validates_format_and_magic_bytes() {
        use base64::Engine;

        let png = b"\x89PNG\r\n\x1a\npayload";
        let webp = b"RIFF\x00\x00\x00\x00WEBPpayload";
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(png);
        let webp_b64 = base64::engine::general_purpose::STANDARD.encode(webp);

        assert_eq!(
            validate_screenshot_payload("png", &png_b64).expect("valid png"),
            ("png", png.to_vec())
        );
        assert_eq!(
            validate_screenshot_payload("WEBP", &webp_b64).expect("valid webp"),
            ("webp", webp.to_vec())
        );
        // Mismatched magic bytes or unsupported extensions are rejected.
        assert!(validate_screenshot_payload("webp", &png_b64).is_err());
        assert!(validate_screenshot_payload("jpeg", &png_b64).is_err());
        assert!(validate_screenshot_payload("png", "").is_err());
        assert!(validate_screenshot_payload("png", "not-valid-base64!!!").is_err());
    }

    #[test]
    fn repeated_playback_captures_reuse_cache_paths_but_keep_custom_captures() {
        let dir = std::env::temp_dir().join(format!("iptv-playback-{}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let save = |custom: bool, bytes: &[u8]| {
            let stem = playback_screenshot_stem("source", "https://example.com/live.ts");
            let path = playback_screenshot_destination(&dir, &stem, "png", custom);
            write_playback_screenshot_file(&path, bytes).unwrap();
            path
        };
        let first = save(false, b"first");
        let second = save(false, b"second");
        assert_eq!(first, second);
        assert_eq!(std::fs::read(&first).unwrap(), b"second");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let custom_first = save(true, b"custom first");
        let custom_second = save(true, b"custom second");
        assert_ne!(custom_first, custom_second);
        assert_eq!(std::fs::read(custom_first).unwrap(), b"custom first");
        assert_eq!(std::fs::read(custom_second).unwrap(), b"custom second");
        assert_ne!(
            playback_screenshot_stem("source", "https://example.com/live.ts"),
            playback_screenshot_stem("source", "https://example.com/other.ts"),
        );
        assert_ne!(
            playback_screenshot_stem("source", "https://example.com/live.ts"),
            playback_screenshot_stem("other", "https://example.com/live.ts"),
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn playback_write_replaces_symlink_without_writing_its_target() {
        let dir = std::env::temp_dir().join(format!("iptv-link-{}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let link = dir.join("frame.png");
        let target = dir.join("original");
        std::fs::write(&target, b"original").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        write_playback_screenshot_file(&link, b"replacement").unwrap();
        assert!(!link.is_symlink());
        assert_eq!(std::fs::read(link).unwrap(), b"replacement");
        assert_eq!(std::fs::read(target).unwrap(), b"original");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn custom_playback_capture_bounds_complete_utf8_filename() {
        let dir = std::env::temp_dir().join(format!("iptv-unicode-{}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        for title in [
            "界".repeat(60),
            "界".repeat(75),
            "😀".repeat(200),
            "a".repeat(400),
        ] {
            for index in [0, usize::MAX - 1] {
                for ext in ["png", "webp"] {
                    let stem = playback_screenshot_name(
                        "source",
                        "https://example.com/live.ts",
                        index,
                        &title,
                        true,
                    );
                    let path = playback_screenshot_destination(&dir, &stem, ext, true);
                    assert!(path.file_name().unwrap().to_str().unwrap().len() <= 255);
                    assert_ne!(
                        path,
                        playback_screenshot_destination(&dir, &stem, ext, true)
                    );
                    write_playback_screenshot_file(&path, b"image").unwrap();
                    assert_eq!(std::fs::read(path).unwrap(), b"image");
                }
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn playback_publication_cleans_staging_on_success_and_custom_folder_failure() {
        let root = std::env::temp_dir().join(format!("iptv-publish-{}", rand::random::<u64>()));
        let cache = root.join("cache");
        let staging = prepare_manual_capture_dir(&cache, None, 0.0)
            .unwrap()
            .join("staged.png");
        let custom = root.join("custom");
        std::fs::write(&staging, b"captured frame").unwrap();
        let published = publish_playback_screenshot(
            &staging,
            &cache,
            Some(custom.to_str().unwrap()),
            0.0,
            "channel",
        )
        .unwrap();
        assert_eq!(published.parent(), Some(custom.as_path()));
        assert_eq!(std::fs::read(&published).unwrap(), b"captured frame");
        assert!(!staging.exists());
        assert_eq!(std::fs::read_dir(&custom).unwrap().count(), 1);

        // A custom destination can fail independently of capture; its failure
        // must not leave a temporary screenshot behind in the app cache.
        std::fs::write(&staging, b"next frame").unwrap();
        assert!(
            publish_playback_screenshot(
                &staging,
                &cache,
                Some(published.to_str().unwrap()),
                0.0,
                "channel"
            )
            .is_err()
        );
        assert!(!staging.exists());
        assert_eq!(std::fs::read(published).unwrap(), b"captured frame");

        std::fs::write(&staging, b"cached frame").unwrap();
        let published =
            publish_playback_screenshot(&staging, &cache, None, 0.0, "channel").unwrap();
        assert_eq!(std::fs::read(published).unwrap(), b"cached frame");
        assert!(!staging.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_clip_index_prunes_only_superseded_channel_clips_including_long_stems() {
        let dir = std::env::temp_dir().join(format!("iptv-clip-index-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("fixture dir");

        let long_stem = format!("9-{}", "a".repeat(120));
        let long_base = crate::engine::ffmpeg::output_base(&long_stem);
        let long_old = format!("{long_base}.ts");
        let long_keep = format!("{long_base}-2.mp4");

        for name in [
            "3-News.ts",
            "3-News-2.mp4",
            "3-News-2.webp",
            "3-News-HD.mp4",
            "30-News.mp4",
            "3-News-3.mp4",
            long_old.as_str(),
            long_keep.as_str(),
        ] {
            std::fs::write(dir.join(name), b"x").expect("fixture file");
        }

        let index = super::ScanClipIndex::scan_dir(&dir).expect("scan_dir should succeed");

        let mut pruned = index.take_superseded_clips("3-News", &dir.join("3-News-3.mp4"));
        pruned.sort();
        assert_eq!(
            pruned,
            vec![dir.join("3-News-2.mp4"), dir.join("3-News.ts")]
        );
        // Second call with the same keep file should find nothing left to prune.
        assert!(
            index
                .take_superseded_clips("3-News", &dir.join("3-News-3.mp4"))
                .is_empty()
        );

        let pruned_long = index.take_superseded_clips(&long_stem, &dir.join(&long_keep));
        assert_eq!(pruned_long, vec![dir.join(&long_old)]);

        // Truncating a long base for `-2` can expose a run of trailing dots that
        // `trim_windows_unsafe_edges` strips down to a short candidate (< 115 chars).
        let punct_stem = format!("8-abcdefghij{}xy", ".".repeat(106));
        let punct_base = crate::engine::ffmpeg::output_base(&punct_stem);
        let punct_short_collision = "8-abcdefghij-2.ts";
        let punct_keep = format!("{punct_base}.mp4");
        std::fs::write(dir.join(punct_short_collision), b"x").expect("fixture file");
        std::fs::write(dir.join(&punct_keep), b"x").expect("fixture file");
        let punct_index =
            super::ScanClipIndex::scan_dir(&dir).expect("punct scan_dir should succeed");
        let pruned_punct = punct_index.take_superseded_clips(&punct_stem, &dir.join(&punct_keep));
        assert_eq!(pruned_punct, vec![dir.join(punct_short_collision)]);

        let missing = dir.join("does-not-exist");
        assert!(
            super::ScanClipIndex::scan_dir(&missing).is_err(),
            "missing directory must fail so callers fall back to directory pruning"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
