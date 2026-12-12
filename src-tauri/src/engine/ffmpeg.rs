use std::path::{Path, PathBuf};
use std::sync::{LazyLock, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::engine::host::Host;
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::engine::stream_proxy::redact_url;
use crate::error::AppError;
use crate::models::channel::SampleClipFormat;
use crate::models::settings::ScreenshotFormat;

const MAX_SCREENSHOT_STEM_LEN: usize = 120;
const FALLBACK_SCREENSHOT_STEM: &str = "channel";
const MAX_STDERR_EXCERPT_CHARS: usize = 600;
const MAX_FFPROBE_OUTPUT_CHARS: usize = 16_000;
const PNG_SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
const FFPROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
const FFMPEG_BITRATE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// Time allowed for ffmpeg to connect and start reading before a sample
/// clip's own duration begins to count against the capture timeout.
pub(crate) const SAMPLE_CLIP_OPEN_GRACE: std::time::Duration = std::time::Duration::from_secs(20);
const SAMPLE_CLIP_REMUX_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// A capture holding only PAT/PMT tables is a few hundred bytes; anything
/// below this carries no meaningful media.
const MIN_SAMPLE_CLIP_BYTES: u64 = 8 * 1024;
const MPEGTS_SYNC_BYTE: u8 = 0x47;
/// Input probe size for clip captures. ffmpeg's 5 MB default can leave HLS
/// variant audio unprobed ("0 channels"), and default stream selection then
/// silently drops it from the clip. Matches the scan's ffprobe snapshot.
const SAMPLE_CLIP_PROBESIZE: &str = "15000000";
pub(crate) const GRACEFUL_KILL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// Cached compiled regexes for parse_ffmpeg_stderr / parse_bytes_read / profile_bitrate.
static VIDEO_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"Stream #\d+:\d+.*?: Video: (\w+)").unwrap());
static RESOLUTION_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(\d{2,5})x(\d{2,5})").unwrap());
static FPS_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(\d+(?:\.\d+)?)\s+fps").unwrap());
static TBR_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(\d+(?:\.\d+)?)\s+tbr").unwrap());
static AUDIO_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"Stream #\d+:\d+.*?: Audio: (\w+)").unwrap());
static AUDIO_LAYOUT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"Audio: .*?,\s*\d+\s*Hz,\s*([^,]+)").unwrap());
static AUDIO_BITRATE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(\d+)\s+kb/s").unwrap());
static FORMAT_BR_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"bitrate:\s*(\d+)\s*kb/s").unwrap());
static BYTES_READ_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(\d+)\s+bytes\s+read").unwrap());
static FFMPEG_URL_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?i)\b(?:https?|rtsps?|rtmps?|rtp|udp|srt)://[^\s'"]+"#).unwrap()
});
static AUDIO_LAYOUT_VALUE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(\d+(?:\.\d+)?)").unwrap());

// Compile-time target triple for resolving sidecar binary paths.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const TARGET_TRIPLE: &str = "aarch64-apple-darwin";
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
const TARGET_TRIPLE: &str = "x86_64-apple-darwin";
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const TARGET_TRIPLE: &str = "x86_64-unknown-linux-gnu";
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const TARGET_TRIPLE: &str = "aarch64-unknown-linux-gnu";
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const TARGET_TRIPLE: &str = "x86_64-pc-windows-msvc";
#[cfg(all(target_os = "windows", target_arch = "aarch64"))]
const TARGET_TRIPLE: &str = "aarch64-pc-windows-msvc";

/// Send SIGTERM (Unix) and wait up to `grace` for the process to exit.
/// Falls back to SIGKILL if the grace period expires or on Windows.
#[cfg_attr(not(unix), allow(unused_variables))]
pub(crate) async fn graceful_kill(child: &mut tokio::process::Child, grace: std::time::Duration) {
    #[cfg(unix)]
    {
        if let Some(pid) = child.id() {
            // SAFETY: pid is valid — the child has not been waited yet.
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGTERM);
            }
            match tokio::time::timeout(grace, child.wait()).await {
                Ok(_) => return,
                Err(_) => {
                    log::debug!(
                        "ffmpeg pid {pid} did not exit within {grace:?} after SIGTERM, sending SIGKILL"
                    );
                }
            }
        }
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}

/// Cached resolved binary paths — resolved once per session.
static FFMPEG_PATH: OnceLock<String> = OnceLock::new();
static FFPROBE_PATH: OnceLock<String> = OnceLock::new();

/// Cached ffmpeg/ffprobe availability — checked once per session.
static FFTOOLS_AVAILABLE: OnceLock<(bool, bool)> = OnceLock::new();

/// Native target-suffixed sidecar filename for the current platform/arch.
pub fn sidecar_binary_name(name: &str) -> String {
    let ext = if cfg!(target_os = "windows") {
        ".exe"
    } else {
        ""
    };
    format!("{name}-{TARGET_TRIPLE}{ext}")
}

fn binary_candidate_names(name: &str, ext: &str) -> [String; 2] {
    [
        format!("{name}-{TARGET_TRIPLE}{ext}"),
        format!("{name}{ext}"),
    ]
}

fn resolve_binary_from_dir(dir: &Path, candidates: &[String]) -> Option<String> {
    for candidate in candidates {
        let path = dir.join(candidate);
        if path.is_file() {
            return Some(path.to_string_lossy().to_string());
        }
    }
    None
}

fn resolve_bundled_binary(host: &dyn Host, candidates: &[String]) -> Option<String> {
    #[cfg(debug_assertions)]
    {
        // In `tauri dev`, prefer the project sidecar inputs directly so debug
        // runs use the same ffmpeg build that production packages bundle.
        let dev_binaries_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
        if let Some(path) = resolve_binary_from_dir(&dev_binaries_dir, candidates) {
            return Some(path);
        }
    }

    // Check the executable's own directory next (macOS bundles externalBin
    // into Contents/MacOS/, alongside the main binary).
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
        && let Some(path) = resolve_binary_from_dir(dir, candidates)
    {
        return Some(path);
    }

    // Also check the host's resource directory.
    if let Some(dir) = host.resource_dir()
        && let Some(path) = resolve_binary_from_dir(&dir, candidates)
    {
        return Some(path);
    }

    None
}

/// Resolve the path to an executable, preferring bundled sidecar binaries over
/// the system PATH so debug and production use the same ffmpeg build. Results
/// are cached per binary name for the session.
pub fn resolve_binary(host: &dyn Host, name: &str) -> String {
    let cache = match name {
        "ffmpeg" => Some(&FFMPEG_PATH),
        "ffprobe" => Some(&FFPROBE_PATH),
        _ => None,
    };
    if let Some(lock) = cache {
        return lock
            .get_or_init(|| resolve_binary_uncached(host, name))
            .clone();
    }
    resolve_binary_uncached(host, name)
}

fn resolve_binary_uncached(host: &dyn Host, name: &str) -> String {
    let ext = if cfg!(target_os = "windows") {
        ".exe"
    } else {
        ""
    };

    let candidates = binary_candidate_names(name, ext);

    if let Some(path) = resolve_bundled_binary(host, &candidates) {
        return path;
    }

    if let Some(path) = resolve_binary_from_path(name, ext) {
        return path;
    }

    name.to_string()
}

fn resolve_binary_from_path(name: &str, ext: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    let candidate_name = format!("{name}{ext}");
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(&candidate_name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

/// System CA bundles, most common first. The static macOS ffmpeg looks for
/// roots under its build machine's OpenSSL path, so every HTTPS input failed
/// certificate verification. The bundle must come from `SSL_CERT_FILE`: HLS
/// opens variant playlists and segments without `-ca_file`.
#[cfg(unix)]
const SYSTEM_CA_BUNDLES: &[&str] = &[
    "/etc/ssl/cert.pem",                  // macOS, Arch, Alpine
    "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu
    "/etc/pki/tls/certs/ca-bundle.crt",   // Fedora, RHEL
    "/etc/ssl/ca-bundle.pem",             // openSUSE
];

#[cfg(unix)]
static RESOLVED_SYSTEM_CA_BUNDLE: OnceLock<Option<&'static str>> = OnceLock::new();

#[cfg(unix)]
fn resolve_system_ca_bundle() -> Option<&'static str> {
    *RESOLVED_SYSTEM_CA_BUNDLE.get_or_init(|| {
        SYSTEM_CA_BUNDLES
            .iter()
            .copied()
            .find(|path| Path::new(path).is_file())
    })
}

/// Prepares an ffmpeg/ffprobe spawn: no console window on Windows, and a
/// system CA bundle on Unix unless the user set `SSL_CERT_FILE` themselves.
pub(crate) fn configure_background_process(_command: &mut tokio::process::Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        _command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    if std::env::var_os("SSL_CERT_FILE").is_none()
        && let Some(bundle) = resolve_system_ca_bundle()
    {
        _command.env("SSL_CERT_FILE", bundle);
    }
}

fn exit_code_label(exit_code: Option<i32>) -> String {
    exit_code
        .map(|code| code.to_string())
        .unwrap_or_else(|| "terminated by signal".to_string())
}

fn strip_ffmpeg_log_prefix(line: &str) -> &str {
    let trimmed = line.trim();
    if trimmed.starts_with('[')
        && let Some(end) = trimmed.find(']')
    {
        let remainder = trimmed[end + 1..].trim_start();
        if !remainder.is_empty() {
            return remainder;
        }
    }
    trimmed
}

fn is_ffmpeg_banner_line(line: &str) -> bool {
    let lower = line.trim().to_ascii_lowercase();
    lower.starts_with("ffmpeg version")
        || lower.starts_with("copyright")
        || lower.starts_with("built with")
        || lower.starts_with("configuration:")
        || lower.starts_with("libav")
}

fn is_actionable_stderr_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    [
        "error",
        "failed",
        "invalid",
        "timed out",
        "refused",
        "denied",
        "forbidden",
        "unauthorized",
        "not found",
        "unreachable",
        "reset by peer",
        "server returned",
        "could not",
        "unable to",
        "missing",
        "conversion failed",
        "exiting with exit code",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn classify_ffmpeg_stderr(lines: &[String]) -> Option<String> {
    let lower = lines.join("\n").to_ascii_lowercase();

    if lower.contains("server returned 5xx") {
        return Some("server rejected ffmpeg connection (HTTP 5XX)".to_string());
    }
    if lower.contains("server returned 403") || lower.contains("403 forbidden") {
        return Some("server rejected ffmpeg connection (HTTP 403 Forbidden)".to_string());
    }
    if lower.contains("server returned 401") || lower.contains("401 unauthorized") {
        return Some("server rejected ffmpeg connection (HTTP 401 Unauthorized)".to_string());
    }
    if lower.contains("server returned 404") || lower.contains("404 not found") {
        return Some("stream not found for ffmpeg (HTTP 404)".to_string());
    }
    if lower.contains("server returned 4") {
        return Some("server rejected ffmpeg connection (HTTP 4XX)".to_string());
    }
    if lower.contains("connection refused") {
        return Some("connection refused while opening stream".to_string());
    }
    if lower.contains("connection reset by peer") {
        return Some("connection reset while reading stream".to_string());
    }
    if lower.contains("operation timed out") || lower.contains("connection timed out") {
        return Some("timed out while opening stream".to_string());
    }
    if lower.contains("invalid data found when processing input") {
        return Some("invalid stream data for ffmpeg".to_string());
    }
    if lower.contains("error opening input files") || lower.contains("error opening input") {
        return Some("ffmpeg could not open the stream".to_string());
    }

    None
}

fn truncate_stderr_summary(summary: &str) -> String {
    let mut excerpt: String = summary.chars().take(MAX_STDERR_EXCERPT_CHARS).collect();
    if summary.chars().count() > MAX_STDERR_EXCERPT_CHARS {
        excerpt.push_str("...");
    }
    excerpt
}

pub(crate) fn stderr_excerpt(stderr: &str) -> String {
    let trimmed = stderr.trim();
    if trimmed.is_empty() {
        return "no stderr output".to_string();
    }

    let lines = trimmed
        .lines()
        .map(sanitize_ffmpeg_stderr_line)
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>();
    if lines.is_empty() {
        return "no stderr output".to_string();
    }

    if let Some(classified) = classify_ffmpeg_stderr(&lines) {
        return classified;
    }

    let actionable = lines
        .iter()
        .filter(|line| !is_ffmpeg_banner_line(line) && is_actionable_stderr_line(line))
        .cloned()
        .collect::<Vec<_>>();
    let relevant = if actionable.is_empty() {
        let non_banner = lines
            .iter()
            .filter(|line| !is_ffmpeg_banner_line(line))
            .cloned()
            .collect::<Vec<_>>();
        if non_banner.is_empty() {
            lines
        } else {
            non_banner
        }
    } else {
        actionable
    };

    let tail = relevant
        .iter()
        .skip(relevant.len().saturating_sub(3))
        .cloned()
        .collect::<Vec<_>>()
        .join(" | ");
    truncate_stderr_summary(&tail)
}

pub(crate) fn sanitize_ffmpeg_stderr_line(line: &str) -> String {
    let trimmed = strip_ffmpeg_log_prefix(line);
    if trimmed.contains("Input #") {
        if let Some((prefix, remainder)) = trimmed.split_once(" from '")
            && let Some((url, suffix)) = remainder.split_once('\'')
        {
            return format!("{prefix} from '{}'{suffix}", redact_url(url));
        }
        return "Input #<REDACTED> from '<REDACTED_URL>'".to_string();
    }
    if !trimmed.contains("://") {
        return trimmed.to_string();
    }
    FFMPEG_URL_RE
        .replace_all(trimmed, |captures: &regex::Captures<'_>| {
            redact_url(&captures[0])
        })
        .into_owned()
}

fn ends_with_ascii_ignore_case(haystack: &str, suffix: &str) -> bool {
    haystack.len() >= suffix.len()
        && haystack.as_bytes()[haystack.len() - suffix.len()..]
            .eq_ignore_ascii_case(suffix.as_bytes())
}

fn should_route_tool_through_stream_proxy(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }

    let path = parsed.path();
    [
        ".ts", ".m2ts", ".mts", ".mp4", ".m4s", ".mov", ".mkv", ".avi", ".mpeg", ".mpg",
    ]
    .iter()
    .any(|suffix| ends_with_ascii_ignore_case(path, suffix))
}

fn resolve_proxy_upstream_source_url<'a>(
    url: &'a str,
    route_hint_url: Option<&'a str>,
) -> Option<&'a str> {
    if should_route_tool_through_stream_proxy(url) {
        return Some(url);
    }
    if let Some(hint) = route_hint_url
        && hint != url
        && should_route_tool_through_stream_proxy(hint)
    {
        return Some(hint);
    }
    None
}

#[cfg(test)]
fn should_route_tool_through_stream_proxy_with_hint(
    url: &str,
    route_hint_url: Option<&str>,
) -> bool {
    resolve_proxy_upstream_source_url(url, route_hint_url).is_some()
}

#[cfg(test)]
fn proxy_upstream_source_url<'a>(url: &'a str, route_hint_url: Option<&'a str>) -> &'a str {
    resolve_proxy_upstream_source_url(url, route_hint_url).unwrap_or(url)
}

async fn prepare_stream_tool_url(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
) -> String {
    let Some(proxy_source_url) = resolve_proxy_upstream_source_url(url, route_hint_url) else {
        return url.to_string();
    };

    let port = crate::engine::stream_proxy::ensure_streaming_proxy_port(host).await;
    if port == 0 {
        if log::log_enabled!(log::Level::Debug) {
            log::debug!(
                "Streaming proxy unavailable for ffmpeg/ffprobe input, using raw URL: {}",
                redact_url(url)
            );
        }
        return url.to_string();
    }

    let proxied = crate::engine::stream_proxy::build_streaming_proxy_url(port, proxy_source_url);
    if log::log_enabled!(log::Level::Debug) {
        let routing_detail = format!(
            "{}{}",
            if proxy_source_url != url {
                format!(" (resolved url: {})", redact_url(url))
            } else {
                String::new()
            },
            route_hint_url
                .filter(|hint| *hint != proxy_source_url && *hint != url)
                .map(|hint| format!(" (hint: {})", redact_url(hint)))
                .unwrap_or_default()
        );
        log::debug!(
            "Routing ffmpeg/ffprobe input via localhost proxy: {}{}",
            redact_url(proxy_source_url),
            routing_detail
        );
    }
    proxied
}

fn format_ffmpeg_exit_reason(exit_code: Option<i32>, stderr: &str) -> String {
    let summary = stderr_excerpt(stderr);
    if summary == "no stderr output" || summary == "output file missing" {
        return format!(
            "ffmpeg exited with {} - {}",
            exit_code_label(exit_code),
            summary
        );
    }

    let lower = summary.to_ascii_lowercase();
    if lower.starts_with("server rejected ffmpeg connection")
        || lower.starts_with("stream not found for ffmpeg")
        || lower.starts_with("connection refused")
        || lower.starts_with("connection reset")
        || lower.starts_with("timed out while opening stream")
        || lower.starts_with("invalid stream data for ffmpeg")
        || lower.starts_with("ffmpeg could not open the stream")
    {
        return summary;
    }

    format!(
        "ffmpeg exited with {} - {}",
        exit_code_label(exit_code),
        summary
    )
}

pub(crate) fn should_retry_screenshot_as_png(reason: Option<&str>) -> bool {
    let Some(reason) = reason else {
        return true;
    };

    let lower = reason.to_ascii_lowercase();
    !(lower.starts_with("server rejected ffmpeg connection")
        || lower.starts_with("stream not found for ffmpeg")
        || lower.starts_with("connection refused")
        || lower.starts_with("connection reset")
        || lower.starts_with("timed out while opening stream")
        || lower.starts_with("invalid stream data for ffmpeg")
        || lower.starts_with("ffmpeg could not open the stream"))
}

fn is_stream_open_failure_reason(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.starts_with("server rejected ffmpeg connection")
        || lower.starts_with("stream not found for ffmpeg")
        || lower.starts_with("connection refused")
        || lower.starts_with("connection reset")
        || lower.starts_with("timed out while opening stream")
        || lower.starts_with("invalid stream data for ffmpeg")
        || lower.starts_with("ffmpeg could not open the stream")
}

struct ToolCommandOutput {
    stdout: String,
    stderr: String,
    resolved_bin: String,
    success: bool,
    exit_code: Option<i32>,
}

impl ToolCommandOutput {
    fn exit_label(&self) -> String {
        exit_code_label(self.exit_code)
    }
}

fn trim_windows_unsafe_edges(value: &str) -> String {
    value
        .trim_matches(|c: char| c == ' ' || c == '.' || c == '-')
        .to_string()
}

fn truncate_stem(value: &str, max_len: usize) -> String {
    if value.chars().count() <= max_len {
        return value.to_string();
    }
    value.chars().take(max_len).collect()
}

fn is_windows_reserved_stem(value: &str) -> bool {
    let upper = value.trim().to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Sanitize a screenshot filename stem to be valid across macOS/Linux/Windows.
pub fn sanitize_screenshot_stem(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_was_dash = false;

    for ch in raw.chars() {
        let normalized = if ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            '-'
        } else {
            ch
        };

        if normalized == '-' {
            if !last_was_dash {
                out.push('-');
                last_was_dash = true;
            }
        } else {
            out.push(normalized);
            last_was_dash = false;
        }
    }

    let mut stem = trim_windows_unsafe_edges(&out);
    if stem.is_empty() {
        stem = FALLBACK_SCREENSHOT_STEM.to_string();
    }
    if is_windows_reserved_stem(&stem) {
        stem = format!("{stem}-channel");
    }

    stem = truncate_stem(&stem, MAX_SCREENSHOT_STEM_LEN);
    stem = trim_windows_unsafe_edges(&stem);
    if stem.is_empty() {
        return FALLBACK_SCREENSHOT_STEM.to_string();
    }
    stem
}

/// Build a deterministic screenshot stem for a channel index + name.
pub fn build_screenshot_file_name(channel_index: usize, channel_name: &str) -> String {
    let sanitized_name = sanitize_screenshot_stem(channel_name);
    let prefixed = format!("{}-{}", channel_index + 1, sanitized_name);
    let mut stem = truncate_stem(&prefixed, MAX_SCREENSHOT_STEM_LEN);
    stem = trim_windows_unsafe_edges(&stem);
    if stem.is_empty() {
        FALLBACK_SCREENSHOT_STEM.to_string()
    } else {
        stem
    }
}

/// File name base for a media stem, before any collision suffix.
pub(crate) fn output_base(stem: &str) -> String {
    let base = trim_windows_unsafe_edges(&truncate_stem(
        &sanitize_screenshot_stem(stem),
        MAX_SCREENSHOT_STEM_LEN,
    ));
    if base.is_empty() {
        FALLBACK_SCREENSHOT_STEM.to_string()
    } else {
        base
    }
}

/// `base-N`, with `base` shortened so the result stays within the length cap.
fn suffixed_output_prefix(base: &str, digits_len: usize) -> String {
    let max_base_len = MAX_SCREENSHOT_STEM_LEN.saturating_sub(1 + digits_len);
    let mut truncated_base = trim_windows_unsafe_edges(&truncate_stem(base, max_base_len));
    if truncated_base.is_empty() {
        truncated_base = FALLBACK_SCREENSHOT_STEM.to_string();
    }
    truncated_base
}

fn suffixed_output_base(base: &str, n: usize) -> String {
    let suffix = format!("-{n}");
    let prefix = suffixed_output_prefix(base, suffix.len() - 1);
    format!("{prefix}{suffix}")
}

/// Distinct prefix keys under which `base-N` (`2..=9999`) collision variants
/// are indexed when `base` is long enough to be shortened for a suffix.
pub(crate) fn output_collision_prefixes(base: &str) -> Vec<String> {
    let base_chars = base.chars().count();
    let mut prefixes = Vec::new();
    for digits_len in 1..=4usize {
        if base_chars + 1 + digits_len > MAX_SCREENSHOT_STEM_LEN {
            let prefix = suffixed_output_prefix(base, digits_len);
            if prefix != base && !prefixes.contains(&prefix) {
                prefixes.push(prefix);
            }
        }
    }
    prefixes
}

static OUTPUT_RESERVATION_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Exclusively reserved output destination created atomically via `create_new`
/// so concurrent scans/windows writing into the same directory never pick or
/// overwrite each other's screenshot or sample clip. Removes the placeholder
/// on drop unless [`Self::keep`] is called after validation succeeds.
struct ReservedOutputPath {
    path: PathBuf,
    keep: bool,
}

impl ReservedOutputPath {
    fn path(&self) -> &Path {
        &self.path
    }

    fn has_written_output(&self) -> bool {
        std::fs::metadata(&self.path)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
    }

    fn keep(&mut self) {
        self.keep = true;
    }
}

impl Drop for ReservedOutputPath {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn try_reserve_output_path(candidate: &Path) -> Result<bool, std::io::Error> {
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(candidate)
    {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(err),
    }
}

fn reserve_unique_output_path(
    output_dir: &Path,
    stem: &str,
    ext: &str,
) -> std::io::Result<ReservedOutputPath> {
    let base = output_base(stem);
    let initial = output_dir.join(format!("{base}.{ext}"));
    if try_reserve_output_path(&initial)? {
        return Ok(ReservedOutputPath {
            path: initial,
            keep: false,
        });
    }

    for n in 2..=9_999usize {
        let candidate = output_dir.join(format!("{}.{ext}", suffixed_output_base(&base, n)));
        if try_reserve_output_path(&candidate)? {
            return Ok(ReservedOutputPath {
                path: candidate,
                keep: false,
            });
        }
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    for _ in 0..64 {
        let seq = OUTPUT_RESERVATION_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let candidate = output_dir.join(format!("{base}-{ts}-{pid}-{seq}.{ext}"));
        if try_reserve_output_path(&candidate)? {
            return Ok(ReservedOutputPath {
                path: candidate,
                keep: false,
            });
        }
    }

    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "No unused capture output path is available",
    ))
}

#[cfg(test)]
fn unique_screenshot_output_path(output_dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let base = output_base(stem);
    let initial = output_dir.join(format!("{base}.{ext}"));
    if !initial.exists() {
        return initial;
    }

    for n in 2..=9_999usize {
        let candidate = output_dir.join(format!("{}.{ext}", suffixed_output_base(&base, n)));
        if !candidate.exists() {
            return candidate;
        }
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    output_dir.join(format!("{base}-{ts}.{ext}"))
}

/// Whether `file_stem` matches a precomputed [`output_base`] (`base` or
/// `base-N` for `2..=9999`, including shortened long bases).
pub(crate) fn is_output_name_for_base(file_stem: &str, base: &str) -> bool {
    if file_stem == base {
        return true;
    }
    let Some((prefix, digits)) = file_stem.rsplit_once('-') else {
        return false;
    };
    if digits.is_empty()
        || digits.len() > 4
        || digits.as_bytes()[0] == b'0'
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let Ok(n) = digits.parse::<usize>() else {
        return false;
    };
    if !(2..=9_999).contains(&n) {
        return false;
    }
    let base_chars = base.chars().count();
    if base_chars + 1 + digits.len() <= MAX_SCREENSHOT_STEM_LEN {
        return prefix == base;
    }
    file_stem == suffixed_output_base(base, n)
}

/// Whether `file_stem` is a name [`unique_screenshot_output_path`] gives
/// `stem`: the base itself or a `-N` collision variant, including the
/// shortened base long names get.
#[cfg(all(test, unix))]
pub(crate) fn is_output_name_for_stem(file_stem: &str, stem: &str) -> bool {
    let base = output_base(stem);
    is_output_name_for_base(file_stem, &base)
}

fn screenshot_header_is_valid(format: ScreenshotFormat, header: &[u8]) -> bool {
    match format {
        ScreenshotFormat::Png => header.starts_with(&PNG_SIGNATURE),
        ScreenshotFormat::Webp => {
            header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WEBP"
        }
    }
}

fn validate_captured_screenshot(path: &Path, format: ScreenshotFormat) -> Result<(), String> {
    use std::io::Read;

    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("failed to read output metadata: {}", error))?;
    if metadata.len() < 12 {
        return Err("output image is empty".to_string());
    }

    let mut file = std::fs::File::open(path)
        .map_err(|error| format!("failed to open output image: {}", error))?;
    let mut header = [0u8; 16];
    let bytes_read = file
        .read(&mut header)
        .map_err(|error| format!("failed to read output image: {}", error))?;
    if bytes_read < 12 {
        return Err("output image header is incomplete".to_string());
    }

    if !screenshot_header_is_valid(format, &header[..bytes_read]) {
        return Err("output image header is invalid".to_string());
    }

    Ok(())
}

fn append_screenshot_output_args<'a>(
    args: &mut Vec<&'a str>,
    format: ScreenshotFormat,
    output_path: &'a str,
) {
    args.extend_from_slice(&["-frames:v", "1", "-update", "1"]);

    match format {
        ScreenshotFormat::Webp => {
            args.extend_from_slice(&["-c:v", "libwebp", "-quality", "90", "-pix_fmt", "yuv420p"]);
        }
        ScreenshotFormat::Png => {
            // Force 8-bit PNG output. HDR HEVC sources otherwise default to
            // rgb48be, which inflates files well past the UI read limit.
            args.extend_from_slice(&["-pix_fmt", "rgb24"]);
        }
    }

    args.push(output_path);
}

/// Run an ffmpeg/ffprobe command via resolved binary path with cancellation
/// and optional timeout handling. When `capture_stdout` is false, stdout is
/// connected to null and no stdout reader task is spawned.
async fn run_resolved_tool_command(
    resolved_bin: String,
    name: &str,
    args: &[&str],
    cancel: &CancellationToken,
    timeout: Option<std::time::Duration>,
    capture_stdout: bool,
) -> Result<ToolCommandOutput, AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }

    let mut command = tokio::process::Command::new(&resolved_bin);
    configure_background_process(&mut command);

    let mut child = command
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(if capture_stdout {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stderr(std::process::Stdio::piped())
        // Insurance beyond token-driven graceful_kill: if the enclosing
        // future is dropped (task aborted, runtime shutdown, app exit), the
        // child must not outlive us.
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| {
            log::warn!("Failed to spawn {} using '{}': {}", name, resolved_bin, err);
            AppError::FfmpegNotAvailable
        })?;

    // Take pipes and spawn concurrent readers BEFORE waiting on the child.
    // This prevents deadlocks when output exceeds the OS pipe buffer (~64KB).
    let stdout_reader = child.stdout.take().map(|mut pipe| {
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf).await;
            buf
        })
    });
    let stderr_reader = spawn_stderr_tail_reader(child.stderr.take());

    let status = if let Some(timeout_duration) = timeout {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                if let Some(reader) = stdout_reader {
                    reader.abort();
                }
                stderr_reader.abort();
                return Err(AppError::Cancelled);
            }
            _ = tokio::time::sleep(timeout_duration) => {
                graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;

                let stderr_buf = stderr_reader.await.unwrap_or_default();
                if let Some(reader) = stdout_reader {
                    reader.abort();
                }

                let stderr = String::from_utf8_lossy(&stderr_buf).to_string();
                return Err(AppError::Other(format!(
                    "{} timed out after {:.1}s (binary: {}) - {}",
                    name,
                    timeout_duration.as_secs_f64(),
                    resolved_bin,
                    stderr_excerpt(&stderr)
                )));
            }
            status = child.wait() => {
                status.map_err(|_| AppError::FfmpegNotAvailable)?
            }
        }
    } else {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                if let Some(reader) = stdout_reader {
                    reader.abort();
                }
                stderr_reader.abort();
                return Err(AppError::Cancelled);
            }
            status = child.wait() => {
                status.map_err(|_| AppError::FfmpegNotAvailable)?
            }
        }
    };

    // Collect pipe output — completes quickly since child already exited.
    let stdout_buf = match stdout_reader {
        Some(reader) => reader.await.unwrap_or_default(),
        None => Vec::new(),
    };
    let stderr_buf = stderr_reader.await.unwrap_or_default();

    Ok(ToolCommandOutput {
        stdout: String::from_utf8_lossy(&stdout_buf).to_string(),
        stderr: String::from_utf8_lossy(&stderr_buf).to_string(),
        resolved_bin,
        success: status.success(),
        exit_code: status.code(),
    })
}

async fn run_tool_command_with_output(
    host: &dyn Host,
    name: &str,
    args: &[&str],
    cancel: &CancellationToken,
    timeout: Option<std::time::Duration>,
    capture_stdout: bool,
) -> Result<ToolCommandOutput, AppError> {
    let resolved_bin = resolve_binary(host, name);
    run_resolved_tool_command(resolved_bin, name, args, cancel, timeout, capture_stdout).await
}

async fn run_tool_command(
    host: &dyn Host,
    name: &str,
    args: &[&str],
    cancel: &CancellationToken,
    timeout: Option<std::time::Duration>,
) -> Result<(String, String), AppError> {
    let output = run_tool_command_with_output(host, name, args, cancel, timeout, true).await?;

    if !output.success {
        return Err(AppError::Other(format!(
            "{} failed (binary: {}, exit: {}) - {}",
            name,
            output.resolved_bin,
            output.exit_label(),
            stderr_excerpt(&output.stderr)
        )));
    }

    Ok((output.stdout, output.stderr))
}

/// Check if ffmpeg and ffprobe sidecars are available.
pub async fn check_availability(host: &dyn Host) -> (bool, bool) {
    if let Some(&cached) = FFTOOLS_AVAILABLE.get() {
        return cached;
    }

    let no_cancel = CancellationToken::new();
    let version_timeout = Some(std::time::Duration::from_secs(5));
    let (ffmpeg_result, ffprobe_result) = tokio::join!(
        run_tool_command_with_output(
            host,
            "ffmpeg",
            &["-version"],
            &no_cancel,
            version_timeout,
            false
        ),
        run_tool_command_with_output(
            host,
            "ffprobe",
            &["-version"],
            &no_cancel,
            version_timeout,
            false
        ),
    );
    let result = (
        ffmpeg_result.is_ok_and(|out| out.success),
        ffprobe_result.is_ok_and(|out| out.success),
    );
    log::debug!(
        "ffmpeg available: {}, ffprobe available: {}",
        result.0,
        result.1
    );
    if result.0 || result.1 {
        let _ = FFTOOLS_AVAILABLE.set(result);
    }
    result
}

/// Video stream info from ffprobe.
#[derive(Debug, Clone)]
pub struct VideoInfo {
    pub codec: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<u32>,
    pub resolution: String,
    pub bitrate_kbps: Option<u32>,
    pub hdr_format: Option<String>,
}

/// Audio stream info from ffprobe.
#[derive(Debug, Clone)]
pub struct AudioInfo {
    pub codec: String,
    pub bitrate_kbps: Option<u32>,
    pub channel_layout: Option<String>,
}

#[cfg(test)]
#[derive(Debug, Deserialize)]
struct FfprobeTrackOutput {
    streams: Vec<FfprobeTrackStream>,
}

#[cfg(test)]
#[derive(Debug, Clone, Deserialize)]
struct FfprobeTrackStream {
    codec_type: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct StreamTrackPresence {
    pub has_video: bool,
    pub has_audio: bool,
}

#[derive(Debug, Clone)]
pub struct ProbeSnapshot {
    pub track_presence: StreamTrackPresence,
    pub video_info: Option<VideoInfo>,
    pub audio_info: Option<AudioInfo>,
    pub format_bitrate_kbps: Option<u32>,
    pub ffprobe_output: String,
}

#[derive(Debug, Clone, Deserialize)]
struct FfprobeCombinedStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    r_frame_rate: Option<String>,
    bit_rate: Option<String>,
    color_transfer: Option<String>,
    color_primaries: Option<String>,
    color_space: Option<String>,
    pix_fmt: Option<String>,
    channels: Option<u32>,
    channel_layout: Option<String>,
    #[serde(default)]
    side_data_list: Vec<FfprobeStreamSideData>,
}

#[derive(Debug, Clone, Deserialize)]
struct FfprobeStreamSideData {
    side_data_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    bit_rate: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeCombinedOutput {
    streams: Vec<FfprobeCombinedStream>,
    format: Option<FfprobeFormat>,
}

#[cfg(test)]
fn parse_stream_track_presence(stdout: &str) -> Result<StreamTrackPresence, serde_json::Error> {
    let parsed: FfprobeTrackOutput = serde_json::from_str(stdout)?;
    let mut presence = StreamTrackPresence::default();

    for stream in parsed.streams {
        match stream
            .codec_type
            .as_deref()
            .map(|value| value.to_ascii_lowercase())
        {
            Some(ref codec_type) if codec_type == "video" => presence.has_video = true,
            Some(ref codec_type) if codec_type == "audio" => presence.has_audio = true,
            _ => {}
        }
    }

    Ok(presence)
}

fn truncate_ffprobe_output(stdout: &str) -> String {
    let mut truncated: String = stdout.chars().take(MAX_FFPROBE_OUTPUT_CHARS).collect();
    if stdout.chars().count() > MAX_FFPROBE_OUTPUT_CHARS {
        truncated.push_str("\n...truncated...");
    }
    truncated
}

fn detect_hdr_format_from_ffprobe(stream: &FfprobeCombinedStream) -> Option<String> {
    let codec = stream
        .codec_name
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let transfer = stream
        .color_transfer
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let primaries = stream
        .color_primaries
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let color_space = stream
        .color_space
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let pix_fmt = stream
        .pix_fmt
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();

    if codec.contains("dovi")
        || stream.side_data_list.iter().any(|side_data| {
            side_data
                .side_data_type
                .as_deref()
                .map(|value| {
                    let lower = value.to_ascii_lowercase();
                    lower.contains("dovi") || lower.contains("dolby vision")
                })
                .unwrap_or(false)
        })
    {
        return Some("Dolby Vision".to_string());
    }

    if transfer == "arib-std-b67" {
        return Some("HLG".to_string());
    }

    let bt2020 = primaries.contains("bt2020") || color_space.contains("bt2020");
    let high_bit_depth = pix_fmt.contains("10") || pix_fmt.contains("12");
    if transfer == "smpte2084" {
        return Some(if bt2020 || high_bit_depth {
            "HDR10".to_string()
        } else {
            "PQ".to_string()
        });
    }

    if bt2020 && high_bit_depth {
        return Some("HDR".to_string());
    }

    None
}

fn normalize_audio_channel_layout(raw: &str, channels: Option<u32>) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();

    match lower.as_str() {
        "stereo" | "2.0" | "2" => return Some("Stereo".to_string()),
        "mono" | "1.0" | "1" => return Some("Mono".to_string()),
        "quad" => return Some("4.0".to_string()),
        "hexagonal" => return Some("6.0".to_string()),
        "octagonal" => return Some("8.0".to_string()),
        _ => {}
    }

    if !lower.is_empty()
        && let Some(captures) = AUDIO_LAYOUT_VALUE_RE.captures(&lower)
        && let Some(value) = captures.get(1)
        && let Some(score) = audio_layout_score(value.as_str())
    {
        if score > 2.0 {
            return Some(value.as_str().to_string());
        }
        if (score - 2.0).abs() < f64::EPSILON {
            return Some("Stereo".to_string());
        }
        if (score - 1.0).abs() < f64::EPSILON {
            return Some("Mono".to_string());
        }
    }

    match channels {
        Some(1) => Some("Mono".to_string()),
        Some(2) => Some("Stereo".to_string()),
        Some(count) if count > 2 => Some(format!("{count} ch")),
        _ => None,
    }
}

fn audio_layout_score(value: &str) -> Option<f64> {
    value
        .strip_suffix(" ch")
        .unwrap_or(value)
        .parse::<f64>()
        .ok()
}

fn detect_hdr_format_from_ffmpeg_line(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    if lower.contains("dovi") || lower.contains("dolby vision") {
        return Some("Dolby Vision".to_string());
    }
    if lower.contains("arib-std-b67") || contains_word(&lower, "hlg") {
        return Some("HLG".to_string());
    }
    if lower.contains("smpte2084") {
        return Some("HDR10".to_string());
    }
    let high_bit_depth = lower.contains("p010")
        || lower.contains("10le")
        || lower.contains("10be")
        || lower.contains("12le")
        || lower.contains("12be");
    if lower.contains("bt2020") && high_bit_depth {
        return Some("HDR".to_string());
    }
    None
}

fn parse_probe_snapshot(stdout: &str) -> Result<ProbeSnapshot, serde_json::Error> {
    let parsed: FfprobeCombinedOutput = serde_json::from_str(stdout)?;
    let mut presence = StreamTrackPresence::default();
    let mut best_video: Option<&FfprobeCombinedStream> = None;
    let mut best_video_pixels: u64 = 0;
    let mut audio_stream: Option<&FfprobeCombinedStream> = None;

    for stream in &parsed.streams {
        match stream
            .codec_type
            .as_deref()
            .map(|value| value.to_ascii_lowercase())
            .as_deref()
        {
            Some("video") => {
                presence.has_video = true;
                let pixels = stream.width.unwrap_or(0) as u64 * stream.height.unwrap_or(0) as u64;
                if best_video.is_none() || pixels >= best_video_pixels {
                    best_video = Some(stream);
                    best_video_pixels = pixels;
                }
            }
            Some("audio") => {
                presence.has_audio = true;
                if audio_stream.is_none() {
                    audio_stream = Some(stream);
                }
            }
            _ => {}
        }
    }

    let video_info = best_video.map(|stream| {
        let codec = stream
            .codec_name
            .as_ref()
            .map(|value| normalize_codec_name(value))
            .unwrap_or_else(|| "Unknown".to_string());
        let width = stream.width;
        let height = stream.height;
        let fps = stream.r_frame_rate.as_deref().and_then(parse_ffprobe_fps);
        let bitrate_kbps = stream
            .bit_rate
            .as_deref()
            .and_then(|v| v.parse::<u64>().ok())
            .map(|bits| (bits / 1000) as u32);
        VideoInfo {
            codec,
            width,
            height,
            fps,
            resolution: resolution_label(width, height),
            bitrate_kbps,
            hdr_format: detect_hdr_format_from_ffprobe(stream),
        }
    });

    let audio_info = audio_stream.map(|stream| AudioInfo {
        codec: stream
            .codec_name
            .as_ref()
            .map(|value| normalize_codec_name(value))
            .unwrap_or_else(|| "Unknown".to_string()),
        bitrate_kbps: stream
            .bit_rate
            .as_deref()
            .and_then(|value| value.parse::<u64>().ok())
            .map(|bits| (bits / 1000) as u32),
        channel_layout: stream
            .channel_layout
            .as_deref()
            .and_then(|layout| normalize_audio_channel_layout(layout, stream.channels)),
    });

    let format_bitrate_kbps = parsed
        .format
        .and_then(|f| f.bit_rate)
        .and_then(|v| v.parse::<u64>().ok())
        .map(|bits| (bits / 1000) as u32);

    Ok(ProbeSnapshot {
        track_presence: presence,
        video_info,
        audio_info,
        format_bitrate_kbps,
        ffprobe_output: truncate_ffprobe_output(stdout),
    })
}

fn normalize_codec_name(raw: &str) -> String {
    let upper = raw.to_uppercase();
    upper.strip_suffix("VIDEO").unwrap_or(&upper).to_string()
}

fn parse_ffprobe_fps(raw: &str) -> Option<u32> {
    if raw.is_empty() {
        return None;
    }

    if let Some((num, den)) = raw.split_once('/') {
        let n: f64 = num.parse().ok()?;
        let d: f64 = den.parse().ok()?;
        if d <= 0.0 {
            return None;
        }
        let computed = (n / d).round() as u32;
        return if computed > 0 { Some(computed) } else { None };
    }

    raw.parse::<f64>().ok().and_then(|fps| {
        let rounded = fps.round() as u32;
        if rounded > 0 { Some(rounded) } else { None }
    })
}

fn resolution_label(width: Option<u32>, height: Option<u32>) -> String {
    match (width, height) {
        (Some(w), Some(h)) if w >= 3840 && h >= 2160 => "4K".to_string(),
        (Some(w), Some(h)) if w >= 1920 && h >= 1080 => "1080p".to_string(),
        (Some(w), Some(h)) if w >= 1280 && h >= 720 => "720p".to_string(),
        (Some(_), Some(_)) => "SD".to_string(),
        _ => "Unknown".to_string(),
    }
}

/// Capture raw ffprobe JSON output for diagnostic export logs.
pub async fn collect_ffprobe_output(
    host: &dyn Host,
    url: &str,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    let (stdout, _stderr) = run_tool_command(
        host,
        "ffprobe",
        &[
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            url,
        ],
        cancel,
        Some(FFPROBE_TIMEOUT),
    )
    .await?;

    Ok(truncate_ffprobe_output(&stdout))
}

/// Collect stream diagnostics from one ffprobe run (track presence, video, audio,
/// and raw output for debug logs).
pub async fn collect_probe_snapshot(
    host: &dyn Host,
    url: &str,
    cancel: &CancellationToken,
) -> Result<ProbeSnapshot, AppError> {
    collect_probe_snapshot_with_timeout(host, url, None, cancel, Some(FFPROBE_TIMEOUT)).await
}

/// Collect stream diagnostics from one ffprobe run (track presence, video, audio,
/// and raw output for debug logs) with an explicit timeout.
pub async fn collect_probe_snapshot_with_timeout(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    cancel: &CancellationToken,
    timeout: Option<std::time::Duration>,
) -> Result<ProbeSnapshot, AppError> {
    let input_url = prepare_stream_tool_url(host, url, route_hint_url).await;
    let (stdout, stderr) = run_tool_command(
        host,
        "ffprobe",
        &[
            "-v",
            "error",
            "-analyzeduration",
            "15000000",
            "-probesize",
            "15000000",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            &input_url,
        ],
        cancel,
        timeout,
    )
    .await?;

    parse_probe_snapshot(&stdout).map_err(|error| {
        AppError::Other(format!(
            "Failed to parse ffprobe probe snapshot: {} ({})",
            error,
            stderr_excerpt(&stderr)
        ))
    })
}

/// Capture a screenshot frame from a stream via ffmpeg.
/// Uses the unified command runner for consistent sidecar/PATH resolution
/// and bounded diagnostics on failures/timeouts.
async fn capture_screenshot_with_format_using_binary(
    resolved_bin: String,
    url: &str,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    format: ScreenshotFormat,
    cancel: &CancellationToken,
    temporary_output: bool,
) -> Result<String, AppError> {
    // Playback captures stage separately from the stable published cache path.
    let temporary_stem =
        temporary_output.then(|| format!("playback-capture-{:032x}", rand::random::<u128>()));
    let mut reserved_output = reserve_unique_output_path(
        Path::new(output_dir),
        temporary_stem.as_deref().unwrap_or(file_name),
        format.extension(),
    )
    .map_err(|error| AppError::Other(format!("Failed to reserve screenshot output: {error}")))?;
    let output_str = reserved_output.path().to_string_lossy().to_string();
    let timeout_duration = std::time::Duration::from_secs(15);

    // Capture the first available frame — no seeking (-ss) since live IPTV
    // streams don't support it reliably and it causes hangs.
    let mut args = vec![
        "-hide_banner",
        "-nostdin",
        "-y",
        "-user_agent",
        user_agent,
        "-i",
        url,
    ];
    append_screenshot_output_args(&mut args, format, &output_str);

    let command_output = run_resolved_tool_command(
        resolved_bin,
        "ffmpeg",
        &args,
        cancel,
        Some(timeout_duration),
        false,
    )
    .await?;

    if reserved_output.has_written_output() {
        if let Err(error) = validate_captured_screenshot(reserved_output.path(), format) {
            log::warn!(
                "Screenshot capture produced invalid output for {} - {}",
                file_name,
                error
            );
            return Err(AppError::Other(format!(
                "invalid screenshot output - {}",
                error
            )));
        }
        reserved_output.keep();
        if !command_output.success {
            let stderr_summary = stderr_excerpt(&command_output.stderr);
            log::warn!(
                "Screenshot captured for {} despite ffmpeg exiting {} - {}",
                file_name,
                command_output.exit_label(),
                stderr_summary
            );
        } else {
            log::debug!("Screenshot captured: {}", output_str);
        }
        Ok(output_str)
    } else if !command_output.success {
        let reason = format_ffmpeg_exit_reason(command_output.exit_code, &command_output.stderr);
        log::warn!(
            "Screenshot capture failed for {} using '{}' - {}",
            file_name,
            command_output.resolved_bin,
            reason
        );
        Err(AppError::Other(reason))
    } else {
        let stderr_summary = stderr_excerpt(&command_output.stderr);
        let reason = if stderr_summary == "no stderr output" {
            "output file missing".to_string()
        } else {
            format!("output file missing - {}", stderr_summary)
        };
        log::warn!("Screenshot capture failed for {} - {}", file_name, reason);
        Err(AppError::Other(reason))
    }
}

async fn capture_screenshot_with_format(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    format: ScreenshotFormat,
    cancel: &CancellationToken,
    own_proxy: bool,
) -> Result<String, AppError> {
    let resolved_bin = resolve_binary(host, "ffmpeg");
    let proxy =
        if own_proxy && let Some(source) = resolve_proxy_upstream_source_url(url, route_hint_url) {
            Some(tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(AppError::Cancelled),
                proxy = crate::engine::stream_proxy::start_capture_proxy(
                    host, source,
                ) => proxy?,
            })
        } else {
            None
        };
    let input_url = if own_proxy {
        proxy.as_ref().map_or(url, |proxy| &proxy.url).to_owned()
    } else {
        prepare_stream_tool_url(host, url, route_hint_url).await
    };
    let result = capture_screenshot_with_format_using_binary(
        resolved_bin,
        &input_url,
        output_dir,
        file_name,
        user_agent,
        format,
        cancel,
        own_proxy,
    )
    .await;
    if let Some(proxy) = proxy {
        proxy.close().await;
    }
    result
}

/// Capture a screenshot frame from a stream via ffmpeg.
/// Automatically retries as PNG when WebP capture fails.
pub async fn capture_screenshot(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    format: ScreenshotFormat,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    capture_screenshot_inner(
        host,
        url,
        route_hint_url,
        output_dir,
        file_name,
        user_agent,
        format,
        cancel,
        false,
    )
    .await
}

/// Unlike scan captures, foreground playback can interrupt this capture at any
/// instant. Its proxy must finish before the caller releases the provider slot.
pub async fn capture_playback_screenshot(
    host: &dyn Host,
    url: &str,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    format: ScreenshotFormat,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    capture_screenshot_inner(
        host, url, None, output_dir, file_name, user_agent, format, cancel, true,
    )
    .await
}

async fn capture_screenshot_inner(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    format: ScreenshotFormat,
    cancel: &CancellationToken,
    own_proxy: bool,
) -> Result<String, AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }

    match capture_screenshot_with_format(
        host,
        url,
        route_hint_url,
        output_dir,
        file_name,
        user_agent,
        format,
        cancel,
        own_proxy,
    )
    .await
    {
        Ok(path) => Ok(path),
        Err(AppError::Other(reason))
            if format == ScreenshotFormat::Webp
                && should_retry_screenshot_as_png(Some(&reason)) =>
        {
            log::warn!(
                "WebP screenshot capture failed for {} ({}), retrying as PNG",
                file_name,
                reason
            );
            capture_screenshot_with_format(
                host,
                url,
                route_hint_url,
                output_dir,
                file_name,
                user_agent,
                ScreenshotFormat::Png,
                cancel,
                own_proxy,
            )
            .await
        }
        Err(AppError::Other(reason)) if format == ScreenshotFormat::Webp => {
            log::debug!(
                "Skipping PNG screenshot retry for {} because the failure is not output-format specific ({})",
                file_name,
                reason
            );
            Err(AppError::Other(reason))
        }
        Err(error) => Err(error),
    }
}

/// A validated sample clip on disk.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub struct SampleClip {
    pub path: String,
    pub format: SampleClipFormat,
}

/// Stream-copy the default video and audio tracks for `duration` seconds into
/// MPEG-TS. TS accepts every codec IPTV carries, so capture never fails on
/// container support; [`finalize_sample_clip`] remuxes to MP4 afterwards.
fn append_sample_clip_output_args<'a>(
    args: &mut Vec<&'a str>,
    duration: &'a str,
    output_path: &'a str,
) {
    args.extend_from_slice(&[
        "-sn",
        "-dn",
        "-c",
        "copy",
        "-t",
        duration,
        "-f",
        "mpegts",
        output_path,
    ]);
}

fn sample_clip_header_is_valid(format: SampleClipFormat, header: &[u8]) -> bool {
    match format {
        SampleClipFormat::Ts => header.first() == Some(&MPEGTS_SYNC_BYTE),
        SampleClipFormat::Mp4 => header.len() >= 8 && &header[4..8] == b"ftyp",
    }
}

fn validate_sample_clip(path: &Path, format: SampleClipFormat) -> Result<(), String> {
    use std::io::Read;

    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("failed to read clip metadata: {}", error))?;
    if metadata.len() < MIN_SAMPLE_CLIP_BYTES {
        return Err("clip contains no media".to_string());
    }

    let mut header = [0u8; 8];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .map_err(|error| format!("failed to read clip header: {}", error))?;
    if !sample_clip_header_is_valid(format, &header) {
        return Err(format!("clip is not a valid .{} file", format.extension()));
    }
    Ok(())
}

/// Validate a raw `.ts` capture and try a local stream-copy remux to `.mp4`,
/// which webviews can preview inline. Keeps the `.ts` when the remux fails.
async fn finalize_sample_clip(
    resolved_bin: String,
    mut ts_reserved: ReservedOutputPath,
    cancel: &CancellationToken,
) -> Result<SampleClip, AppError> {
    let ts_path = ts_reserved.path();
    if let Err(error) = validate_sample_clip(ts_path, SampleClipFormat::Ts) {
        return Err(AppError::Other(format!("invalid sample clip - {}", error)));
    }

    let parent = ts_path.parent().unwrap_or_else(|| Path::new("."));
    let stem = ts_path
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_default();
    let ts_str = ts_path.to_string_lossy().to_string();
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }
    let mut mp4_reserved =
        match reserve_unique_output_path(parent, &stem, SampleClipFormat::Mp4.extension()) {
            Ok(reserved) => reserved,
            Err(error) => {
                log::debug!(
                    "Sample clip MP4 reservation failed, keeping MPEG-TS ({})",
                    error
                );
                ts_reserved.keep();
                return Ok(SampleClip {
                    path: ts_str,
                    format: SampleClipFormat::Ts,
                });
            }
        };
    let mp4_str = mp4_reserved.path().to_string_lossy().to_string();
    let args = [
        "-hide_banner",
        "-y",
        "-nostdin",
        "-v",
        "error",
        "-i",
        &ts_str,
        "-map",
        "0",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        &mp4_str,
    ];

    let remux = run_resolved_tool_command(
        resolved_bin,
        "ffmpeg",
        &args,
        cancel,
        Some(SAMPLE_CLIP_REMUX_TIMEOUT),
        false,
    )
    .await;
    let remux_error = match remux {
        Err(AppError::Cancelled) => {
            return Err(AppError::Cancelled);
        }
        Ok(output) if output.success => {
            validate_sample_clip(mp4_reserved.path(), SampleClipFormat::Mp4).err()
        }
        Ok(output) => Some(format_ffmpeg_exit_reason(output.exit_code, &output.stderr)),
        Err(error) => Some(error.to_string()),
    };

    match remux_error {
        None => {
            mp4_reserved.keep();
            Ok(SampleClip {
                path: mp4_str,
                format: SampleClipFormat::Mp4,
            })
        }
        Some(reason) => {
            ts_reserved.keep();
            log::debug!("Sample clip MP4 remux failed, keeping MPEG-TS ({})", reason);
            Ok(SampleClip {
                path: ts_str,
                format: SampleClipFormat::Ts,
            })
        }
    }
}

async fn capture_sample_clip_using_binary(
    resolved_bin: String,
    url: &str,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    duration_secs: u32,
    cancel: &CancellationToken,
) -> Result<SampleClip, AppError> {
    let ts_reserved = reserve_unique_output_path(
        Path::new(output_dir),
        file_name,
        SampleClipFormat::Ts.extension(),
    )?;
    let ts_str = ts_reserved.path().to_string_lossy().to_string();
    let duration = duration_secs.to_string();
    let mut args = vec![
        "-hide_banner",
        "-y",
        "-nostdin",
        "-user_agent",
        user_agent,
        "-probesize",
        SAMPLE_CLIP_PROBESIZE,
        "-i",
        url,
    ];
    append_sample_clip_output_args(&mut args, &duration, &ts_str);

    // A timed-out capture still leaves a playable partial clip, so failures
    // only matter when nothing usable was written.
    let capture_error = match run_resolved_tool_command(
        resolved_bin.clone(),
        "ffmpeg",
        &args,
        cancel,
        Some(std::time::Duration::from_secs(u64::from(duration_secs)) + SAMPLE_CLIP_OPEN_GRACE),
        false,
    )
    .await
    {
        Err(AppError::Cancelled) => return Err(AppError::Cancelled),
        Err(AppError::FfmpegNotAvailable) => return Err(AppError::FfmpegNotAvailable),
        Err(error) => Some(error.to_string()),
        Ok(output) if !output.success => {
            Some(format_ffmpeg_exit_reason(output.exit_code, &output.stderr))
        }
        Ok(_) => None,
    };

    match finalize_sample_clip(resolved_bin, ts_reserved, cancel).await {
        Ok(clip) => Ok(clip),
        Err(AppError::Other(reason)) => {
            let reason = capture_error.unwrap_or(reason);
            log::warn!("Sample clip capture failed for {} - {}", file_name, reason);
            Err(AppError::Other(reason))
        }
        other => other,
    }
}

/// Record a `duration_secs` stream-copied sample clip from a stream. Prefers
/// MP4 and falls back to the raw MPEG-TS capture when remuxing fails.
pub async fn capture_sample_clip(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    output_dir: &str,
    file_name: &str,
    user_agent: &str,
    duration_secs: u32,
    cancel: &CancellationToken,
) -> Result<SampleClip, AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }
    let resolved_bin = resolve_binary(host, "ffmpeg");
    let input_url = prepare_stream_tool_url(host, url, route_hint_url).await;
    capture_sample_clip_using_binary(
        resolved_bin,
        &input_url,
        output_dir,
        file_name,
        user_agent,
        duration_secs,
        cancel,
    )
    .await
}

/// Spawn a task that drains a child's stderr (so the child can't block on a
/// full pipe) while retaining only the final 1 MB — the Statistics/error
/// lines we parse are written near process exit.
fn spawn_stderr_tail_reader(
    stderr_pipe: Option<tokio::process::ChildStderr>,
) -> tokio::task::JoinHandle<Vec<u8>> {
    tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        const MAX_RETAIN_BYTES: usize = 1_024 * 1_024;
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let mut chunk = [0u8; 8192];
            loop {
                match pipe.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        if buf.len() > MAX_RETAIN_BYTES * 2 {
                            let start = buf.len() - MAX_RETAIN_BYTES;
                            buf.drain(..start);
                        }
                    }
                }
            }
            if buf.len() > MAX_RETAIN_BYTES {
                let start = buf.len() - MAX_RETAIN_BYTES;
                buf.drain(..start);
            }
        }
        buf
    })
}

/// Video filter for the bitrate profiling output that reports freezes.
/// Downscaling first smooths out compression noise, which would otherwise
/// break up the freeze on a re-encoded still image.
fn freeze_detect_filter(sample_secs: u64) -> String {
    // Most of the sample must be still; leaves a few seconds for startup.
    let min_frozen_secs = sample_secs.saturating_sub(3).max(2);
    format!("scale=320:-2,freezedetect=n=-50dB:d={min_frozen_secs}")
}

/// True when freezedetect's last event is a freeze that had not ended when
/// the sample did. freezedetect only reports a freeze once it has lasted the
/// filter's minimum duration, and never closes one at end of input.
fn parse_frozen_video(stderr: &str) -> bool {
    stderr
        .lines()
        .rev()
        .find_map(|line| {
            if line.contains("lavfi.freezedetect.freeze_end") {
                Some(false)
            } else if line.contains("lavfi.freezedetect.freeze_start") {
                Some(true)
            } else {
                None
            }
        })
        .unwrap_or(false)
}

/// Outcome of the standalone bitrate profiling pass.
#[derive(Debug, Clone)]
pub struct BitrateProfile {
    pub bitrate_kbps: Option<u64>,
    pub frozen_video: bool,
}

/// Profile approximate video bitrate by sampling the stream for 10 seconds,
/// and check whether the picture stayed frozen throughout.
///
/// This spawns ffmpeg directly instead of using `run_tool_command` because:
/// - ffmpeg with `-t 10` on live streams normally exits non-zero (the stream is
///   still sending when the time limit is hit), which `run_tool_command` treats
///   as an error.
/// - We only need the "Statistics:" line from stderr, regardless of exit code.
pub async fn profile_bitrate(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    user_agent: &str,
    timeout_secs: f64,
    cancel: &CancellationToken,
) -> Result<BitrateProfile, AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }

    let timeout_duration = if timeout_secs.is_finite() {
        std::time::Duration::from_secs_f64(timeout_secs.clamp(1.0, 600.0))
    } else {
        FFMPEG_BITRATE_TIMEOUT
    };

    let resolved_bin = resolve_binary(host, "ffmpeg");
    let input_url = prepare_stream_tool_url(host, url, route_hint_url).await;

    // Leave at least 15s of headroom within the timeout for connection
    // setup and graceful shutdown. Minimum streaming duration is 3s.
    let sample_secs = (timeout_duration.as_secs().saturating_sub(15)).clamp(3, 10);
    let sample_secs_str = sample_secs.to_string();
    let freeze_filter = freeze_detect_filter(sample_secs);

    let mut command = tokio::process::Command::new(&resolved_bin);
    configure_background_process(&mut command);

    let mut child = command
        .args([
            "-hide_banner",
            "-nostdin",
            "-v",
            "verbose",
            "-user_agent",
            user_agent,
            "-i",
            &input_url,
            "-t",
            &sample_secs_str,
            "-vf",
            &freeze_filter,
            "-f",
            "null",
            "-",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| {
            log::warn!("Failed to spawn ffmpeg using '{}': {}", resolved_bin, err);
            AppError::FfmpegNotAvailable
        })?;

    let stderr_reader = spawn_stderr_tail_reader(child.stderr.take());

    // Wait for exit with cancellation and timeout, accepting any exit code.
    let (timed_out, _exit_code) = tokio::select! {
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_reader.abort();
            return Err(AppError::Cancelled);
        }
        _ = tokio::time::sleep(timeout_duration) => {
            graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;
            (true, None)
        }
        status = child.wait() => {
            let status = status.map_err(|_| AppError::FfmpegNotAvailable)?;
            (false, status.code())
        }
    };

    let stderr_buf = stderr_reader.await.unwrap_or_default();
    let stderr = String::from_utf8_lossy(&stderr_buf);
    let frozen_video = parse_frozen_video(&stderr);

    // Parse Statistics lines regardless of exit code (HLS opens many HTTP
    // connections, each printing its own "Statistics: N bytes read" line;
    // parse_bytes_read sums them and converts to kbps over the sample).
    let Some(bitrate_kbps) = parse_bytes_read(&stderr, sample_secs)
        .filter(|_| !timed_out || profiling_window_elapsed(&stderr, sample_secs))
    else {
        let tail: String = stderr
            .lines()
            .rev()
            .take(5)
            .map(sanitize_ffmpeg_stderr_line)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        if timed_out {
            log::warn!(
                "Bitrate profiling timed out after {:.0}s without a complete sample. stderr tail: {tail}",
                timeout_duration.as_secs_f64()
            );
            return Err(AppError::Other(format!(
                "ffmpeg bitrate profiling timed out after {:.0}s (binary: {})",
                timeout_duration.as_secs_f64(),
                resolved_bin,
            )));
        }
        log::warn!(
            "Bitrate profiling completed but no bytes-read data found in stderr. stderr tail: {tail}"
        );
        return Ok(BitrateProfile {
            bitrate_kbps: None,
            frozen_video,
        });
    };

    Ok(BitrateProfile {
        bitrate_kbps: Some(bitrate_kbps),
        frozen_video,
    })
}

// ---------------------------------------------------------------------------
// Combined diagnostics: single-connection ffmpeg for metadata + screenshot + bitrate
// ---------------------------------------------------------------------------

/// Result of a single combined ffmpeg diagnostics run.
#[derive(Debug, Clone)]
pub struct CombinedDiagnostics {
    pub track_presence: StreamTrackPresence,
    pub video_info: Option<VideoInfo>,
    pub audio_info: Option<AudioInfo>,
    pub format_bitrate_kbps: Option<u32>,
    pub screenshot_path: Option<String>,
    pub screenshot_error_reason: Option<String>,
    pub sample_clip: Option<SampleClip>,
    pub profiled_bitrate_kbps: Option<u64>,
    /// The profiling window ended early. Callers may retry without artifacts.
    pub bitrate_aborted_early: bool,
    /// The picture stayed still through the profiling sample.
    pub frozen_video: bool,
    pub diagnostics_output: String,
    pub input_error_reason: Option<String>,
}

/// Parse stream metadata from ffmpeg verbose stderr output.
///
/// The best video stream seen so far while scanning ffmpeg's stderr:
/// `(codec, width, height, fps, pixels, hdr_format)`. Ranked by `pixels`.
type BestVideoCandidate = (
    String,
    Option<u32>,
    Option<u32>,
    Option<u32>,
    u64,
    Option<String>,
);

/// Extracts codec, resolution, fps, audio info, and format bitrate from
/// `Stream #` and `Duration:` lines that ffmpeg prints with `-v verbose`.
fn parse_ffmpeg_stderr(
    stderr: &str,
) -> (
    StreamTrackPresence,
    Option<VideoInfo>,
    Option<AudioInfo>,
    Option<u32>,
) {
    let mut presence = StreamTrackPresence::default();
    let mut best_video: Option<BestVideoCandidate> = None;
    let mut audio_info: Option<AudioInfo> = None;
    let mut format_bitrate_kbps: Option<u32> = None;

    for line in stderr.lines() {
        if line.contains("Stream #") {
            // Video stream
            if line.contains("Video:")
                && let Some(caps) = VIDEO_RE.captures(line)
            {
                presence.has_video = true;
                let codec = caps[1].to_string();

                let (w, h) = RESOLUTION_RE
                    .captures(line)
                    .map(|c| {
                        let w = c[1].parse::<u32>().ok();
                        let h = c[2].parse::<u32>().ok();
                        (w, h)
                    })
                    .unwrap_or((None, None));

                let fps = FPS_RE
                    .captures(line)
                    .or_else(|| TBR_RE.captures(line))
                    .and_then(|c| c[1].parse::<f64>().ok())
                    .map(|f| f.round() as u32)
                    .filter(|&f| f > 0 && f <= 240);

                let pixels = w.unwrap_or(0) as u64 * h.unwrap_or(0) as u64;
                let hdr_format = detect_hdr_format_from_ffmpeg_line(line);
                let is_better = match &best_video {
                    Some((_, _, _, _, prev_px, _)) => pixels > *prev_px,
                    None => true,
                };
                if is_better {
                    best_video = Some((codec, w, h, fps, pixels, hdr_format));
                }

                continue;
            }

            // Audio stream (take first)
            if audio_info.is_none() {
                if line.contains("Audio:")
                    && let Some(caps) = AUDIO_RE.captures(line)
                {
                    presence.has_audio = true;
                    let codec = caps[1].to_string();
                    let bitrate_kbps = AUDIO_BITRATE_RE
                        .captures(line)
                        .and_then(|c| c[1].parse::<u32>().ok());
                    let channel_layout = AUDIO_LAYOUT_RE
                        .captures(line)
                        .and_then(|captures| captures.get(1))
                        .and_then(|value| normalize_audio_channel_layout(value.as_str(), None));
                    audio_info = Some(AudioInfo {
                        codec: normalize_codec_name(&codec),
                        bitrate_kbps,
                        channel_layout,
                    });
                    continue;
                }
            } else if line.contains("Audio:") {
                presence.has_audio = true;
            }
            continue;
        }

        // Format-level bitrate from Duration line
        if format_bitrate_kbps.is_none() && line.contains("Duration:") {
            format_bitrate_kbps = FORMAT_BR_RE
                .captures(line)
                .and_then(|c| c[1].parse::<u32>().ok());
        }
    }

    let video_info = best_video.map(|(codec, w, h, fps, _, hdr_format)| VideoInfo {
        codec: normalize_codec_name(&codec),
        width: w,
        height: h,
        fps,
        resolution: resolution_label(w, h),
        bitrate_kbps: None, // Not available from ffmpeg stderr stream lines
        hdr_format,
    });

    (presence, video_info, audio_info, format_bitrate_kbps)
}

/// Parse total bytes read from ffmpeg verbose Statistics lines.
/// Returns (total_bytes, sample_seconds).
fn parse_bytes_read(stderr: &str, sample_secs: u64) -> Option<u64> {
    let mut total_bytes: u64 = 0;

    // Primary: look for "Statistics: N bytes read" lines
    for line in stderr.lines() {
        if line.contains("Statistics:")
            && line.contains("bytes read")
            && let Some(parts) = line.split("bytes read").next()
            && let Some(size_str) = parts.split_whitespace().last()
            && let Ok(bytes) = size_str.parse::<u64>()
        {
            total_bytes = total_bytes.saturating_add(bytes);
        }
    }

    // Fallback: regex scan for "<digits> bytes read" anywhere
    if total_bytes == 0 {
        for caps in BYTES_READ_RE.captures_iter(stderr) {
            if let Ok(bytes) = caps[1].parse::<u64>() {
                total_bytes = total_bytes.saturating_add(bytes);
            }
        }
    }

    if total_bytes == 0 || sample_secs == 0 {
        return None;
    }
    Some((total_bytes * 8) / 1000 / sample_secs)
}

/// Run all stream diagnostics in a single ffmpeg process.
///
/// Depending on `profile_bitrate`, `want_screenshot` and `sample_clip_secs`,
/// adds a screenshot, a sample clip, and/or a bitrate-profiling output to one
/// ffmpeg command, so every artifact shares a single connection to the server.
pub async fn run_combined_diagnostics(
    host: &dyn Host,
    url: &str,
    route_hint_url: Option<&str>,
    user_agent: &str,
    output_dir: &str,
    file_name: &str,
    screenshot_format: ScreenshotFormat,
    want_screenshot: bool,
    sample_clip_secs: Option<u32>,
    profile_bitrate: bool,
    timeout_secs: f64,
    cancel: &CancellationToken,
) -> Result<CombinedDiagnostics, AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }

    let resolved_bin = resolve_binary(host, "ffmpeg");
    let input_url = prepare_stream_tool_url(host, url, route_hint_url).await;
    run_combined_diagnostics_using_binary(
        resolved_bin,
        &input_url,
        user_agent,
        output_dir,
        file_name,
        screenshot_format,
        want_screenshot,
        sample_clip_secs,
        profile_bitrate,
        timeout_secs,
        cancel,
    )
    .await
}

async fn run_combined_diagnostics_using_binary(
    resolved_bin: String,
    input_url: &str,
    user_agent: &str,
    output_dir: &str,
    file_name: &str,
    screenshot_format: ScreenshotFormat,
    want_screenshot: bool,
    sample_clip_secs: Option<u32>,
    profile_bitrate: bool,
    timeout_secs: f64,
    cancel: &CancellationToken,
) -> Result<CombinedDiagnostics, AppError> {
    let mut timeout_duration = if timeout_secs.is_finite() {
        std::time::Duration::from_secs_f64(timeout_secs.clamp(1.0, 600.0))
    } else if profile_bitrate {
        FFMPEG_BITRATE_TIMEOUT
    } else {
        FFPROBE_TIMEOUT
    };

    // When profiling, stream for 3–10 seconds to gather bitrate data.
    let sample_secs = if profile_bitrate {
        (timeout_duration.as_secs().saturating_sub(15)).clamp(3, 10)
    } else {
        0
    };
    let sample_secs_str = sample_secs.to_string();
    let freeze_filter = freeze_detect_filter(sample_secs);
    let sample_clip_reserved = sample_clip_secs.and_then(|_| {
        match reserve_unique_output_path(
            Path::new(output_dir),
            file_name,
            SampleClipFormat::Ts.extension(),
        ) {
            Ok(reserved) => Some(reserved),
            Err(error) => {
                log::debug!(
                    "Combined diagnostics: sample clip reservation failed ({})",
                    error
                );
                None
            }
        }
    });
    // Failed reservations do not contribute an output or a profiling duration.
    let sample_clip_secs = sample_clip_reserved.as_ref().and(sample_clip_secs);
    let clip_secs_str = sample_clip_secs.map(|secs| secs.to_string());
    if let Some(secs) = sample_clip_secs {
        timeout_duration = timeout_duration
            .max(std::time::Duration::from_secs(u64::from(secs)) + SAMPLE_CLIP_OPEN_GRACE);
    }
    let sample_clip_str = sample_clip_reserved
        .as_ref()
        .map(|reserved| reserved.path().to_string_lossy().to_string());

    // A failed artifact reservation must not expose an unowned path to ffmpeg.
    let (mut screenshot_reserved, screenshot_reservation_error) = if want_screenshot {
        match reserve_unique_output_path(
            Path::new(output_dir),
            file_name,
            screenshot_format.extension(),
        ) {
            Ok(reserved) => (Some(reserved), None),
            Err(error) => (
                None,
                Some(format!("Failed to reserve screenshot output: {error}")),
            ),
        }
    } else {
        (None, None)
    };
    let screenshot_str = screenshot_reserved
        .as_ref()
        .map(|reserved| reserved.path().to_string_lossy().to_string());

    // Build ffmpeg args
    let mut args: Vec<&str> = vec![
        "-hide_banner",
        "-nostdin",
        "-y",
        "-v",
        "verbose",
        "-user_agent",
        user_agent,
    ];
    if sample_clip_secs.is_some() {
        args.extend_from_slice(&["-probesize", SAMPLE_CLIP_PROBESIZE]);
    }
    args.extend_from_slice(&["-i", input_url]);

    // Output 1: screenshot (if wanted)
    if let Some(ref out) = screenshot_str {
        append_screenshot_output_args(&mut args, screenshot_format, out);
    }

    // Output 2: sample clip (if wanted)
    if let (Some(out), Some(duration)) = (&sample_clip_str, &clip_secs_str) {
        append_sample_clip_output_args(&mut args, duration, out);
    }

    // Output 3: null sink for bitrate profiling (or just metadata-only decode)
    if profile_bitrate {
        args.extend_from_slice(&[
            "-t",
            &sample_secs_str,
            "-vf",
            &freeze_filter,
            "-f",
            "null",
            "-",
        ]);
    } else if screenshot_str.is_none() && sample_clip_str.is_none() {
        // No artifacts, no profiling — just decode 1 frame for metadata
        args.extend_from_slice(&["-frames:v", "1", "-f", "null", "-"]);
    }

    // Spawn the process
    let mut command = tokio::process::Command::new(&resolved_bin);
    configure_background_process(&mut command);

    let mut child = command
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| {
            log::warn!("Failed to spawn ffmpeg using '{}': {}", resolved_bin, err);
            AppError::FfmpegNotAvailable
        })?;

    // Read stderr in a background task (same tail-buffer pattern as profile_bitrate)
    let stderr_reader = spawn_stderr_tail_reader(child.stderr.take());

    // Wait for exit with cancellation and timeout, accepting any exit code.
    // Keep the exit code so screenshot validation can accept a valid frame even
    // when ffmpeg returns non-zero after writing it.
    let (timed_out, exit_code) = tokio::select! {
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_reader.abort();
            return Err(AppError::Cancelled);
        }
        _ = tokio::time::sleep(timeout_duration) => {
            graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;
            (true, None)
        }
        status = child.wait() => {
            let status = status.map_err(|_| AppError::FfmpegNotAvailable)?;
            (false, status.code())
        }
    };

    let stderr_buf = stderr_reader.await.unwrap_or_default();
    let stderr = String::from_utf8_lossy(&stderr_buf);
    let stderr_has_output = !stderr.trim().is_empty();
    let mut cached_stderr_summary: Option<String> = None;

    // Parse stream metadata from verbose output
    let (track_presence, video_info, audio_info, format_bitrate_kbps) =
        parse_ffmpeg_stderr(&stderr);
    let input_error_reason = if track_presence.has_audio || track_presence.has_video {
        None
    } else if timed_out {
        Some(format!(
            "ffmpeg timed out after {:.1}s",
            timeout_duration.as_secs_f64()
        ))
    } else if stderr_has_output {
        Some(
            cached_stderr_summary
                .get_or_insert_with(|| stderr_excerpt(&stderr))
                .clone(),
        )
    } else {
        Some("No decodable audio/video tracks reported by ffmpeg".to_string())
    };

    // Parse bitrate from Statistics lines (if profiling). When an artifact
    // output (screenshot or sample clip) aborts ffmpeg with a non-zero exit
    // before the sample duration completes (e.g., audio-only stream failing
    // screenshot init), ffmpeg still logs startup bytes read; discard those
    // bogus partial stats and signal callers to fall back to standalone
    // `profile_bitrate`.
    let has_artifact_output = screenshot_reserved.is_some() || sample_clip_reserved.is_some();
    // ffmpeg keeps reading input until the longest output finishes, so a
    // combined run with a longer sample clip must complete that full window
    // before we divide total bytes read by `read_secs`.
    let read_secs = sample_secs.max(sample_clip_secs.map_or(0, u64::from));
    let profiling_completed = !profile_bitrate
        || profiling_completed_in_combined(
            &stderr,
            sample_secs,
            read_secs,
            timed_out,
            exit_code,
            has_artifact_output,
        );
    let bitrate_aborted_early = profile_bitrate && !profiling_completed;
    let profiled_bitrate_kbps = if profile_bitrate && profiling_completed {
        let kbps = parse_bytes_read(&stderr, read_secs);
        if kbps.is_none() && !timed_out {
            let summary = cached_stderr_summary
                .get_or_insert_with(|| stderr_excerpt(&stderr))
                .as_str();
            if is_stream_open_failure_reason(summary) {
                log::debug!(
                    "Combined diagnostics skipped bitrate profile after ffmpeg input failure ({})",
                    summary
                );
            } else {
                log::warn!(
                    "Combined diagnostics: no bytes-read data in stderr. stderr tail: {}",
                    stderr
                        .lines()
                        .rev()
                        .take(3)
                        .map(sanitize_ffmpeg_stderr_line)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect::<Vec<_>>()
                        .join(" | ")
                );
            }
        }
        kbps
    } else {
        None
    };
    let frozen_video = profile_bitrate && profiling_completed && parse_frozen_video(&stderr);

    // Validate screenshot
    let (validated_screenshot, screenshot_error_reason) = if let Some(ref mut reserved) =
        screenshot_reserved
    {
        if reserved.has_written_output() {
            let path = reserved.path();
            match validate_captured_screenshot(path, screenshot_format) {
                Ok(()) => {
                    if let Some(code) = exit_code
                        && code != 0
                    {
                        log::warn!(
                            "Combined diagnostics captured screenshot despite ffmpeg exiting {}",
                            code
                        );
                    }
                    let saved = path.to_string_lossy().to_string();
                    reserved.keep();
                    (Some(saved), None)
                }
                Err(error) => {
                    log::warn!("Combined diagnostics: invalid screenshot - {}", error);
                    (None, Some(format!("invalid screenshot output - {}", error)))
                }
            }
        } else {
            let reason = if timed_out {
                format!(
                    "ffmpeg timed out after {:.1}s",
                    timeout_duration.as_secs_f64()
                )
            } else if let Some(code) = exit_code {
                if code == 0 {
                    "output file missing".to_string()
                } else {
                    format_ffmpeg_exit_reason(Some(code), &stderr)
                }
            } else {
                "output file missing".to_string()
            };
            log::debug!(
                "Combined diagnostics: screenshot output file missing ({})",
                reason
            );
            (None, Some(reason))
        }
    } else {
        (None, screenshot_reservation_error)
    };

    let sample_clip = match sample_clip_reserved {
        Some(reserved) => {
            match finalize_sample_clip(resolved_bin.clone(), reserved, cancel).await {
                Ok(clip) => Some(clip),
                Err(AppError::Cancelled) => return Err(AppError::Cancelled),
                Err(error) => {
                    log::debug!("Combined diagnostics: no sample clip ({})", error);
                    None
                }
            }
        }
        None => None,
    };

    // Truncate stderr for debug log: filter BEFORE sanitizing so URL regexes
    // only run on the handful of retained lines rather than all verbose output.
    let diagnostics_output = {
        let relevant: String = stderr
            .lines()
            .filter(|raw| {
                let l = strip_ffmpeg_log_prefix(raw);
                l.contains("Stream #")
                    || l.contains("Duration:")
                    || l.contains("Input #")
                    || l.contains("Statistics:")
                    || l.contains("Error")
            })
            .take(30)
            .map(sanitize_ffmpeg_stderr_line)
            .collect::<Vec<_>>()
            .join("\n");
        if relevant.len() > MAX_FFPROBE_OUTPUT_CHARS {
            relevant.chars().take(MAX_FFPROBE_OUTPUT_CHARS).collect()
        } else {
            relevant
        }
    };

    Ok(CombinedDiagnostics {
        track_presence,
        video_info,
        audio_info,
        format_bitrate_kbps,
        screenshot_path: validated_screenshot,
        screenshot_error_reason,
        sample_clip,
        profiled_bitrate_kbps,
        bitrate_aborted_early,
        frozen_video,
        diagnostics_output,
        input_error_reason,
    })
}

/// FFmpeg separates live status updates with carriage returns. Metadata can
/// also contain `time=`, so only read the field from video or audio stats.
fn parse_ffmpeg_progress_secs(stderr: &str) -> Option<f64> {
    stderr
        .split(['\r', '\n'])
        .filter(|line| {
            line.starts_with("frame=") || line.starts_with("size=") || line.starts_with("Lsize=")
        })
        .filter_map(|line| {
            let (_, progress) = line.split_once(" time=")?;
            let (time, stats) = progress.split_once(" bitrate=")?;
            stats.split_once(" speed=")?;
            parse_hms_duration_secs(time.trim())
        })
        .filter(|secs| *secs >= 0.0)
        .reduce(f64::max)
}

fn parse_hms_duration_secs(token: &str) -> Option<f64> {
    if token.starts_with('-') {
        return None;
    }
    let mut parts = token.split(':');
    let hours: f64 = parts.next()?.parse().ok()?;
    let mins: f64 = parts.next()?.parse().ok()?;
    let secs: f64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !hours.is_finite() || !mins.is_finite() || !secs.is_finite() {
        return None;
    }
    Some(hours * 3600.0 + mins * 60.0 + secs)
}

/// Verify that combined diagnostics actually finished its profiling window
/// instead of exiting early due to a screenshot/sample-clip error or a short
/// finite stream ending before an extended sample-clip window elapsed.
fn profiling_completed_in_combined(
    stderr: &str,
    sample_secs: u64,
    read_secs: u64,
    timed_out: bool,
    exit_code: Option<i32>,
    has_artifact_output: bool,
) -> bool {
    // A timeout measures wall time, not media time. Even a stalled input
    // can print byte statistics when ffmpeg shuts down.
    if !timed_out && (!has_artifact_output || (exit_code == Some(0) && read_secs <= sample_secs)) {
        return true;
    }
    profiling_window_elapsed(stderr, read_secs)
}

fn profiling_window_elapsed(stderr: &str, read_secs: u64) -> bool {
    let min_expected = (read_secs as f64 - 0.5).max(1.0);
    parse_ffmpeg_progress_secs(stderr).is_some_and(|secs| secs >= min_expected)
}

/// Check if `word` appears in `haystack` as a standalone word (surrounded by
/// non-alphanumeric characters or string boundaries).
fn contains_word(haystack: &str, word: &str) -> bool {
    let h = haystack.as_bytes();
    let w = word.as_bytes();
    if w.is_empty() || h.len() < w.len() {
        return false;
    }
    for start in 0..=h.len() - w.len() {
        if &h[start..start + w.len()] != w {
            continue;
        }
        let before_ok = start == 0 || !h[start - 1].is_ascii_alphanumeric();
        let after_ok = start + w.len() == h.len() || !h[start + w.len()].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// Normalize Unicode superscript/subscript characters to ASCII equivalents.
///
/// Some IPTV providers use Unicode superscript characters in channel or group
/// names, e.g. "ᵁᴴᴰ ³⁸⁴⁰ᴾ" instead of "UHD 3840P". This normalizes those
/// characters so label-matching logic can detect quality tags reliably.
fn normalize_superscript(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            // Superscript digits
            '\u{2070}' => '0',
            '\u{00B9}' => '1',
            '\u{00B2}' => '2',
            '\u{00B3}' => '3',
            '\u{2074}' => '4',
            '\u{2075}' => '5',
            '\u{2076}' => '6',
            '\u{2077}' => '7',
            '\u{2078}' => '8',
            '\u{2079}' => '9',
            // Subscript digits
            '\u{2080}' => '0',
            '\u{2081}' => '1',
            '\u{2082}' => '2',
            '\u{2083}' => '3',
            '\u{2084}' => '4',
            '\u{2085}' => '5',
            '\u{2086}' => '6',
            '\u{2087}' => '7',
            '\u{2088}' => '8',
            '\u{2089}' => '9',
            // Modifier/superscript letters (Latin small capitals & modifiers)
            '\u{1D2C}' => 'A',
            '\u{1D2E}' => 'B',
            '\u{1D30}' => 'D',
            '\u{1D31}' => 'E',
            '\u{1D33}' => 'G',
            '\u{1D34}' => 'H',
            '\u{1D35}' => 'I',
            '\u{1D36}' => 'J',
            '\u{1D37}' => 'K',
            '\u{1D38}' => 'L',
            '\u{1D39}' => 'M',
            '\u{1D3A}' => 'N',
            '\u{1D3C}' => 'O',
            '\u{1D3E}' => 'P',
            '\u{1D3F}' => 'R',
            '\u{1D40}' => 'T',
            '\u{1D41}' => 'U',
            '\u{1D42}' => 'W',
            '\u{02B8}' => 'y',
            other => other,
        })
        .collect()
}

/// Check label mismatch between channel name and actual resolution.
/// Leading number of a "4500 kbps" style bitrate string.
pub(crate) fn parse_kbps(value: Option<&str>) -> Option<f64> {
    let number = value?
        .trim()
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .next()?;
    number.parse::<f64>().ok().filter(|kbps| *kbps > 0.0)
}

pub fn check_label_mismatch(channel_name: &str, resolution: &str) -> Vec<String> {
    let name_lower = normalize_superscript(channel_name).to_lowercase();
    let mut mismatches = Vec::new();

    if name_lower.contains("4k") || name_lower.contains("uhd") {
        if resolution != "4K" {
            mismatches.push(format!("Expected 4K, got {}", resolution));
        }
    } else if name_lower.contains("1080p") || name_lower.contains("fhd") {
        if resolution != "1080p" {
            mismatches.push(format!("Expected 1080p, got {}", resolution));
        }
    } else if contains_word(&name_lower, "hd") {
        if resolution != "1080p" && resolution != "720p" {
            mismatches.push(format!("Expected 720p or 1080p, got {}", resolution));
        }
    } else if resolution == "4K" {
        mismatches.push("4K channel not labeled as such".to_string());
    }

    mismatches
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::path::Path;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{
        MAX_SCREENSHOT_STEM_LEN, ScreenshotFormat, TARGET_TRIPLE, append_screenshot_output_args,
        binary_candidate_names, build_screenshot_file_name, check_label_mismatch, contains_word,
        format_ffmpeg_exit_reason, normalize_superscript, parse_bytes_read, parse_ffmpeg_stderr,
        parse_ffprobe_fps, parse_frozen_video, parse_probe_snapshot, parse_stream_track_presence,
        proxy_upstream_source_url, resolution_label, resolve_binary_from_dir,
        sanitize_ffmpeg_stderr_line, sanitize_screenshot_stem, screenshot_header_is_valid,
        should_retry_screenshot_as_png, should_route_tool_through_stream_proxy,
        should_route_tool_through_stream_proxy_with_hint, stderr_excerpt,
        unique_screenshot_output_path, validate_captured_screenshot,
    };
    #[cfg(unix)]
    use super::{
        SampleClipFormat, capture_sample_clip_using_binary,
        capture_screenshot_with_format_using_binary, is_output_name_for_stem,
        run_combined_diagnostics_using_binary,
    };
    #[cfg(unix)]
    use crate::error::AppError;
    #[cfg(unix)]
    use tokio_util::sync::CancellationToken;

    fn temp_dir(prefix: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("{prefix}-{unique}"));
        std::fs::create_dir_all(&path).expect("temp dir should be creatable");
        path
    }

    #[cfg(unix)]
    /// Write an executable test script without this process ever holding a
    /// write handle on it. Tests run in parallel, and a child forked by
    /// another thread inherits open fds until it execs; executing a file
    /// still open for writing there fails with ETXTBSY ("Text file busy"),
    /// which surfaced as a flaky ffmpeg-unavailable error. `install` writes
    /// the final file in its own short-lived process instead.
    fn write_executable_script(dir: &Path, name: &str, body: &str) -> String {
        let path = dir.join(name);
        let staging = dir.join(format!(".{name}.staging"));
        std::fs::write(&staging, body).expect("script should be writable");
        let status = std::process::Command::new("install")
            .arg("-m")
            .arg("755")
            .arg(&staging)
            .arg(&path)
            .status()
            .expect("install should run");
        assert!(status.success(), "install should copy the script");
        std::fs::remove_file(&staging).expect("staging script should be removable");

        path.to_string_lossy().to_string()
    }

    #[cfg(unix)]
    fn screenshot_fixture_bytes(format: ScreenshotFormat) -> &'static str {
        match format {
            ScreenshotFormat::Png => "\\211PNG\\r\\n\\032\\n\\000\\000\\000\\rIHDR",
            ScreenshotFormat::Webp => "RIFF\\000\\000\\000\\000WEBP",
        }
    }

    #[test]
    fn parse_fractional_fps() {
        assert_eq!(parse_ffprobe_fps("30000/1001"), Some(30));
        assert_eq!(parse_ffprobe_fps("24000/1001"), Some(24));
    }

    #[test]
    fn parse_decimal_fps() {
        assert_eq!(parse_ffprobe_fps("29.97"), Some(30));
        assert_eq!(parse_ffprobe_fps(""), None);
    }

    #[test]
    fn map_resolution_labels() {
        assert_eq!(resolution_label(Some(3840), Some(2160)), "4K");
        assert_eq!(resolution_label(Some(1920), Some(1080)), "1080p");
        assert_eq!(resolution_label(Some(1280), Some(720)), "720p");
        assert_eq!(resolution_label(Some(854), Some(480)), "SD");
    }

    #[test]
    fn sanitize_screenshot_filename_reserved_chars() {
        assert_eq!(
            sanitize_screenshot_stem("News: / \"Global\" * HD?"),
            "News-Global-HD"
        );
        assert_eq!(sanitize_screenshot_stem("CON"), "CON-channel");
        assert_eq!(sanitize_screenshot_stem("   ...   "), "channel");
    }

    #[test]
    fn screenshot_filename_max_length() {
        let input = "a".repeat(MAX_SCREENSHOT_STEM_LEN + 40);
        let output = sanitize_screenshot_stem(&input);
        assert!(output.chars().count() <= MAX_SCREENSHOT_STEM_LEN);
    }

    #[test]
    fn screenshot_name_builder_uses_index_prefix() {
        assert_eq!(
            build_screenshot_file_name(0, "Sports/News: HD"),
            "1-Sports-News-HD"
        );
    }

    #[test]
    fn unique_path_adds_suffix_when_base_exists() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time should be monotonic")
            .as_nanos();
        let test_dir = std::env::temp_dir().join(format!("iptv-checker-sanitize-{unique}"));
        std::fs::create_dir_all(&test_dir).expect("temp dir should be creatable");

        let existing = test_dir.join("1-Channel.webp");
        std::fs::write(&existing, b"old").expect("fixture file should be writable");

        let output = unique_screenshot_output_path(&test_dir, "1-Channel", "webp");
        assert_eq!(
            output.file_name().and_then(|n| n.to_str()),
            Some("1-Channel-2.webp")
        );

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[test]
    fn resolve_binary_from_dir_prefers_target_specific_name() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time should be monotonic")
            .as_nanos();
        let test_dir = std::env::temp_dir().join(format!("iptv-checker-binary-resolve-{unique}"));
        std::fs::create_dir_all(&test_dir).expect("temp dir should be creatable");

        let candidates = binary_candidate_names("ffmpeg", "");
        let generic = test_dir.join("ffmpeg");
        let target_specific = test_dir.join(format!("ffmpeg-{TARGET_TRIPLE}"));
        std::fs::write(&generic, b"generic").expect("generic binary should be writable");
        std::fs::write(&target_specific, b"target").expect("target binary should be writable");

        let resolved = resolve_binary_from_dir(&test_dir, &candidates);
        assert_eq!(
            resolved.as_deref(),
            Some(target_specific.to_string_lossy().as_ref())
        );

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[test]
    fn screenshot_header_validation_matches_format() {
        let png_header = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13];
        let webp_header = [b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'E', b'B', b'P'];
        assert!(screenshot_header_is_valid(
            ScreenshotFormat::Png,
            &png_header
        ));
        assert!(screenshot_header_is_valid(
            ScreenshotFormat::Webp,
            &webp_header
        ));
        assert!(!screenshot_header_is_valid(
            ScreenshotFormat::Webp,
            &png_header
        ));
    }

    #[test]
    fn screenshot_output_args_force_png_to_8_bit_rgb() {
        let mut args = Vec::new();
        append_screenshot_output_args(&mut args, ScreenshotFormat::Png, "/tmp/frame.png");

        assert!(args.windows(2).any(|pair| pair == ["-update", "1"]));
        assert!(args.windows(2).any(|pair| pair == ["-pix_fmt", "rgb24"]));
        assert!(!args.contains(&"libwebp"));
        assert_eq!(args.last(), Some(&"/tmp/frame.png"));
    }

    #[test]
    fn screenshot_output_args_keep_webp_encoder_settings() {
        let mut args = Vec::new();
        append_screenshot_output_args(&mut args, ScreenshotFormat::Webp, "/tmp/frame.webp");

        assert!(args.windows(2).any(|pair| pair == ["-update", "1"]));
        assert!(args.windows(2).any(|pair| pair == ["-c:v", "libwebp"]));
        assert!(args.windows(2).any(|pair| pair == ["-pix_fmt", "yuv420p"]));
        assert_eq!(args.last(), Some(&"/tmp/frame.webp"));
    }

    #[test]
    fn validate_captured_screenshot_rejects_invalid_header() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time should be monotonic")
            .as_nanos();
        let test_dir =
            std::env::temp_dir().join(format!("iptv-checker-screenshot-validate-{unique}"));
        std::fs::create_dir_all(&test_dir).expect("temp dir should be creatable");

        let invalid_path = test_dir.join("invalid.webp");
        std::fs::write(&invalid_path, b"not-a-real-image")
            .expect("fixture file should be writable");

        let error = validate_captured_screenshot(&invalid_path, ScreenshotFormat::Webp)
            .expect_err("invalid header should be rejected");
        assert!(error.contains("invalid"));

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capture_screenshot_accepts_valid_output_from_nonzero_exit() {
        for format in [ScreenshotFormat::Png, ScreenshotFormat::Webp] {
            let test_dir = temp_dir("iptv-checker-screenshot-success");
            let output_dir = test_dir.to_string_lossy().to_string();
            let binary_path = write_executable_script(
                &test_dir,
                "fake-ffmpeg.sh",
                &format!(
                    "#!/bin/sh\nout=\"\"\nfor arg in \"$@\"; do\n  out=\"$arg\"\ndone\nprintf '{}' > \"$out\"\nprintf '%s\\n' 'simulated ffmpeg failure' >&2\nexit 1\n",
                    screenshot_fixture_bytes(format)
                ),
            );

            let captured = capture_screenshot_with_format_using_binary(
                binary_path,
                "https://example.com/live.m3u8",
                &output_dir,
                "channel",
                "UnitTest",
                format,
                &CancellationToken::new(),
                false,
            )
            .await
            .expect("valid screenshot should be accepted despite non-zero exit");

            let captured_path = PathBuf::from(&captured);
            assert!(captured_path.exists());
            validate_captured_screenshot(&captured_path, format)
                .expect("captured file should remain valid");

            std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capture_screenshot_fails_when_nonzero_exit_produces_no_file() {
        let test_dir = temp_dir("iptv-checker-screenshot-missing");
        let output_dir = test_dir.to_string_lossy().to_string();
        let binary_path = write_executable_script(
            &test_dir,
            "fake-ffmpeg.sh",
            "#!/bin/sh\nprintf '%s\\n' 'simulated ffmpeg failure' >&2\nexit 1\n",
        );

        let error = capture_screenshot_with_format_using_binary(
            binary_path,
            "https://example.com/live.m3u8",
            &output_dir,
            "channel",
            "UnitTest",
            ScreenshotFormat::Png,
            &CancellationToken::new(),
            true,
        )
        .await
        .expect_err("missing output should fail");

        match error {
            AppError::Other(message) => {
                assert!(message.contains("ffmpeg exited with 1"));
            }
            other => panic!("unexpected error: {other:?}"),
        }

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn playback_capture_never_writes_or_removes_a_concurrent_canvas_image() {
        for valid_output in [false, true] {
            let dir = temp_dir("iptv-playback-concurrent");
            let binary = write_executable_script(
                &dir,
                "fake-ffmpeg.sh",
                &format!(
                    "#!/bin/sh\nfor arg in \"$@\"; do out=\"$arg\"; done\nprintf 'canvas frame' > \"$(dirname \"$out\")/channel.png\"\nprintf '{}' > \"$out\"\n",
                    if valid_output {
                        screenshot_fixture_bytes(ScreenshotFormat::Png)
                    } else {
                        "partial image"
                    },
                ),
            );
            let result = capture_screenshot_with_format_using_binary(
                binary,
                "https://example.com/live.m3u8",
                &dir.to_string_lossy(),
                "channel",
                "UnitTest",
                ScreenshotFormat::Png,
                &CancellationToken::new(),
                true,
            )
            .await;
            assert_eq!(
                std::fs::read(dir.join("channel.png")).unwrap(),
                b"canvas frame"
            );
            if valid_output {
                let output = PathBuf::from(result.unwrap());
                assert_ne!(output, dir.join("channel.png"));
                validate_captured_screenshot(&output, ScreenshotFormat::Png).unwrap();
            } else {
                assert!(result.is_err());
                assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    /// Fake ffmpeg that writes fixture media to every output argument (not
    /// `-i` inputs) and logs its arguments next to itself. `mp4_behavior`
    /// is shell run for `.mp4` outputs.
    #[cfg(unix)]
    fn write_fake_media_ffmpeg(dir: &Path, mp4_behavior: &str) -> String {
        write_executable_script(
            dir,
            "fake-ffmpeg.sh",
            &format!(
                r#"#!/bin/sh
echo "$@" >> "$0.args"
prev=""
for arg in "$@"; do
  if [ "$prev" != "-i" ]; then
    case "$arg" in
      *.ts) {{ printf 'G'; head -c 9000 /dev/zero; }} > "$arg" ;;
      *.mp4) {mp4_behavior} ;;
      *.webp) printf 'RIFF\000\000\000\000WEBP' > "$arg" ;;
      *.png) printf '\211PNG\r\n\032\n\000\000\000\rIHDR' > "$arg" ;;
    esac
  fi
  prev="$arg"
done
printf '%s\n' '  Stream #0:0: Video: h264, yuv420p, 1920x1080, 25 fps' >&2
exit 0
"#
            ),
        )
    }

    #[cfg(unix)]
    const MP4_REMUX_OK: &str =
        r#"{ printf '\000\000\000\030ftypisom'; head -c 9000 /dev/zero; } > "$arg""#;

    #[cfg(unix)]
    #[test]
    fn output_names_match_their_stem_including_long_suffixed_names() {
        let long = "a".repeat(MAX_SCREENSHOT_STEM_LEN + 10);
        let dir = temp_dir("iptv-checker-output-names");
        let first = unique_screenshot_output_path(&dir, &long, "mp4");
        std::fs::write(&first, b"x").expect("fixture");
        let second = unique_screenshot_output_path(&dir, &long, "mp4");
        let stem_of = |path: &Path| path.file_stem().unwrap().to_string_lossy().to_string();

        assert!(is_output_name_for_stem(&stem_of(&first), &long));
        assert!(is_output_name_for_stem(&stem_of(&second), &long));
        assert!(is_output_name_for_stem("3-News-2", "3-News"));
        assert!(!is_output_name_for_stem("3-News-HD", "3-News"));
        assert!(!is_output_name_for_stem("30-News", "3-News"));
        std::fs::remove_dir_all(&dir).expect("fixture cleanup");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sample_clip_capture_prefers_mp4_remux() {
        let test_dir = temp_dir("iptv-checker-clip-mp4");
        let binary = write_fake_media_ffmpeg(&test_dir, MP4_REMUX_OK);

        let clip = capture_sample_clip_using_binary(
            binary.clone(),
            "https://example.com/live.m3u8",
            &test_dir.to_string_lossy(),
            "1-Channel",
            "UnitTest",
            7,
            &CancellationToken::new(),
        )
        .await
        .expect("clip should be captured");

        assert_eq!(clip.format, SampleClipFormat::Mp4);
        assert!(clip.path.ends_with("1-Channel.mp4"));
        assert!(
            !test_dir.join("1-Channel.ts").exists(),
            "raw capture is replaced"
        );
        let args = std::fs::read_to_string(format!("{binary}.args")).expect("args logged");
        assert!(args.contains("-probesize 15000000 -i"));
        assert!(args.contains("-sn -dn -c copy -t 7 -f mpegts"));
        assert!(args.contains("-map 0 -c copy -movflags +faststart -f mp4"));

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sample_clip_capture_keeps_ts_when_remux_fails() {
        let test_dir = temp_dir("iptv-checker-clip-ts");
        let binary = write_fake_media_ffmpeg(&test_dir, "exit 1");

        let clip = capture_sample_clip_using_binary(
            binary,
            "https://example.com/live.ts",
            &test_dir.to_string_lossy(),
            "1-Channel",
            "UnitTest",
            5,
            &CancellationToken::new(),
        )
        .await
        .expect("raw clip should be kept");

        assert_eq!(clip.format, SampleClipFormat::Ts);
        assert!(PathBuf::from(&clip.path).exists());
        assert!(!test_dir.join("1-Channel.mp4").exists());

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn sample_clip_keeps_ts_when_mp4_reservation_fails() {
        let dir = temp_dir("iptv-checker-clip-reserve-error");
        // Exercise Linux's 255-byte NAME_MAX below the 120-character stem cap.
        // Character-count filesystems need not reject the longer extension.
        let stem = "界".repeat(84);
        let reserved = super::reserve_unique_output_path(&dir, &stem, "ts").unwrap();
        let ts_path = reserved.path().to_path_buf();
        let mut media = vec![0; 9001];
        media[0] = b'G';
        std::fs::write(&ts_path, &media).unwrap();
        let binary = write_fake_media_ffmpeg(&dir, MP4_REMUX_OK);

        let clip = super::finalize_sample_clip(binary.clone(), reserved, &CancellationToken::new())
            .await
            .unwrap();

        assert_eq!(clip.format, SampleClipFormat::Ts);
        assert_eq!(Path::new(&clip.path), ts_path);
        assert_eq!(std::fs::read(&ts_path).unwrap(), media);
        assert!(
            !Path::new(&format!("{binary}.args")).exists(),
            "unreserved MP4 is never passed to ffmpeg"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn webp_reservation_failure_allows_fresh_png_capture() {
        let dir = temp_dir("iptv-checker-webp-reserve-error");
        let stem = format!("{}aa", "界".repeat(83));
        let binary = write_fake_media_ffmpeg(&dir, MP4_REMUX_OK);
        let cancel = CancellationToken::new();
        let error = capture_screenshot_with_format_using_binary(
            binary.clone(),
            "https://example.com/live.ts",
            &dir.to_string_lossy(),
            &stem,
            "UnitTest",
            ScreenshotFormat::Webp,
            &cancel,
            false,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(error, AppError::Other(ref reason) if should_retry_screenshot_as_png(Some(reason))),
            "reservation errors must reach the standalone PNG fallback"
        );
        assert!(!Path::new(&format!("{binary}.args")).exists());

        let png = capture_screenshot_with_format_using_binary(
            binary.clone(),
            "https://example.com/live.ts",
            &dir.to_string_lossy(),
            &stem,
            "UnitTest",
            ScreenshotFormat::Png,
            &cancel,
            false,
        )
        .await
        .unwrap();
        validate_captured_screenshot(Path::new(&png), ScreenshotFormat::Png).unwrap();
        let args = std::fs::read_to_string(format!("{binary}.args")).unwrap();
        assert!(args.contains(&png));
        assert!(!args.contains(".webp"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_reservations_never_reach_capture_output_arguments() {
        let dir = temp_dir("iptv-checker-reserve-failure");
        let blocked_dir = dir.join("existing-capture");
        std::fs::write(&blocked_dir, b"previous capture").unwrap();
        let output_dir = blocked_dir.to_string_lossy();
        let binary = write_fake_media_ffmpeg(&dir, MP4_REMUX_OK);
        let cancel = CancellationToken::new();
        assert!(super::reserve_unique_output_path(&blocked_dir, "channel", "webp").is_err());
        assert!(
            capture_screenshot_with_format_using_binary(
                binary.clone(),
                "https://example.com/live.ts",
                &output_dir,
                "channel",
                "UnitTest",
                ScreenshotFormat::Webp,
                &cancel,
                false,
            )
            .await
            .is_err()
        );
        assert!(
            capture_sample_clip_using_binary(
                binary.clone(),
                "https://example.com/live.ts",
                &output_dir,
                "channel",
                "UnitTest",
                5,
                &cancel,
            )
            .await
            .is_err()
        );
        assert!(!Path::new(&format!("{binary}.args")).exists());

        let diag = run_combined_diagnostics_using_binary(
            binary.clone(),
            "https://example.com/live.ts",
            "UnitTest",
            &output_dir,
            "channel",
            ScreenshotFormat::Webp,
            true,
            Some(5),
            false,
            15.0,
            &cancel,
        )
        .await
        .unwrap();
        let args = std::fs::read_to_string(format!("{binary}.args")).unwrap();
        assert!(
            !args.contains(output_dir.as_ref()),
            "failed paths never become outputs"
        );
        assert!(args.contains("-frames:v 1 -f null -"));
        assert!(diag.track_presence.has_video, "metadata remains available");
        assert!(diag.sample_clip.is_none());
        assert!(diag.screenshot_path.is_none());
        assert!(
            diag.screenshot_error_reason
                .unwrap()
                .contains("reserve screenshot")
        );
        assert_eq!(std::fs::read(&blocked_dir).unwrap(), b"previous capture");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sample_clip_capture_reports_ffmpeg_failure_without_media() {
        let test_dir = temp_dir("iptv-checker-clip-empty");
        let binary = write_executable_script(
            &test_dir,
            "fake-ffmpeg.sh",
            "#!/bin/sh\nfor arg in \"$@\"; do out=\"$arg\"; done\nprintf 'G' > \"$out\"\nprintf '%s\\n' 'simulated ffmpeg failure' >&2\nexit 1\n",
        );

        let error = capture_sample_clip_using_binary(
            binary,
            "https://example.com/live.ts",
            &test_dir.to_string_lossy(),
            "1-Channel",
            "UnitTest",
            5,
            &CancellationToken::new(),
        )
        .await
        .expect_err("a capture without media should fail");

        assert!(error.to_string().contains("ffmpeg exited with 1"));
        assert!(
            !test_dir.join("1-Channel.ts").exists(),
            "empty capture is removed"
        );

        std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn combined_diagnostics_records_clip_only_when_requested() {
        for clip_secs in [None, Some(5)] {
            let test_dir = temp_dir("iptv-checker-combined-clip");
            let binary = write_fake_media_ffmpeg(&test_dir, MP4_REMUX_OK);

            let diag = run_combined_diagnostics_using_binary(
                binary.clone(),
                "https://example.com/live.ts",
                "UnitTest",
                &test_dir.to_string_lossy(),
                "1-Channel",
                ScreenshotFormat::Webp,
                true,
                clip_secs,
                false,
                15.0,
                &CancellationToken::new(),
            )
            .await
            .expect("diagnostics should run");

            let args = std::fs::read_to_string(format!("{binary}.args")).expect("args logged");
            assert_eq!(
                args.lines().count(),
                if clip_secs.is_some() { 2 } else { 1 },
                "only the local remux may add an ffmpeg run"
            );
            assert!(diag.track_presence.has_video);
            assert!(diag.screenshot_path.is_some());
            match clip_secs {
                None => {
                    assert!(!args.contains("mpegts"));
                    assert!(
                        !args.contains("-probesize"),
                        "default scans keep ffmpeg's probe"
                    );
                    assert_eq!(diag.sample_clip, None);
                }
                Some(_) => {
                    let clip = diag.sample_clip.expect("clip should be recorded");
                    assert_eq!(clip.format, SampleClipFormat::Mp4);
                }
            }

            std::fs::remove_dir_all(&test_dir).expect("temp dir should be removable");
        }
    }

    #[test]
    fn parse_stream_track_presence_detects_audio_only_streams() {
        let output = r#"{"streams":[{"codec_type":"audio"},{"codec_type":"data"}]}"#;
        let presence = parse_stream_track_presence(output).expect("track presence should parse");
        assert!(!presence.has_video);
        assert!(presence.has_audio);
    }

    #[test]
    fn parse_stream_track_presence_detects_mixed_streams() {
        let output = r#"{"streams":[{"codec_type":"video"},{"codec_type":"audio"}]}"#;
        let presence = parse_stream_track_presence(output).expect("track presence should parse");
        assert!(presence.has_video);
        assert!(presence.has_audio);
    }

    #[test]
    fn parse_probe_snapshot_extracts_video_audio_and_raw_output() {
        let output = r#"{
            "streams":[
                {"codec_type":"video","codec_name":"h264","width":1920,"height":1080,"r_frame_rate":"30000/1001"},
                {"codec_type":"audio","codec_name":"aac","bit_rate":"128000"}
            ]
        }"#;
        let snapshot = parse_probe_snapshot(output).expect("probe snapshot should parse");
        assert!(snapshot.track_presence.has_video);
        assert!(snapshot.track_presence.has_audio);
        let video = snapshot.video_info.expect("video info should exist");
        assert_eq!(video.codec, "H264");
        assert_eq!(video.width, Some(1920));
        assert_eq!(video.height, Some(1080));
        assert_eq!(video.fps, Some(30));
        assert_eq!(video.resolution, "1080p");
        assert_eq!(video.hdr_format, None);
        let audio = snapshot.audio_info.expect("audio info should exist");
        assert_eq!(audio.codec, "AAC");
        assert_eq!(audio.bitrate_kbps, Some(128));
        assert_eq!(audio.channel_layout, None);
        assert!(snapshot.ffprobe_output.contains("\"streams\""));
    }

    #[test]
    fn parse_probe_snapshot_prefers_highest_resolution_video() {
        let output = r#"{
            "streams":[
                {"codec_type":"video","codec_name":"h264","width":1280,"height":720,"r_frame_rate":"25"},
                {"codec_type":"video","codec_name":"hevc","width":3840,"height":2160,"r_frame_rate":"50"}
            ]
        }"#;
        let snapshot = parse_probe_snapshot(output).expect("probe snapshot should parse");
        let video = snapshot.video_info.expect("video info should exist");
        assert_eq!(video.codec, "HEVC");
        assert_eq!(video.resolution, "4K");
        assert_eq!(video.fps, Some(50));
        assert_eq!(video.hdr_format, None);
    }

    #[test]
    fn parse_probe_snapshot_detects_hdr_and_multichannel_audio() {
        let output = r#"{
            "streams":[
                {
                    "codec_type":"video",
                    "codec_name":"hevc",
                    "width":3840,
                    "height":2160,
                    "r_frame_rate":"50",
                    "pix_fmt":"yuv420p10le",
                    "color_space":"bt2020nc",
                    "color_primaries":"bt2020",
                    "color_transfer":"smpte2084"
                },
                {
                    "codec_type":"audio",
                    "codec_name":"eac3",
                    "bit_rate":"384000",
                    "channel_layout":"5.1(side)",
                    "channels":6
                }
            ]
        }"#;

        let snapshot = parse_probe_snapshot(output).expect("probe snapshot should parse");
        let video = snapshot.video_info.expect("video info should exist");
        assert_eq!(video.hdr_format.as_deref(), Some("HDR10"));

        let audio = snapshot.audio_info.expect("audio info should exist");
        assert_eq!(audio.codec, "EAC3");
        assert_eq!(audio.channel_layout.as_deref(), Some("5.1"));
    }

    #[test]
    fn parse_probe_snapshot_detects_dolby_vision_side_data() {
        let output = r#"{
            "streams":[
                {
                    "codec_type":"video",
                    "codec_name":"hevc",
                    "width":3840,
                    "height":2160,
                    "r_frame_rate":"24",
                    "pix_fmt":"yuv420p10le",
                    "side_data_list":[
                        {"side_data_type":"DOVI configuration record"}
                    ]
                }
            ]
        }"#;

        let snapshot = parse_probe_snapshot(output).expect("probe snapshot should parse");
        let video = snapshot.video_info.expect("video info should exist");
        assert_eq!(video.hdr_format.as_deref(), Some("Dolby Vision"));
    }

    #[test]
    fn contains_word_matches_standalone() {
        // Note: contains_word is case-sensitive; check_label_mismatch lowercases first
        assert!(contains_word("sports hd", "hd"));
        assert!(contains_word("hd channel", "hd"));
        assert!(contains_word("[hd]", "hd"));
        assert!(contains_word("(hd)", "hd"));
        assert!(contains_word("sports|hd", "hd"));
        assert!(contains_word("hd", "hd"));
    }

    #[test]
    fn contains_word_rejects_substrings() {
        assert!(!contains_word("ahmad tv", "hd"));
        assert!(!contains_word("shahd channel", "hd"));
        assert!(!contains_word("shadow tv", "hd"));
        assert!(!contains_word("fahd news", "hd"));
    }

    #[test]
    fn label_mismatch_hd_word_boundary() {
        // "HD" as a standalone word is checked against the resolution: 1080p
        // matches the label, 480p contradicts it.
        assert!(check_label_mismatch("Sports HD", "1080p").is_empty());
        assert!(check_label_mismatch("Sports HD", "480p").len() == 1);

        // "hd" as part of a name should NOT trigger mismatch
        assert!(check_label_mismatch("Ahmad TV", "480p").is_empty());
        assert!(check_label_mismatch("Shahd Channel", "480p").is_empty());
    }

    #[test]
    fn normalize_superscript_digits_and_letters() {
        assert_eq!(normalize_superscript("⁴ᴷ"), "4K");
        assert_eq!(normalize_superscript("ᵁᴴᴰ"), "UHD");
        assert_eq!(normalize_superscript("³⁸⁴⁰ᴾ"), "3840P");
        assert_eq!(normalize_superscript("¹⁰⁸⁰ᴾ"), "1080P");
        assert_eq!(normalize_superscript("ᴰᴼᴸᴮʸ ᴬᵁᴰᴵᴼ"), "DOLBy AUDIO");
        // Plain ASCII passes through unchanged
        assert_eq!(normalize_superscript("4K UHD"), "4K UHD");
    }

    #[test]
    fn label_mismatch_unicode_superscript_4k() {
        // "ᵁᴴᴰ ³⁸⁴⁰ᴾ" should be treated as 4K label
        assert!(check_label_mismatch("NO - Movie ᵁᴴᴰ ³⁸⁴⁰ᴾ", "4K").is_empty());
        assert!(!check_label_mismatch("NO - Movie ᵁᴴᴰ ³⁸⁴⁰ᴾ", "1080p").is_empty());

        // "⁴ᴷ" alone should also match
        assert!(check_label_mismatch("Channel ⁴ᴷ", "4K").is_empty());
        assert!(!check_label_mismatch("Channel ⁴ᴷ", "720p").is_empty());
    }

    #[test]
    fn parse_ffmpeg_stderr_h264_mpegts() {
        let stderr = r#"
Input #0, mpegts, from 'http://example.com/stream':
  Duration: N/A, start: 28182.486000, bitrate: N/A
  Stream #0:0[0x100]: Video: h264 (High), yuv420p(tv, bt709, progressive, left), 1920x1080 [SAR 1:1 DAR 16:9], 50 fps, 50 tbr, 90k tbn
  Stream #0:1[0x101](und): Audio: aac (LC) ([15][0][0][0] / 0x000F), 48000 Hz, stereo, fltp, 127 kb/s
"#;
        let (presence, video, audio, fmt_br) = parse_ffmpeg_stderr(stderr);
        assert!(presence.has_video);
        assert!(presence.has_audio);

        let v = video.unwrap();
        assert_eq!(v.codec, "H264");
        assert_eq!(v.width, Some(1920));
        assert_eq!(v.height, Some(1080));
        assert_eq!(v.fps, Some(50));
        assert_eq!(v.resolution, "1080p");
        assert_eq!(v.hdr_format, None);

        let a = audio.unwrap();
        assert_eq!(a.codec, "AAC");
        assert_eq!(a.bitrate_kbps, Some(127));
        assert_eq!(a.channel_layout, Some("Stereo".to_string()));

        assert_eq!(fmt_br, None); // "bitrate: N/A"
    }

    #[test]
    fn parse_ffmpeg_stderr_hevc_with_format_bitrate() {
        let stderr = r#"
Input #0, hls, from 'http://example.com/stream.m3u8':
  Duration: N/A, start: 0.0, bitrate: 4500 kb/s
  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 3840x2160, 25 fps, 25 tbr, 90k tbn
  Stream #0:1: Audio: ac3, 48000 Hz, 5.1(side), fltp, 448 kb/s
"#;
        let (presence, video, audio, fmt_br) = parse_ffmpeg_stderr(stderr);
        assert!(presence.has_video);
        assert!(presence.has_audio);

        let v = video.unwrap();
        assert_eq!(v.codec, "HEVC");
        assert_eq!(v.width, Some(3840));
        assert_eq!(v.height, Some(2160));
        assert_eq!(v.fps, Some(25));
        assert_eq!(v.resolution, "4K");
        assert_eq!(v.hdr_format.as_deref(), Some("HDR10"));

        let a = audio.unwrap();
        assert_eq!(a.codec, "AC3");
        assert_eq!(a.bitrate_kbps, Some(448));
        assert_eq!(a.channel_layout.as_deref(), Some("5.1"));

        assert_eq!(fmt_br, Some(4500));
    }

    #[test]
    fn parse_ffmpeg_stderr_audio_only() {
        let stderr = r#"
Input #0, mp3, from 'http://example.com/radio':
  Duration: N/A, start: 0.0, bitrate: 128 kb/s
  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 128 kb/s
"#;
        let (presence, video, audio, fmt_br) = parse_ffmpeg_stderr(stderr);
        assert!(!presence.has_video);
        assert!(presence.has_audio);
        assert!(video.is_none());
        assert_eq!(audio.unwrap().codec, "MP3");
        assert_eq!(fmt_br, Some(128));
    }

    #[test]
    fn parse_ffmpeg_stderr_picks_highest_resolution() {
        let stderr = r#"
  Stream #0:0: Video: h264, yuv420p, 640x480, 25 fps, 25 tbr
  Stream #0:1: Video: h264, yuv420p, 1920x1080, 50 fps, 50 tbr
  Stream #0:2: Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s
"#;
        let (_, video, _, _) = parse_ffmpeg_stderr(stderr);
        let v = video.unwrap();
        assert_eq!(v.width, Some(1920));
        assert_eq!(v.height, Some(1080));
        assert_eq!(v.fps, Some(50));
    }

    #[test]
    fn parse_bytes_read_sums_statistics_lines() {
        let stderr = r#"
[https @ 0x1] Statistics: 1048576 bytes read, 0 seeks
[https @ 0x2] Statistics: 2097152 bytes read, 0 seeks
[https @ 0x3] Statistics: 524288 bytes read, 0 seeks
"#;
        // total = 3670016 bytes, 10 seconds => (3670016*8)/1000/10 = 2936 kbps
        assert_eq!(parse_bytes_read(stderr, 10), Some(2936));
    }

    #[test]
    fn parse_bytes_read_returns_none_when_no_data() {
        let stderr = "Error opening input: Server returned 5XX\n";
        assert_eq!(parse_bytes_read(stderr, 10), None);
    }

    #[test]
    fn parse_frozen_video_needs_a_freeze_still_open_at_the_end() {
        let start = "[Parsed_freezedetect_1 @ 0x1] lavfi.freezedetect.freeze_start: 0.0232\n";
        let end = "[Parsed_freezedetect_1 @ 0x1] lavfi.freezedetect.freeze_duration: 7.5\n\
                   [Parsed_freezedetect_1 @ 0x1] lavfi.freezedetect.freeze_end: 7.52\n";
        let stats = "[AVIOContext @ 0x2] Statistics: 507540 bytes read, 2 seeks\n";

        assert!(parse_frozen_video(&format!("{start}{stats}")));
        assert!(!parse_frozen_video(&format!("{start}{end}{stats}")));
        assert!(parse_frozen_video(&format!("{start}{end}{start}{stats}")));
        assert!(!parse_frozen_video(stats));
    }

    #[test]
    fn stderr_excerpt_prefers_actionable_tail_over_ffmpeg_banner() {
        let stderr = r#"
ffmpeg version 8.1-test
Copyright (c) 2000-2026 the FFmpeg developers
built with Apple clang version 14.0.0
configuration: --enable-something
[http @ 0x123] Error opening input files: Server returned 5XX Server Error reply
Exiting with exit code -1482175992
"#;

        assert_eq!(
            stderr_excerpt(stderr),
            "server rejected ffmpeg connection (HTTP 5XX)"
        );
    }

    #[test]
    fn sanitize_ffmpeg_stderr_line_redacts_stream_url_credentials() {
        assert_eq!(
            sanitize_ffmpeg_stderr_line(
                "[rtsp @ 0x123] Failed to open rtsp://alice:secret@example.com/live?token=value"
            ),
            "Failed to open rtsp://***@example.com/live?***"
        );
        assert_eq!(
            sanitize_ffmpeg_stderr_line(
                "[tls @ 0x123] Failed to open rtsps://alice:secret@example.com/live?token=value"
            ),
            "Failed to open rtsps://***@example.com/live?***"
        );
    }

    #[test]
    fn format_ffmpeg_exit_reason_returns_concise_stream_open_failure() {
        let stderr = r#"
ffmpeg version 8.1-test
[http @ 0x123] Error opening input files: Server returned 5XX Server Error reply
Exiting with exit code -1482175992
"#;

        assert_eq!(
            format_ffmpeg_exit_reason(Some(8), stderr),
            "server rejected ffmpeg connection (HTTP 5XX)"
        );
    }

    #[test]
    fn should_retry_screenshot_as_png_skips_stream_open_failures() {
        assert!(!should_retry_screenshot_as_png(Some(
            "server rejected ffmpeg connection (HTTP 5XX)"
        )));
        assert!(!should_retry_screenshot_as_png(Some(
            "timed out while opening stream"
        )));
        assert!(should_retry_screenshot_as_png(Some(
            "invalid screenshot output - output image header is invalid"
        )));
    }

    #[test]
    fn should_route_tool_through_stream_proxy_matches_direct_media_extensions() {
        assert!(should_route_tool_through_stream_proxy(
            "http://example.com/live/channel.ts"
        ));
        assert!(should_route_tool_through_stream_proxy(
            "https://example.com/video/file.mkv?token=abc"
        ));
        assert!(!should_route_tool_through_stream_proxy(
            "https://example.com/live/master.m3u8"
        ));
    }

    #[test]
    fn should_route_tool_through_stream_proxy_uses_original_url_hint_for_redirected_xtream_streams()
    {
        assert!(should_route_tool_through_stream_proxy_with_hint(
            "http://185.245.1.187/live/play/opaque-token/483974",
            Some("http://185.245.2.107/live/user/pass/483974.ts"),
        ));
        assert!(!should_route_tool_through_stream_proxy_with_hint(
            "https://example.com/live/master",
            Some("https://example.com/live/master.m3u8"),
        ));
    }

    #[test]
    fn proxy_upstream_source_url_prefers_original_media_url_hint_over_redirected_opaque_url() {
        assert_eq!(
            proxy_upstream_source_url(
                "http://185.245.1.187/live/play/opaque-token/483974",
                Some("http://185.245.2.107/live/user/pass/483974.ts"),
            ),
            "http://185.245.2.107/live/user/pass/483974.ts"
        );
        assert_eq!(
            proxy_upstream_source_url(
                "http://185.245.2.107/live/user/pass/483974.ts",
                Some("http://185.245.2.107/live/user/pass/483974.ts"),
            ),
            "http://185.245.2.107/live/user/pass/483974.ts"
        );
    }

    #[test]
    fn profiling_ignores_metadata_timestamps_when_playback_stalls() {
        let stderr = "    service_name    : Test time=00:01:00.00\n\
frame=  148 fps= 25 q=-0.0 Lsize=N/A time=00:00:05.92 bitrate=N/A speed=0.5x\r\
[AVIOContext] Statistics: 2000000 bytes read, 0 seeks\n";
        assert_eq!(super::parse_ffmpeg_progress_secs(stderr), Some(5.92));
        assert!(!super::profiling_window_elapsed(stderr, 10));
        assert!(!super::profiling_completed_in_combined(
            stderr, 10, 10, true, None, true,
        ));
        assert!(super::profiling_window_elapsed(
            "size=N/A time=00:00:05.92 bitrate=N/A speed=1x\rsize=N/A time=00:00:10.00 bitrate=N/A speed=1x",
            10,
        ));
    }

    #[test]
    fn combined_profiling_rejects_early_artifact_abort_and_accepts_completed_samples() {
        // Audio-only stream where screenshot output fails immediately while AVIO
        // still reports startup bytes read.
        let aborted_stderr = "\
Input #0, mpegts, from 'http://example.invalid/radio.ts':
  Stream #0:0: Audio: mp2, 48000 Hz, stereo, 128 kb/s
[out#0/webp] Output file does not contain any stream
Error opening output files: Invalid argument
[AVIOContext] Statistics: 65536 bytes read, 0 seeks
";
        assert!(!super::profiling_completed_in_combined(
            aborted_stderr,
            10,
            10,
            false,
            Some(234),
            true,
        ));

        // Live stream that completed the 10s sample window before non-zero teardown.
        let completed_live_stderr = "\
frame=  250 fps= 25 q=-0.0 size=N/A time=00:00:10.00 bitrate=N/A speed=1.0x
[AVIOContext] Statistics: 5000000 bytes read, 0 seeks
";
        assert!(super::profiling_completed_in_combined(
            completed_live_stderr,
            10,
            10,
            false,
            Some(1),
            true,
        ));

        // Short finite stream with screenshot only (read_secs == sample_secs)
        // exiting cleanly matches standalone profile_bitrate and is accepted.
        assert!(super::profiling_completed_in_combined(
            "[AVIOContext] Statistics: 500000 bytes read, 0 seeks\n",
            3,
            3,
            false,
            Some(0),
            true,
        ));

        // Short 4s finite stream ending cleanly with exit code 0 when a 10s
        // sample clip stretched read_secs beyond sample_secs (3s) must NOT
        // divide 4s of bytes by 10s; it falls back to standalone profiling.
        let short_finite_stderr = "\
frame=  100 fps= 25 q=-0.0 size=N/A time=00:00:04.00 bitrate=N/A speed=1.0x
[AVIOContext] Statistics: 500000 bytes read, 0 seeks
";
        assert!(!super::profiling_completed_in_combined(
            short_finite_stderr,
            3,
            10,
            false,
            Some(0),
            true,
        ));

        // Complete 10s clip run with exit code 0 retains the combined result.
        assert!(super::profiling_completed_in_combined(
            completed_live_stderr,
            3,
            10,
            false,
            Some(0),
            true,
        ));

        // 3s bitrate profile combined with a 10s sample clip (read_secs = 10)
        // that aborts non-zero at 4s must NOT divide 4s of bytes by 10s.
        let aborted_clip_stderr = "\
frame=  100 fps= 25 q=-0.0 size=N/A time=00:00:04.00 bitrate=N/A speed=1.0x
[AVIOContext] Statistics: 2000000 bytes read, 0 seeks
";
        let sample_secs = 3u64;
        let sample_clip_secs: Option<u16> = Some(10);
        let read_secs = sample_secs.max(sample_clip_secs.map_or(0, u64::from));
        assert_eq!(read_secs, 10);
        assert!(!super::profiling_completed_in_combined(
            aborted_clip_stderr,
            sample_secs,
            read_secs,
            false,
            Some(1),
            true,
        ));
        assert!(!super::profiling_completed_in_combined(
            aborted_clip_stderr,
            sample_secs,
            read_secs,
            true,
            None,
            true,
        ));
        assert!(super::profiling_completed_in_combined(
            completed_live_stderr,
            sample_secs,
            read_secs,
            true,
            None,
            true,
        ));
    }

    #[test]
    fn reserve_unique_output_path_prevents_concurrent_collisions_and_cleans_unkept_files() {
        let dir = temp_dir("iptv-checker-reserve-output");
        let mut first = super::reserve_unique_output_path(&dir, "1-Channel", "webp").unwrap();
        let second = super::reserve_unique_output_path(&dir, "1-Channel", "webp").unwrap();

        assert_ne!(
            first.path(),
            second.path(),
            "second concurrent capture must reserve a distinct destination"
        );
        assert!(first.path().exists());
        assert!(second.path().exists());
        assert!(!first.has_written_output());

        std::fs::write(first.path(), b"RIFF1234WEBP").expect("write first capture");
        assert!(first.has_written_output());
        first.keep();

        let first_path = first.path().to_path_buf();
        let second_path = second.path().to_path_buf();
        drop(first);
        drop(second);

        assert!(first_path.exists(), "kept capture must remain on disk");
        assert!(
            !second_path.exists(),
            "unkept reservation placeholder must be cleaned up on drop"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
