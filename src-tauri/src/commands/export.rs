use crate::engine::parser::find_unquoted_comma;
use crate::error::AppError;
use crate::models::channel::{ChannelResult, ChannelStatus};
use crate::models::scan_log::ScanDebugLog;
use crate::state::AppState;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as FmtWrite;
use std::io::{BufWriter, Write as IoWrite};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const AUDIO_ONLY_EXPORT_TAG: &str = "#EXTVLCOPT:iptv-checker-audio-only=1";
const EXPORT_FORMAT_VERSION: u32 = 1;
const EXPORT_BUF_CAPACITY: usize = 64 * 1024;

fn map_csv_error(error: csv::Error) -> AppError {
    AppError::Other(format!("CSV export failed: {}", error))
}

fn csv_version_marker_row() -> String {
    format!("# IPTVChecker export v{}", EXPORT_FORMAT_VERSION)
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(serde::Serialize)]
struct ScanLogJsonExport<'a> {
    version: u32,
    exported_at_epoch_ms: u64,
    /// Logged channels a scoped export left out. `summary` still covers the
    /// whole latest run.
    #[serde(skip_serializing_if = "Option::is_none")]
    channels_omitted_by_scope: Option<usize>,
    #[serde(flatten)]
    scan_log: &'a ScanDebugLog,
}

fn write_scan_log_json_with_version(
    path: &Path,
    scan_log: &ScanDebugLog,
    channels_omitted_by_scope: Option<usize>,
) -> Result<(), AppError> {
    let payload = ScanLogJsonExport {
        version: EXPORT_FORMAT_VERSION,
        exported_at_epoch_ms: now_epoch_ms(),
        channels_omitted_by_scope,
        scan_log,
    };
    let file = std::fs::File::create(path).map_err(AppError::Io)?;
    let mut writer = BufWriter::with_capacity(EXPORT_BUF_CAPACITY, file);
    serde_json::to_writer_pretty(&mut writer, &payload).map_err(|error| {
        AppError::Parse(format!("Failed to serialize scan log JSON: {}", error))
    })?;
    writer.flush().map_err(AppError::Io)
}

#[cfg(test)]
fn serialize_scan_log_json_with_version(
    scan_log: ScanDebugLog,
    channels_omitted_by_scope: Option<usize>,
) -> Result<Vec<u8>, AppError> {
    let payload = ScanLogJsonExport {
        version: EXPORT_FORMAT_VERSION,
        exported_at_epoch_ms: now_epoch_ms(),
        channels_omitted_by_scope,
        scan_log: &scan_log,
    };
    serde_json::to_vec_pretty(&payload)
        .map_err(|error| AppError::Parse(format!("Failed to serialize scan log JSON: {}", error)))
}

/// Narrows the log to the given channels. A scope no scan has covered is an
/// error rather than an export with no channels in it.
fn scope_scan_log(
    mut scan_log: ScanDebugLog,
    channel_indices: &[usize],
) -> Result<ScanDebugLog, AppError> {
    let wanted: HashSet<usize> = channel_indices.iter().copied().collect();
    scan_log
        .channels
        .retain(|channel| wanted.contains(&channel.channel_index));
    if scan_log.channels.is_empty() {
        return Err(AppError::Other(
            "None of those channels have been scanned yet.".to_string(),
        ));
    }
    Ok(scan_log)
}

async fn run_blocking_export<T: Send + 'static>(
    task_name: &'static str,
    work: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| AppError::Other(format!("{} task failed: {}", task_name, error)))?
}

#[tauri::command]
pub async fn export_app_log(window: tauri::WebviewWindow, text: String) -> Result<(), AppError> {
    run_blocking_export("Log export", move || {
        let Some(path) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(crate::i18n::text("export_log.title"))
            .set_file_name("iptv-checker.log")
            .add_filter(crate::i18n::text("export_log.filter"), &["log", "txt"])
            .blocking_save_file()
        else {
            return Ok(());
        };
        let path = path
            .into_path()
            .map_err(|error| AppError::Other(error.to_string()))?;
        std::fs::write(path, text).map_err(AppError::Io)
    })
    .await
}

#[inline]
fn format_u64_stack(mut value: u64, buf: &mut [u8; 20]) -> &[u8] {
    if value == 0 {
        buf[19] = b'0';
        return &buf[19..];
    }
    let mut pos = 20;
    while value > 0 {
        pos -= 1;
        buf[pos] = b'0' + (value % 10) as u8;
        value /= 10;
    }
    &buf[pos..]
}

fn sanitize_csv_cell(value: &str) -> Cow<'_, str> {
    let bytes = value.as_bytes();
    let has_nul = bytes.contains(&0);
    let starts_with_formula = match bytes.first() {
        Some(&first) if first > b' ' && first < 0x7F => {
            matches!(first, b'=' | b'+' | b'-' | b'@')
        }
        None => false,
        Some(_) => matches!(
            value
                .chars()
                .find(|&c| c != '\u{0000}' && !c.is_whitespace()),
            Some('=' | '+' | '-' | '@')
        ),
    };

    if !has_nul && !starts_with_formula {
        return Cow::Borrowed(value);
    }

    let mut out = String::with_capacity(value.len() + usize::from(starts_with_formula));
    if starts_with_formula {
        out.push('\'');
    }
    if has_nul {
        for segment in value.split('\u{0000}') {
            out.push_str(segment);
        }
    } else {
        out.push_str(value);
    }
    Cow::Owned(out)
}

fn format_latency_bytes<'a>(
    latency_ms: Option<u64>,
    stack_buf: &'a mut [u8; 24],
    float_buf: &'a mut String,
) -> &'a [u8] {
    match latency_ms {
        Some(ms) if ms < 1000 => {
            let mut num = [0u8; 20];
            let digits = format_u64_stack(ms, &mut num);
            let len = digits.len();
            stack_buf[..len].copy_from_slice(digits);
            stack_buf[len..len + 3].copy_from_slice(b" ms");
            &stack_buf[..len + 3]
        }
        Some(ms) => {
            float_buf.clear();
            let _ = write!(float_buf, "{:.1} s", ms as f64 / 1000.0);
            float_buf.as_bytes()
        }
        None => b"Unknown",
    }
}

#[tauri::command]
pub async fn export_csv(
    results: Vec<ChannelResult>,
    path: String,
    playlist_name: String,
    include_latency: bool,
) -> Result<(), AppError> {
    run_blocking_export("export_csv", move || {
        let mut file = std::fs::File::create(&path).map_err(AppError::Io)?;
        writeln!(file, "{}", csv_version_marker_row()).map_err(AppError::Io)?;
        let mut writer = csv::WriterBuilder::new()
            .buffer_capacity(EXPORT_BUF_CAPACITY)
            .has_headers(false)
            .from_writer(file);

        // Header matching Python CLI format
        const BASE_HEADERS: &[&str] = &[
            "Playlist",
            "Channel Number",
            "Total Channels in Playlist",
            "Channel Status",
            "Group Name",
            "Channel Name",
            "Channel ID",
            "Codec",
            "Bit Rate (kbps)",
            "Resolution",
            "Frame Rate",
            "Audio Only",
            "Audio",
            "Error Reason",
        ];
        const LATENCY_HEADERS: &[&str] = &[
            "Playlist",
            "Channel Number",
            "Total Channels in Playlist",
            "Channel Status",
            "Group Name",
            "Channel Name",
            "Channel ID",
            "Codec",
            "Bit Rate (kbps)",
            "Resolution",
            "Frame Rate",
            "Audio Only",
            "Audio",
            "Error Reason",
            "Latency",
        ];
        let headers = if include_latency {
            LATENCY_HEADERS
        } else {
            BASE_HEADERS
        };
        writer.write_record(headers).map_err(map_csv_error)?;

        let total_str = results.len().to_string();
        let total_bytes = total_str.as_bytes();
        let mut num_buf = [0u8; 20];
        let mut fps_buf = [0u8; 20];
        let mut latency_stack = [0u8; 24];
        let mut codec_buf = String::with_capacity(32);
        let mut bitrate_buf = String::with_capacity(32);
        let mut audio_buf = String::with_capacity(48);
        let mut latency_float_buf = String::with_capacity(16);
        let mut record = csv::ByteRecord::with_capacity(256, headers.len());

        for (i, r) in results.iter().enumerate() {
            record.clear();

            let playlist_cell = if r.playlist.trim().is_empty() {
                playlist_name.as_str()
            } else {
                r.playlist.as_str()
            };
            record.push_field(sanitize_csv_cell(playlist_cell).as_bytes());
            record.push_field(format_u64_stack((i + 1) as u64, &mut num_buf));
            record.push_field(total_bytes);
            record.push_field(r.status.as_display_str().as_bytes());
            record.push_field(sanitize_csv_cell(&r.group).as_bytes());
            record.push_field(sanitize_csv_cell(&r.name).as_bytes());
            record.push_field(sanitize_csv_cell(&r.channel_id).as_bytes());

            let codec_str: &str = match (&r.codec, &r.hdr_format) {
                (Some(codec), Some(hdr)) if codec != "Unknown" => {
                    codec_buf.clear();
                    codec_buf.push_str(codec);
                    codec_buf.push(' ');
                    codec_buf.push_str(hdr);
                    codec_buf.as_str()
                }
                (Some(_), Some(hdr)) | (None, Some(hdr)) => hdr.as_str(),
                (Some(codec), None) if codec != "Unknown" => codec.as_str(),
                _ => "Unknown",
            };
            record.push_field(sanitize_csv_cell(codec_str).as_bytes());

            let bitrate_str: &str = match r.video_bitrate.as_deref() {
                Some(raw) => {
                    let stripped = raw.strip_suffix("kbps").unwrap_or(raw);
                    if !stripped.contains("kbps") {
                        stripped.trim()
                    } else {
                        bitrate_buf.clear();
                        for part in raw.split("kbps") {
                            bitrate_buf.push_str(part);
                        }
                        bitrate_buf.trim()
                    }
                }
                None => "Unknown",
            };
            record.push_field(sanitize_csv_cell(bitrate_str).as_bytes());

            let resolution = r.resolution.as_deref().unwrap_or("Unknown");
            record.push_field(sanitize_csv_cell(resolution).as_bytes());

            if let Some(fps) = r.fps {
                record.push_field(format_u64_stack(u64::from(fps), &mut fps_buf));
            } else {
                record.push_field(b"");
            }

            record.push_field(if r.audio_only { b"Yes" } else { b"No" });

            audio_buf.clear();
            write_audio_info_fmt(&mut audio_buf, r);
            record.push_field(sanitize_csv_cell(&audio_buf).as_bytes());

            let error_reason = r.error_reason.as_deref().unwrap_or_default();
            record.push_field(sanitize_csv_cell(error_reason).as_bytes());

            if include_latency {
                let lat =
                    format_latency_bytes(r.latency_ms, &mut latency_stack, &mut latency_float_buf);
                record.push_field(lat);
            }

            writer.write_byte_record(&record).map_err(map_csv_error)?;
        }

        writer.flush().map_err(AppError::Io)?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn export_split(results: Vec<ChannelResult>, base_path: String) -> Result<(), AppError> {
    run_blocking_export("export_split", move || {
        write_split_playlists(&results, &base_path, false)
    })
    .await
}

/// Write one playlist per status. With `keep_empty`, a status with no
/// channels still gets its (empty) playlist, so a folder that is exported to
/// again and again never keeps one from an earlier run.
pub(crate) fn write_split_playlists(
    results: &[ChannelResult],
    base_path: &str,
    keep_empty: bool,
) -> Result<(), AppError> {
    #[derive(Default)]
    struct SplitBuckets<'a> {
        working: Vec<&'a ChannelResult>,
        low_quality: Vec<&'a ChannelResult>,
        dead: Vec<&'a ChannelResult>,
        geoblocked: Vec<&'a ChannelResult>,
        drm: Vec<&'a ChannelResult>,
    }

    let mut playlists: BTreeMap<String, SplitBuckets<'_>> = BTreeMap::new();
    let mut key_cache: HashMap<&str, String> = HashMap::new();
    let mut last_playlist: Option<(&str, String)> = None;

    for r in results {
        let playlist_key = match &last_playlist {
            Some((prev, key)) if *prev == r.playlist.as_str() => key.as_str(),
            _ => {
                let raw = r.playlist.as_str();
                let key = if let Some(cached) = key_cache.get(raw) {
                    cached.clone()
                } else {
                    let computed = playlist_file_key(raw);
                    key_cache.insert(raw, computed.clone());
                    computed
                };
                last_playlist = Some((raw, key));
                last_playlist
                    .as_ref()
                    .expect("last_playlist just populated")
                    .1
                    .as_str()
            }
        };
        let buckets = if let Some(existing) = playlists.get_mut(playlist_key) {
            existing
        } else {
            playlists.entry(playlist_key.to_string()).or_default()
        };
        match r.status {
            // Same rule as Dispatcharr Fix all's low-quality policy.
            ChannelStatus::Alive if r.low_bitrate || r.frozen_video => buckets.low_quality.push(r),
            ChannelStatus::Alive => buckets.working.push(r),
            ChannelStatus::Dead | ChannelStatus::Placeholder => buckets.dead.push(r),
            ChannelStatus::Drm => buckets.drm.push(r),
            ChannelStatus::Geoblocked
            | ChannelStatus::GeoblockedConfirmed
            | ChannelStatus::GeoblockedUnconfirmed => buckets.geoblocked.push(r),
            _ => {}
        }
    }

    let split_by_playlist = playlists.len() > 1;

    for (playlist, buckets) in playlists {
        for (bucket, entries) in [
            ("working", buckets.working),
            ("low_quality", buckets.low_quality),
            ("dead", buckets.dead),
            ("geoblocked", buckets.geoblocked),
            ("drm", buckets.drm),
        ] {
            if entries.is_empty() && !keep_empty {
                continue;
            }
            let suffix = if split_by_playlist {
                format!("{playlist}_{bucket}")
            } else {
                bucket.to_string()
            };
            write_m3u_results(&export_target_path(base_path, &suffix), entries)?;
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn export_renamed(
    results: Vec<ChannelResult>,
    base_path: String,
) -> Result<(), AppError> {
    run_blocking_export("export_renamed", move || {
        let path = export_target_path(&base_path, "renamed");
        let file = std::fs::File::create(&path).map_err(AppError::Io)?;
        let mut writer = BufWriter::with_capacity(EXPORT_BUF_CAPACITY, file);
        writer.write_all(b"#EXTM3U\n").map_err(AppError::Io)?;

        for r in &results {
            if r.status == ChannelStatus::Alive {
                if let Some(pos) = find_unquoted_comma(&r.extinf_line) {
                    writer
                        .write_all(&r.extinf_line.as_bytes()[..pos])
                        .map_err(AppError::Io)?;
                    writer.write_all(b",").map_err(AppError::Io)?;
                    writer.write_all(r.name.as_bytes()).map_err(AppError::Io)?;
                    writer.write_all(b" (").map_err(AppError::Io)?;
                    write_video_info_io(&mut writer, r).map_err(AppError::Io)?;
                    writer.write_all(b" | Audio: ").map_err(AppError::Io)?;
                    write_audio_info_io(&mut writer, r).map_err(AppError::Io)?;
                    writer.write_all(b")\n").map_err(AppError::Io)?;
                } else {
                    writer
                        .write_all(r.extinf_line.as_bytes())
                        .map_err(AppError::Io)?;
                    writer.write_all(b"\n").map_err(AppError::Io)?;
                }
                write_m3u_entry_tail(&mut writer, r).map_err(AppError::Io)?;
            } else {
                write_m3u_entry_to(&mut writer, r).map_err(AppError::Io)?;
            }
        }

        writer.flush().map_err(AppError::Io)?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn export_m3u(results: Vec<ChannelResult>, path: String) -> Result<(), AppError> {
    run_blocking_export("export_m3u", move || {
        write_m3u_results(Path::new(&path), &results)
    })
    .await
}

#[tauri::command]
pub async fn export_scan_log_json(
    app: tauri::AppHandle,
    window: tauri::Window,
    path: String,
    channel_indices: Option<Vec<usize>>,
) -> Result<(), AppError> {
    let state = app.state::<Arc<AppState>>();
    let scan_log = state
        .with_window_scan_state(window.label(), |scan_state| scan_state.scan_log.clone())
        .await
        .ok_or_else(|| {
            AppError::Other("No completed scan log is available yet. Run a scan first.".to_string())
        })?;

    run_blocking_export("export_scan_log_json", move || {
        let logged = scan_log.channels.len();
        let (scan_log, omitted) = match channel_indices {
            Some(indices) => {
                let scoped = scope_scan_log(scan_log, &indices)?;
                let omitted = logged - scoped.channels.len();
                (scoped, Some(omitted))
            }
            None => (scan_log, None),
        };
        write_scan_log_json_with_version(Path::new(&path), &scan_log, omitted)
    })
    .await
}

fn write_m3u_entry_tail<W: IoWrite>(writer: &mut W, r: &ChannelResult) -> std::io::Result<()> {
    for meta in &r.metadata_lines {
        writer.write_all(meta.as_bytes())?;
        writer.write_all(b"\n")?;
    }
    if let Some(audio_only_metadata) = audio_only_export_metadata(r) {
        writer.write_all(audio_only_metadata.as_bytes())?;
        writer.write_all(b"\n")?;
    }
    writer.write_all(r.url.as_bytes())?;
    writer.write_all(b"\n")
}

fn write_m3u_entry_to<W: IoWrite>(writer: &mut W, r: &ChannelResult) -> std::io::Result<()> {
    writer.write_all(r.extinf_line.as_bytes())?;
    writer.write_all(b"\n")?;
    write_m3u_entry_tail(writer, r)
}

fn write_m3u_results<'a>(
    path: &Path,
    results: impl IntoIterator<Item = &'a ChannelResult>,
) -> Result<(), AppError> {
    let file = std::fs::File::create(path).map_err(AppError::Io)?;
    let mut writer = BufWriter::with_capacity(EXPORT_BUF_CAPACITY, file);
    writer.write_all(b"#EXTM3U\n").map_err(AppError::Io)?;
    for r in results {
        write_m3u_entry_to(&mut writer, r).map_err(AppError::Io)?;
    }
    writer.flush().map_err(AppError::Io)
}

fn audio_only_export_metadata(result: &ChannelResult) -> Option<&'static str> {
    result.audio_only.then_some(AUDIO_ONLY_EXPORT_TAG)
}

fn export_target_path(base_path: &str, suffix: &str) -> PathBuf {
    let base = Path::new(base_path);
    let stem = base
        .file_stem()
        .and_then(|s| {
            if s.is_empty() {
                None
            } else {
                Some(s.to_string_lossy().to_string())
            }
        })
        .unwrap_or_else(|| "playlist".to_string());
    let parent = base
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    parent.join(format!("{}_{}.m3u8", stem, suffix))
}

fn playlist_file_key(playlist: &str) -> String {
    let trimmed = playlist.trim();
    let raw = if trimmed.is_empty() {
        "playlist"
    } else {
        trimmed
    };
    let stem = Path::new(raw)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(raw);
    let sanitized = stem
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() {
                ch.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect::<String>();
    let compact = sanitized.trim_matches('_').to_string();
    if compact.is_empty() {
        "playlist".to_string()
    } else {
        compact
    }
}

fn write_video_info_io<W: IoWrite>(writer: &mut W, r: &ChannelResult) -> std::io::Result<()> {
    let mut wrote_any = false;
    if let Some(ref res) = r.resolution
        && res != "Unknown"
    {
        writer.write_all(res.as_bytes())?;
        if let Some(fps) = r.fps {
            write!(writer, "{fps}")?;
        }
        wrote_any = true;
    }
    if let Some(ref codec) = r.codec
        && codec != "Unknown"
    {
        if wrote_any {
            writer.write_all(b" ")?;
        }
        writer.write_all(codec.as_bytes())?;
        wrote_any = true;
    }
    if let Some(ref hdr_format) = r.hdr_format {
        if wrote_any {
            writer.write_all(b" ")?;
        }
        writer.write_all(hdr_format.as_bytes())?;
        wrote_any = true;
    }
    if !wrote_any {
        writer.write_all(b"Unknown")?;
    }
    if let Some(ref bitrate) = r.video_bitrate
        && bitrate != "Unknown"
        && bitrate != "N/A"
    {
        writer.write_all(b" (")?;
        writer.write_all(bitrate.as_bytes())?;
        writer.write_all(b")")?;
    }
    Ok(())
}

fn write_audio_info_io<W: IoWrite>(writer: &mut W, r: &ChannelResult) -> std::io::Result<()> {
    let mut wrote_any = false;
    if let Some(ref bitrate) = r.audio_bitrate {
        writer.write_all(bitrate.as_bytes())?;
        writer.write_all(b" kbps")?;
        wrote_any = true;
    }
    if let Some(ref codec) = r.audio_codec
        && codec != "Unknown"
    {
        if wrote_any {
            writer.write_all(b" ")?;
        }
        writer.write_all(codec.as_bytes())?;
        wrote_any = true;
    }
    if let Some(ref layout) = r.audio_channel_layout {
        if wrote_any {
            writer.write_all(b" ")?;
        }
        writer.write_all(layout.as_bytes())?;
        wrote_any = true;
    }
    if !wrote_any {
        writer.write_all(b"Unknown")?;
    }
    Ok(())
}

fn write_audio_info_fmt(out: &mut String, r: &ChannelResult) {
    let mut wrote_any = false;
    if let Some(ref bitrate) = r.audio_bitrate {
        out.push_str(bitrate);
        out.push_str(" kbps");
        wrote_any = true;
    }
    if let Some(ref codec) = r.audio_codec
        && codec != "Unknown"
    {
        if wrote_any {
            out.push(' ');
        }
        out.push_str(codec);
        wrote_any = true;
    }
    if let Some(ref layout) = r.audio_channel_layout {
        if wrote_any {
            out.push(' ');
        }
        out.push_str(layout);
        wrote_any = true;
    }
    if !wrote_any {
        out.push_str("Unknown");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::scan::ScanSummary;
    use crate::models::scan_log::ChannelDebugLog;
    use std::path::Path;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn sample_result(name: &str, group: &str, channel_id: &str) -> ChannelResult {
        ChannelResult {
            index: 0,
            playlist: String::new(),
            name: name.to_string(),
            group: group.to_string(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: "http://example.com/live.m3u8".to_string(),
            content_type: crate::models::channel::ContentType::Live,
            status: ChannelStatus::Alive,
            codec: Some("H264".to_string()),
            resolution: Some("1080p".to_string()),
            width: Some(1920),
            height: Some(1080),
            fps: Some(30),
            latency_ms: Some(230),
            hdr_format: None,
            video_bitrate: Some("5000 kbps".to_string()),
            audio_bitrate: Some("192".to_string()),
            audio_codec: Some("AAC".to_string()),
            audio_channel_layout: None,
            audio_only: false,
            screenshot_path: None,
            screenshot_error_reason: None,
            probe_error_reason: None,
            sample_clip_path: None,
            sample_clip_format: None,
            label_mismatches: Vec::new(),
            low_framerate: false,
            frozen_video: false,
            low_bitrate: false,
            error_message: None,
            channel_id: channel_id.to_string(),
            extinf_line: "#EXTINF:-1,Sample".to_string(),
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: None,
            error_reason: None,
            drm_system: None,
        }
    }

    fn read_exported_csv(path: &Path) -> (String, csv::StringRecord, Vec<csv::StringRecord>) {
        let content = std::fs::read(path).expect("csv file should be readable");
        let marker_end = content
            .iter()
            .position(|byte| *byte == b'\n')
            .unwrap_or(content.len());
        let marker = String::from_utf8_lossy(&content[..marker_end])
            .trim_end_matches('\r')
            .to_string();
        let csv_body = if marker_end < content.len() {
            &content[marker_end + 1..]
        } else {
            &content[..0]
        };

        let mut reader = csv::ReaderBuilder::new()
            .has_headers(true)
            .from_reader(csv_body);
        let headers = reader.headers().expect("headers should parse").clone();
        let rows: Vec<csv::StringRecord> = reader
            .records()
            .collect::<Result<Vec<_>, _>>()
            .expect("csv rows should parse");

        (marker, headers, rows)
    }

    #[test]
    fn export_target_path_uses_parent_directory_join() {
        let path = export_target_path("/tmp/iptv/source.m3u8", "working");
        assert_eq!(path, Path::new("/tmp/iptv").join("source_working.m3u8"));
    }

    #[test]
    fn export_target_path_handles_relative_paths() {
        let path = export_target_path("source.m3u8", "dead");
        assert_eq!(path, Path::new(".").join("source_dead.m3u8"));
    }

    #[test]
    fn export_target_path_handles_missing_extension() {
        let path = export_target_path("/tmp/iptv/source", "renamed");
        assert_eq!(path, Path::new("/tmp/iptv").join("source_renamed.m3u8"));
    }

    #[test]
    fn sanitize_csv_cell_blocks_formula_prefixes() {
        assert_eq!(sanitize_csv_cell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
        assert_eq!(sanitize_csv_cell("+cmd"), "'+cmd");
        assert_eq!(sanitize_csv_cell("-1"), "'-1");
        assert_eq!(sanitize_csv_cell("@x"), "'@x");
        assert_eq!(sanitize_csv_cell("safe value"), "safe value");
    }

    #[tokio::test]
    async fn export_csv_round_trips_and_mitigates_formulas() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-export-csv-{unique}.csv"));
        let path_string = path.to_string_lossy().to_string();

        let results = vec![sample_result(
            "=2+2,\"quoted\"\nline",
            "Sports,Live",
            "+channel-id",
        )];

        export_csv(results, path_string, "Playlist".to_string(), false)
            .await
            .expect("csv export should succeed");

        let (marker, headers, rows) = read_exported_csv(&path);

        assert_eq!(marker, csv_version_marker_row());
        assert_eq!(headers.get(0), Some("Playlist"));
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.get(0), Some("Playlist"));
        assert_eq!(row.get(4), Some("Sports,Live"));
        assert_eq!(row.get(6), Some("'+channel-id"));
        assert!(row.get(5).expect("name should exist").starts_with("'=2+2"));
        assert_eq!(row.get(11), Some("No"));

        std::fs::remove_file(path).expect("temporary csv should be removable");
    }

    #[tokio::test]
    async fn export_csv_includes_latency_column_when_enabled() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-export-csv-latency-{unique}.csv"));
        let path_string = path.to_string_lossy().to_string();

        let mut result = sample_result("Channel 1", "Sports", "channel-id");
        result.latency_ms = Some(1200);

        export_csv(vec![result], path_string, "Playlist".to_string(), true)
            .await
            .expect("csv export should succeed");

        let (marker, headers, rows) = read_exported_csv(&path);

        assert_eq!(marker, csv_version_marker_row());
        assert_eq!(headers.get(14), Some("Latency"));

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get(14), Some("1.2 s"));

        std::fs::remove_file(path).expect("temporary csv should be removable");
    }

    #[tokio::test]
    async fn export_csv_includes_error_reason_column_value() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-export-csv-error-{unique}.csv"));
        let path_string = path.to_string_lossy().to_string();

        let mut result = sample_result("Channel 1", "Sports", "id-1");
        result.status = ChannelStatus::Dead;
        result.error_reason = Some("Timeout".to_string());

        export_csv(vec![result], path_string, "Playlist".to_string(), false)
            .await
            .expect("csv export should succeed");

        let (marker, headers, rows) = read_exported_csv(&path);

        assert_eq!(marker, csv_version_marker_row());
        assert_eq!(headers.get(13), Some("Error Reason"));

        assert_eq!(rows[0].get(13), Some("Timeout"));

        std::fs::remove_file(path).expect("temporary csv should be removable");
    }

    #[tokio::test]
    async fn export_csv_includes_audio_only_flag() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-export-csv-audio-only-{unique}.csv"));
        let path_string = path.to_string_lossy().to_string();

        let mut result = sample_result("Radio 1", "Radio", "radio-1");
        result.audio_only = true;

        export_csv(vec![result], path_string, "Playlist".to_string(), false)
            .await
            .expect("csv export should succeed");

        let (marker, headers, rows) = read_exported_csv(&path);

        assert_eq!(marker, csv_version_marker_row());
        assert_eq!(headers.get(11), Some("Audio Only"));

        assert_eq!(rows[0].get(11), Some("Yes"));

        std::fs::remove_file(path).expect("temporary csv should be removable");
    }

    #[tokio::test]
    async fn export_m3u_writes_header_and_original_extinf_metadata() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-export-m3u-{unique}.m3u8"));
        let path_string = path.to_string_lossy().to_string();

        let mut result = sample_result("Channel 1", "Sports", "id-1");
        result.extinf_line =
            "#EXTINF:-1 tvg-id=\"id-1\" group-title=\"Sports\",Channel 1".to_string();
        result.metadata_lines = vec![
            "#KODIPROP:inputstream.ffmpegdirect.is_realtime_stream=true".to_string(),
            "#EXTVLCOPT:http-user-agent=VLC/3.0.14".to_string(),
        ];
        result.url = "http://example.com/sports/channel1.m3u8".to_string();
        result.audio_only = true;

        export_m3u(vec![result.clone()], path_string)
            .await
            .expect("m3u export should succeed");

        let exported = std::fs::read_to_string(&path).expect("m3u export should be readable");
        let expected = format!(
            "#EXTM3U\n{}\n{}\n{}\n{}\n{}\n",
            result.extinf_line,
            result.metadata_lines[0],
            result.metadata_lines[1],
            AUDIO_ONLY_EXPORT_TAG,
            result.url
        );
        assert_eq!(exported, expected);

        std::fs::remove_file(path).expect("temporary m3u should be removable");
    }

    #[tokio::test]
    async fn export_split_writes_low_quality_streams_to_their_own_file() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("iptv-export-split-{unique}"));
        std::fs::create_dir(&dir).expect("temporary dir should be creatable");
        let base_path = dir.join("source.m3u8").to_string_lossy().to_string();

        let mut good = sample_result("Good", "News", "good");
        good.url = "http://example.com/good.ts".to_string();
        let mut slow = sample_result("Slow", "News", "slow");
        slow.url = "http://example.com/slow.ts".to_string();
        slow.low_bitrate = true;
        let mut still = sample_result("Still", "News", "still");
        still.url = "http://example.com/still.ts".to_string();
        still.frozen_video = true;

        export_split(vec![good, slow, still], base_path)
            .await
            .expect("split export should succeed");

        let working = std::fs::read_to_string(dir.join("source_working.m3u8"))
            .expect("working file should exist");
        let low_quality = std::fs::read_to_string(dir.join("source_low_quality.m3u8"))
            .expect("low_quality file should exist");
        assert!(working.contains("good.ts"));
        assert!(!working.contains("slow.ts") && !working.contains("still.ts"));
        assert!(low_quality.contains("slow.ts") && low_quality.contains("still.ts"));
        assert!(!low_quality.contains("good.ts"));

        std::fs::remove_dir_all(dir).expect("temporary dir should be removable");
    }

    fn sample_scan_log(channel_indices: &[usize]) -> ScanDebugLog {
        ScanDebugLog {
            run_id: "run-1".to_string(),
            playlist_path: "/tmp/sample.m3u8".to_string(),
            source_identity: Some("url:https://example.com/sample.m3u8".to_string()),
            started_at_epoch_ms: 1000,
            finished_at_epoch_ms: 2000,
            summary: ScanSummary {
                total: 1,
                alive: 1,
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
                    ..ChannelDebugLog::default()
                })
                .collect(),
        }
    }

    #[test]
    fn scan_log_scope_keeps_only_the_requested_channels() {
        let scoped = scope_scan_log(sample_scan_log(&[0, 1, 2, 3]), &[3, 1, 9])
            .expect("two of the requested channels were scanned");
        let kept: Vec<usize> = scoped
            .channels
            .iter()
            .map(|channel| channel.channel_index)
            .collect();
        assert_eq!(kept, vec![1, 3]);

        assert!(scope_scan_log(sample_scan_log(&[0, 1]), &[7]).is_err());
    }

    #[test]
    fn scan_log_json_export_includes_version_marker() {
        let bytes = serialize_scan_log_json_with_version(sample_scan_log(&[]), None)
            .expect("scan log export serialization should succeed");
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).expect("scan log export should be valid JSON");

        assert_eq!(
            value.get("version").and_then(|field| field.as_u64()),
            Some(EXPORT_FORMAT_VERSION as u64)
        );
        assert!(
            value
                .get("exported_at_epoch_ms")
                .and_then(|field| field.as_u64())
                .is_some()
        );
        assert_eq!(
            value.get("run_id").and_then(|field| field.as_str()),
            Some("run-1")
        );
        // Only scoped exports carry the marker.
        assert!(value.get("channels_omitted_by_scope").is_none());
    }

    #[tokio::test]
    async fn export_renamed_and_csv_streaming_preserve_exact_formatting() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("iptv-export-roundtrip-{unique}"));
        std::fs::create_dir(&dir).expect("temp dir should be creatable");

        let mut alive = sample_result("News One", "News", "n1");
        alive.extinf_line = "#EXTINF:-1 tvg-id=\"n1\",News One".to_string();
        alive.hdr_format = Some("HDR10".to_string());
        alive.audio_channel_layout = Some("5.1".to_string());
        alive.metadata_lines = vec!["#EXTVLCOPT:http-user-agent=Test".to_string()];

        let mut dead = sample_result("Dead One", "News", "d1");
        dead.status = ChannelStatus::Dead;
        dead.extinf_line = "#EXTINF:-1,Dead One".to_string();
        dead.url = "http://example.com/dead.ts".to_string();

        let base = dir.join("list.m3u8").to_string_lossy().to_string();
        export_renamed(vec![alive.clone(), dead.clone()], base)
            .await
            .expect("renamed export should succeed");

        let renamed =
            std::fs::read_to_string(dir.join("list_renamed.m3u8")).expect("renamed readable");
        let expected = "\
#EXTM3U
#EXTINF:-1 tvg-id=\"n1\",News One (1080p30 H264 HDR10 (5000 kbps) | Audio: 192 kbps AAC 5.1)
#EXTVLCOPT:http-user-agent=Test
http://example.com/live.m3u8
#EXTINF:-1,Dead One
http://example.com/dead.ts
";
        assert_eq!(renamed, expected);

        // NUL before formula prefix still gets escaped cleanly in sanitize_csv_cell.
        assert_eq!(sanitize_csv_cell("\u{0000}=SUM(1)"), "'=SUM(1)");
        assert_eq!(sanitize_csv_cell(" \u{0000} +cmd"), "'  +cmd");
        assert!(matches!(sanitize_csv_cell("clean cell"), Cow::Borrowed(_)));

        let csv_path = dir.join("roundtrip.csv");
        let mut multi_kbps = alive;
        multi_kbps.video_bitrate = Some("5000 kbps kbps".to_string());
        let mut tricky = sample_result(
            "\"Quoted\", Name\nLine2",
            "\u{0000}=Group,\"A\"\r\nB",
            "id\u{0000}1",
        );
        tricky.error_reason = Some("\u{0000}+cmd,\"err\"".to_string());
        tricky.fps = None;
        export_csv(
            vec![multi_kbps, tricky],
            csv_path.to_string_lossy().to_string(),
            "List".to_string(),
            true,
        )
        .await
        .expect("csv export should succeed");
        let (_, _, rows) = read_exported_csv(&csv_path);
        assert_eq!(rows[0].get(7), Some("H264 HDR10"));
        assert_eq!(rows[0].get(8), Some("5000"));
        assert_eq!(rows[0].get(12), Some("192 kbps AAC 5.1"));
        assert_eq!(rows[0].get(14), Some("230 ms"));
        assert_eq!(rows[1].get(4), Some("'=Group,\"A\"\r\nB"));
        assert_eq!(rows[1].get(5), Some("\"Quoted\", Name\nLine2"));
        assert_eq!(rows[1].get(6), Some("id1"));
        assert_eq!(rows[1].get(10), Some(""));
        assert_eq!(rows[1].get(13), Some("'+cmd,\"err\""));

        std::fs::remove_dir_all(dir).expect("temp dir should be removable");
    }
}

/// Diagnostics carry no playable URLs. Sanitize again at the disk boundary,
/// including nested engine messages, independently of frontend sanitization.
fn sanitize_playback_json(value: &mut serde_json::Value) {
    use std::sync::LazyLock;
    static URL: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r#"(?i)https?(?:://|%3a%2f%2f)[^\s<>"']*"#).unwrap());
    static PATH: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)/(?:live|movie|series|timeshift)/[^\s?#]+").unwrap()
    });
    static QUERY: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"([?&][^=\s&]+=)[^\s&#]*").unwrap());
    match value {
        serde_json::Value::String(text) => {
            *text = QUERY
                .replace_all(
                    &PATH.replace_all(&URL.replace_all(text, "[URL redacted]"), "/[path redacted]"),
                    "$1[redacted]",
                )
                .into_owned();
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(sanitize_playback_json),
        serde_json::Value::Object(fields) => fields.values_mut().for_each(sanitize_playback_json),
        _ => {}
    }
}

#[tauri::command]
pub async fn export_playback_diagnostics(
    path: String,
    mut payload: serde_json::Value,
) -> Result<(), AppError> {
    run_blocking_export("Playback diagnostics export", move || {
        if payload.get("version").and_then(|v| v.as_u64()) != Some(1) {
            return Err(AppError::Parse(
                "Unsupported playback diagnostics version".into(),
            ));
        }
        sanitize_playback_json(&mut payload);
        let bytes = serde_json::to_vec_pretty(&payload)
            .map_err(|error| AppError::Parse(error.to_string()))?;
        if bytes.len() > 4 * 1024 * 1024 {
            return Err(AppError::Other(
                "Playback diagnostics exceed the export size limit".into(),
            ));
        }
        std::fs::write(path, bytes).map_err(|error| {
            AppError::Other(format!("Playback diagnostics export failed: {error}"))
        })
    })
    .await
}

#[cfg(test)]
mod playback_export_tests {
    #[test]
    fn nested_diagnostics_strip_userinfo_query_path_and_encoded_proxy_credentials() {
        let mut payload = serde_json::json!({"version": 1, "sessions": [{"detail": "error https://user:secret@host/live/alice/password/1.ts?token=hidden", "events": ["https%3A%2F%2Fhost%2Flive%2Fu%2Fsecret%2F1", "/timeshift/alice/secret/60/start/1.ts", "failed?token=secret&password=secret"]}]});
        super::sanitize_playback_json(&mut payload);
        let output = payload.to_string();
        for secret in ["secret", "alice", "hidden", "user:"] {
            assert!(!output.contains(secret));
        }
        assert_eq!(payload["version"], 1);
    }
}
