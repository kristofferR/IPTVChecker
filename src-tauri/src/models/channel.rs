use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum ContentType {
    #[default]
    Live,
    Movie,
    Series,
}

/// Container of a captured sample clip. Clips are stream-copied, so MP4 is
/// only produced when the source packets remux cleanly; otherwise the raw
/// MPEG-TS capture is kept.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum SampleClipFormat {
    Mp4,
    Ts,
}

impl SampleClipFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Ts => "ts",
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Mp4 => "video/mp4",
            Self::Ts => "video/mp2t",
        }
    }
}

impl std::fmt::Display for ContentType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ContentType::Live => write!(f, "Live"),
            ContentType::Movie => write!(f, "Movie"),
            ContentType::Series => write!(f, "Series"),
        }
    }
}

fn contains_ascii_ci(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let nlen = needle_lower.len();
    if nlen == 0 {
        return true;
    }
    if haystack.len() < nlen {
        return false;
    }
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let end = haystack.len() - nlen + 1;
    let mut i = 0;
    while i < end {
        let b = haystack[i];
        if (b == first_lo || b == first_hi)
            && haystack[i + 1..i + nlen].eq_ignore_ascii_case(&needle_lower[1..])
        {
            return true;
        }
        i += 1;
    }
    false
}

/// Lookup table for bytes allowed in the fast-path URL path/query/fragment.
/// Rejects control/space (`<= 0x20`), non-ASCII (`>= 0x7F`), and characters
/// that WHATWG URL may normalize or percent-encode (`\`, `"`, `'`, `<`, `>`,
/// `` ` ``, `{`, `}`, `%`).
const FAST_URL_TAIL_ALLOWED: [bool; 256] = {
    let mut table = [false; 256];
    let mut b = 0x21usize;
    while b < 0x7F {
        table[b] = !matches!(
            b as u8,
            b'\\' | b'"' | b'\'' | b'<' | b'>' | b'`' | b'{' | b'}' | b'%'
        );
        b += 1;
    }
    table
};

fn is_valid_strict_ipv4(host: &[u8]) -> bool {
    let mut parts = 0usize;
    let mut octet = 0u32;
    let mut digits = 0usize;
    let mut leading_zero = false;
    for &b in host {
        if b == b'.' {
            if digits == 0 || octet > 255 {
                return false;
            }
            parts += 1;
            if parts >= 4 {
                return false;
            }
            octet = 0;
            digits = 0;
            leading_zero = false;
        } else if b.is_ascii_digit() {
            if digits == 0 && b == b'0' {
                leading_zero = true;
            } else if leading_zero {
                return false;
            }
            digits += 1;
            if digits > 3 {
                return false;
            }
            octet = octet * 10 + u32::from(b - b'0');
        } else {
            return false;
        }
    }
    parts == 3 && digits > 0 && octet <= 255
}

fn is_fast_valid_ascii_host(host: &[u8]) -> bool {
    if host.is_empty() || host[0] == b'.' {
        return false;
    }
    let mut prev_dot = false;
    let mut label_has_alpha = false;
    let mut prev_label_has_alpha = false;
    let mut all_digits_or_dots = true;

    for (i, &b) in host.iter().enumerate() {
        if b.is_ascii_alphabetic() {
            prev_dot = false;
            label_has_alpha = true;
            all_digits_or_dots = false;
            if (b == b'x' || b == b'X')
                && (i == 0 || host[i - 1] == b'.')
                && host.len() >= i + 4
                && host[i..i + 4].eq_ignore_ascii_case(b"xn--")
            {
                return false;
            }
        } else if b.is_ascii_digit() {
            // Defer `0x...`/`0X...` labels (WHATWG `ends_in_a_number` hex IPv4) to `Url::parse`.
            if b == b'0'
                && (i == 0 || host[i - 1] == b'.')
                && host.get(i + 1).is_some_and(|&n| n == b'x' || n == b'X')
            {
                return false;
            }
            prev_dot = false;
        } else if b == b'-' {
            prev_dot = false;
            all_digits_or_dots = false;
        } else if b == b'.' {
            if prev_dot {
                return false;
            }
            prev_dot = true;
            prev_label_has_alpha = label_has_alpha;
            label_has_alpha = false;
        } else {
            return false;
        }
    }

    let last_non_empty_has_alpha = if prev_dot {
        prev_label_has_alpha
    } else {
        label_has_alpha
    };
    if last_non_empty_has_alpha {
        return true;
    }
    all_digits_or_dots && is_valid_strict_ipv4(host)
}

#[inline]
fn parse_fast_http_authority(bytes: &[u8]) -> Option<usize> {
    let auth_start = if bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"http://") {
        7
    } else if bytes.len() >= 8 && bytes[..8].eq_ignore_ascii_case(b"https://") {
        8
    } else {
        return None;
    };

    let mut auth_end = auth_start;
    let mut colon_pos: Option<usize> = None;
    while auth_end < bytes.len() {
        let b = bytes[auth_end];
        if b == b'/' || b == b'?' || b == b'#' {
            break;
        }
        if b == b':' {
            if colon_pos.is_some() {
                return None;
            }
            colon_pos = Some(auth_end);
        }
        auth_end += 1;
    }

    let host = &bytes[auth_start..colon_pos.unwrap_or(auth_end)];
    if !is_fast_valid_ascii_host(host) {
        return None;
    }
    if let Some(colon) = colon_pos {
        let port_bytes = &bytes[colon + 1..auth_end];
        if port_bytes.is_empty() || port_bytes.len() > 5 {
            return None;
        }
        let mut port = 0u32;
        for &b in port_bytes {
            if !b.is_ascii_digit() {
                return None;
            }
            port = port * 10 + u32::from(b - b'0');
        }
        if port > u32::from(u16::MAX) {
            return None;
        }
    }
    Some(auth_end)
}

/// Fast zero-alloc `(path, query)` splitter for clean ASCII `http://` / `https://`
/// URLs. Returns `None` for anything that `url::Url::parse` could normalize,
/// reject, or percent-encode differently so the caller falls back to `Url::parse`.
pub(crate) fn fast_split_http_path_query(trimmed: &str) -> Option<(&[u8], Option<&[u8]>)> {
    let bytes = trimmed.as_bytes();
    let auth_end = parse_fast_http_authority(bytes)?;

    let mut path_end = bytes.len();
    let mut query_end = bytes.len();
    let mut in_query = false;
    let mut in_fragment = false;
    let mut prev_slash = false;
    for (i, &b) in bytes.iter().enumerate().skip(auth_end) {
        if !FAST_URL_TAIL_ALLOWED[usize::from(b)] {
            return None;
        }
        if !in_fragment {
            if b == b'#' {
                if !in_query {
                    path_end = i;
                }
                query_end = i;
                in_fragment = true;
            } else if !in_query && b == b'?' {
                path_end = i;
                in_query = true;
            } else if !in_query {
                if prev_slash && b == b'.' {
                    return None;
                }
                prev_slash = b == b'/';
            }
        }
    }

    let path = if auth_end < bytes.len() && bytes[auth_end] == b'/' {
        &bytes[auth_end..path_end]
    } else {
        b"/"
    };
    let query = if in_query {
        Some(&bytes[path_end + 1..query_end])
    } else {
        None
    };

    Some((path, query))
}

#[inline]
fn classify_extension(extension: &[u8]) -> Option<ContentType> {
    match extension.len() {
        2 if extension.eq_ignore_ascii_case(b"ts") => Some(ContentType::Live),
        3 if extension.eq_ignore_ascii_case(b"mp4")
            || extension.eq_ignore_ascii_case(b"mkv")
            || extension.eq_ignore_ascii_case(b"avi")
            || extension.eq_ignore_ascii_case(b"mov")
            || extension.eq_ignore_ascii_case(b"m4v")
            || extension.eq_ignore_ascii_case(b"wmv")
            || extension.eq_ignore_ascii_case(b"flv")
            || extension.eq_ignore_ascii_case(b"mpg") =>
        {
            Some(ContentType::Movie)
        }
        4 if extension.eq_ignore_ascii_case(b"m3u8") || extension.eq_ignore_ascii_case(b"m2ts") => {
            Some(ContentType::Live)
        }
        4 if extension.eq_ignore_ascii_case(b"webm") || extension.eq_ignore_ascii_case(b"mpeg") => {
            Some(ContentType::Movie)
        }
        6 if extension.eq_ignore_ascii_case(b"mpegts") => Some(ContentType::Live),
        _ => None,
    }
}

/// Single-pass fused validator + path/query classifier for clean ASCII HTTP(S) URLs.
fn fast_detect_http_url(trimmed: &str) -> Option<ContentType> {
    let bytes = trimmed.as_bytes();
    let auth_end = parse_fast_http_authority(bytes)?;

    let mut path_end = bytes.len();
    let mut query_end = bytes.len();
    let mut in_query = false;
    let mut in_fragment = false;
    let mut prev_slash = false;
    let mut has_series = false;
    let mut has_movie = false;
    let mut last_slash: Option<usize> = None;
    let mut last_dot_after_slash: Option<usize> = None;

    for (i, &b) in bytes.iter().enumerate().skip(auth_end) {
        if !FAST_URL_TAIL_ALLOWED[usize::from(b)] {
            return None;
        }
        if !in_fragment {
            if b == b'#' {
                if !in_query {
                    path_end = i;
                }
                query_end = i;
                in_fragment = true;
            } else if !in_query && b == b'?' {
                path_end = i;
                in_query = true;
            } else if !in_query {
                if b == b'/' {
                    last_slash = Some(i);
                    last_dot_after_slash = None;
                    prev_slash = true;
                    let tail = &bytes[i..];
                    if !has_series && tail.len() >= 8 && tail[..8].eq_ignore_ascii_case(b"/series/")
                    {
                        has_series = true;
                    } else if !has_movie
                        && ((tail.len() >= 7 && tail[..7].eq_ignore_ascii_case(b"/movie/"))
                            || (tail.len() >= 5 && tail[..5].eq_ignore_ascii_case(b"/vod/")))
                    {
                        has_movie = true;
                    }
                } else {
                    if prev_slash && b == b'.' {
                        return None;
                    }
                    prev_slash = false;
                    if b == b'.' {
                        last_dot_after_slash = Some(i);
                    }
                }
            }
        }
    }

    // `/series/`, `/movie/`, and `/vod/` contain neither `?` nor `#`, so any
    // match recorded while `!in_query` lies strictly inside `path`.
    if has_series {
        return Some(ContentType::Series);
    }
    if has_movie {
        return Some(ContentType::Movie);
    }
    if let Some(dot) = last_dot_after_slash
        && last_slash.is_some()
        && let Some(classified) = classify_extension(&bytes[dot + 1..path_end])
    {
        return Some(classified);
    }
    if in_query
        && let Some(classified) =
            ContentType::classify_from_query_bytes(&bytes[path_end + 1..query_end])
    {
        return Some(classified);
    }
    Some(ContentType::Live)
}

impl ContentType {
    fn classify_from_path_bytes(path: &[u8]) -> Option<Self> {
        let mut has_movie = false;
        let mut ext_end = path.len();
        let mut last_slash_before_ext_end: Option<usize> = None;

        for (i, &b) in path.iter().enumerate() {
            if b == b'/' {
                let tail = &path[i..];
                if tail.len() >= 8 && tail[..8].eq_ignore_ascii_case(b"/series/") {
                    return Some(Self::Series);
                }
                if !has_movie
                    && ((tail.len() >= 7 && tail[..7].eq_ignore_ascii_case(b"/movie/"))
                        || (tail.len() >= 5 && tail[..5].eq_ignore_ascii_case(b"/vod/")))
                {
                    has_movie = true;
                }
                if i < ext_end {
                    last_slash_before_ext_end = Some(i);
                }
            } else if (b == b'?' || b == b'#') && ext_end == path.len() {
                ext_end = i;
            }
        }

        if has_movie {
            return Some(Self::Movie);
        }

        let file_start = last_slash_before_ext_end.map_or(0, |pos| pos + 1);
        let file_name = &path[file_start..ext_end];
        let dot = file_name.iter().rposition(|&b| b == b'.')?;
        classify_extension(&file_name[dot + 1..])
    }

    fn classify_from_query_bytes(query: &[u8]) -> Option<Self> {
        if contains_ascii_ci(query, b"type=series")
            || contains_ascii_ci(query, b"action=get_series")
        {
            return Some(Self::Series);
        }
        if contains_ascii_ci(query, b"type=movie")
            || contains_ascii_ci(query, b"type=vod")
            || contains_ascii_ci(query, b"action=get_vod")
        {
            return Some(Self::Movie);
        }
        None
    }

    pub fn detect_from_url(url: &str) -> Self {
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Self::Live;
        }

        if let Some(classified) = fast_detect_http_url(trimmed) {
            return classified;
        }

        if let Ok(parsed) = url::Url::parse(trimmed) {
            if let Some(classified) = Self::classify_from_path_bytes(parsed.path().as_bytes()) {
                return classified;
            }
            if let Some(query) = parsed.query()
                && let Some(classified) = Self::classify_from_query_bytes(query.as_bytes())
            {
                return classified;
            }
            return Self::Live;
        }

        Self::classify_from_path_bytes(trimmed.as_bytes()).unwrap_or(Self::Live)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum ChannelStatus {
    Pending,
    Checking,
    Alive,
    Drm,
    Dead,
    Placeholder,
    Geoblocked,
    GeoblockedConfirmed,
    GeoblockedUnconfirmed,
}

impl ChannelStatus {
    pub const fn as_display_str(self) -> &'static str {
        match self {
            ChannelStatus::Pending => "Pending",
            ChannelStatus::Checking => "Checking",
            ChannelStatus::Alive => "Alive",
            ChannelStatus::Drm => "DRM",
            ChannelStatus::Dead => "Dead",
            ChannelStatus::Placeholder => "Placeholder",
            ChannelStatus::Geoblocked => "Geoblocked",
            ChannelStatus::GeoblockedConfirmed => "Geoblocked (Confirmed)",
            ChannelStatus::GeoblockedUnconfirmed => "Geoblocked (Unconfirmed)",
        }
    }
}

impl std::fmt::Display for ChannelStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_display_str())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct Channel {
    pub index: usize,
    pub playlist: String,
    pub name: String,
    pub group: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub tvg_id: Option<String>,
    #[serde(default)]
    pub tvg_name: Option<String>,
    #[serde(default)]
    pub tvg_logo: Option<String>,
    #[serde(default)]
    pub tvg_chno: Option<String>,
    /// Advertised catch-up/archive type (`default`, `append`, `shift`, `flussonic`, `xc`, ...).
    #[serde(default)]
    pub catchup: Option<String>,
    /// Advertised archive depth in days.
    #[serde(default)]
    pub catchup_days: Option<u32>,
    /// Raw `catchup-source` URL template, when the provider supplies one.
    #[serde(default)]
    pub catchup_source: Option<String>,
    pub url: String,
    #[serde(default)]
    pub content_type: ContentType,
    pub extinf_line: String,
    pub metadata_lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ChannelResult {
    pub index: usize,
    pub playlist: String,
    pub name: String,
    pub group: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub tvg_id: Option<String>,
    #[serde(default)]
    pub tvg_name: Option<String>,
    #[serde(default)]
    pub tvg_logo: Option<String>,
    #[serde(default)]
    pub tvg_chno: Option<String>,
    #[serde(default)]
    pub catchup: Option<String>,
    #[serde(default)]
    pub catchup_days: Option<u32>,
    #[serde(default)]
    pub catchup_source: Option<String>,
    pub url: String,
    #[serde(default)]
    pub content_type: ContentType,
    pub status: ChannelStatus,
    pub codec: Option<String>,
    pub resolution: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<u32>,
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub hdr_format: Option<String>,
    pub video_bitrate: Option<String>,
    pub audio_bitrate: Option<String>,
    pub audio_codec: Option<String>,
    #[serde(default)]
    pub audio_channel_layout: Option<String>,
    #[serde(default)]
    pub audio_only: bool,
    pub screenshot_path: Option<String>,
    #[serde(default)]
    pub screenshot_error_reason: Option<String>,
    /// Why the media probe found no tracks on a stream that passed the
    /// liveness check, leaving its codec, resolution and audio unknown.
    #[serde(default)]
    pub probe_error_reason: Option<String>,
    #[serde(default)]
    pub sample_clip_path: Option<String>,
    #[serde(default)]
    pub sample_clip_format: Option<SampleClipFormat>,
    pub label_mismatches: Vec<String>,
    pub low_framerate: bool,
    /// The picture stayed still through the bitrate profiling sample.
    #[serde(default)]
    pub frozen_video: bool,
    /// Bitrate profiling measured the video below the minimum bitrate setting.
    #[serde(default)]
    pub low_bitrate: bool,
    pub error_message: Option<String>,
    pub channel_id: String,
    pub extinf_line: String,
    pub metadata_lines: Vec<String>,
    pub stream_url: Option<String>,
    #[serde(default)]
    pub retry_count: Option<u32>,
    #[serde(default, alias = "last_error_reason")]
    pub error_reason: Option<String>,
    #[serde(default)]
    pub drm_system: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_result() -> ChannelResult {
        ChannelResult {
            index: 0,
            playlist: "fixture.m3u8".to_string(),
            name: "Channel".to_string(),
            group: "Group".to_string(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: "https://example.com/live.m3u8".to_string(),
            content_type: ContentType::Live,
            status: ChannelStatus::Dead,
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
            label_mismatches: Vec::new(),
            low_framerate: false,
            frozen_video: false,
            low_bitrate: false,
            error_message: None,
            channel_id: "id-0".to_string(),
            extinf_line: "#EXTINF:-1,Channel".to_string(),
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: None,
            error_reason: None,
            drm_system: None,
        }
    }

    #[test]
    fn deserializes_legacy_last_error_reason_alias() {
        let value = serde_json::json!({
            "index": 0,
            "playlist": "fixture.m3u8",
            "name": "Channel",
            "group": "Group",
            "url": "https://example.com/live.m3u8",
            "status": "dead",
            "codec": null,
            "resolution": null,
            "width": null,
            "height": null,
            "fps": null,
            "latency_ms": null,
            "hdr_format": null,
            "video_bitrate": null,
            "audio_bitrate": null,
            "audio_codec": null,
            "audio_channel_layout": null,
            "audio_only": false,
            "screenshot_path": null,
            "label_mismatches": [],
            "low_framerate": false,
            "error_message": null,
            "channel_id": "id-0",
            "extinf_line": "#EXTINF:-1,Channel",
            "metadata_lines": [],
            "stream_url": null,
            "retry_count": null,
            "last_error_reason": "Timeout"
        });

        let parsed: ChannelResult =
            serde_json::from_value(value).expect("legacy alias should deserialize");
        assert_eq!(parsed.error_reason.as_deref(), Some("Timeout"));
        assert_eq!(parsed.language, None);
        assert_eq!(parsed.tvg_id, None);
        assert_eq!(parsed.tvg_name, None);
        assert_eq!(parsed.tvg_logo, None);
        assert_eq!(parsed.tvg_chno, None);
        assert_eq!(parsed.content_type, ContentType::Live);
    }

    #[test]
    fn serializes_error_reason_field_name() {
        let mut result = sample_result();
        result.error_reason = Some("DNS failure".to_string());

        let encoded = serde_json::to_value(result).expect("channel result should serialize");
        assert_eq!(
            encoded.get("error_reason").and_then(|v| v.as_str()),
            Some("DNS failure")
        );
        assert!(encoded.get("last_error_reason").is_none());
    }

    #[test]
    fn detect_content_type_handles_xtream_patterns() {
        assert_eq!(
            ContentType::detect_from_url("http://server/movie/user/pass/12345.mkv"),
            ContentType::Movie
        );
        assert_eq!(
            ContentType::detect_from_url("http://server/series/user/pass/12345.mp4"),
            ContentType::Series
        );
        assert_eq!(
            ContentType::detect_from_url("http://server/user/pass/12345"),
            ContentType::Live
        );
    }

    #[test]
    fn detect_content_type_handles_extension_and_fallback() {
        assert_eq!(
            ContentType::detect_from_url("https://example.com/channel.m3u8"),
            ContentType::Live
        );
        assert_eq!(
            ContentType::detect_from_url("https://example.com/video.mp4"),
            ContentType::Movie
        );
        assert_eq!(ContentType::detect_from_url("not-a-url"), ContentType::Live);
    }

    #[test]
    fn detect_content_type_matches_reference_url_parse_across_edge_cases() {
        fn reference_classify_path(path: &str) -> Option<ContentType> {
            let lower = path.to_ascii_lowercase();
            if lower.contains("/series/") {
                return Some(ContentType::Series);
            }
            if lower.contains("/movie/") || lower.contains("/vod/") {
                return Some(ContentType::Movie);
            }
            let cleaned = lower
                .split_once('?')
                .map(|(before, _)| before)
                .unwrap_or(&lower);
            let cleaned = cleaned
                .split_once('#')
                .map(|(before, _)| before)
                .unwrap_or(cleaned);
            let file_name = cleaned.rsplit('/').next().unwrap_or(cleaned);
            let extension = file_name.rsplit_once('.').map(|(_, ext)| ext)?;
            if extension.is_empty() {
                return None;
            }
            match extension {
                "m3u8" | "ts" | "m2ts" | "mpegts" => Some(ContentType::Live),
                "mp4" | "mkv" | "avi" | "mov" | "m4v" | "wmv" | "flv" | "webm" | "mpg" | "mpeg" => {
                    Some(ContentType::Movie)
                }
                _ => None,
            }
        }

        fn reference_detect(url: &str) -> ContentType {
            let trimmed = url.trim();
            if trimmed.is_empty() {
                return ContentType::Live;
            }
            if let Ok(parsed) = url::Url::parse(trimmed) {
                if let Some(classified) = reference_classify_path(parsed.path()) {
                    return classified;
                }
                if let Some(query) = parsed.query().map(str::to_ascii_lowercase) {
                    if query.contains("type=series") || query.contains("action=get_series") {
                        return ContentType::Series;
                    }
                    if query.contains("type=movie")
                        || query.contains("type=vod")
                        || query.contains("action=get_vod")
                    {
                        return ContentType::Movie;
                    }
                }
                return ContentType::Live;
            }
            reference_classify_path(trimmed).unwrap_or(ContentType::Live)
        }

        let cases = [
            "",
            "   ",
            "http://example.com/live/u/p/123.ts",
            "HTTPS://EXAMPLE.COM:8443/LIVE/U/P/123.M3U8?token=abc",
            "http://192.168.1.10:8080/live/1.m2ts",
            "http://10.0.0.1/stream.mpegts",
            "http://example.com/MOVIE/u/p/123.ts",
            "http://example.com/vod/123",
            "http://example.com/movie/series/123.mp4",
            "http://example.com/series/u/p/123.ts",
            "http://example.com/watch?type=series",
            "http://example.com/watch?ACTION=GET_SERIES&id=1",
            "http://example.com/watch?type=movie",
            "http://example.com/watch?type=vod",
            "http://example.com/watch?action=get_vod",
            "http://example.com?type=series",
            "http://example.com/video.MP4?token=1#frag",
            "http://example.com/video.mkv#frag",
            "http://example.com/video.webm",
            "http://example.com/video.mpeg",
            "http://example.com/video.avi",
            "http://example.com/video.mov",
            "http://example.com/video.m4v",
            "http://example.com/video.wmv",
            "http://example.com/video.flv",
            "http://example.com/video.mpg",
            "http://example.com/file.mp4\"",
            "http://example.com\\movie\\123.ts",
            "http://example.com/movie/../live/123.ts",
            "http://example.com/series/a/..",
            "http://example.com/%2e%2e/movie/1",
            "http://example.com/mov\tie/123",
            "http://999.1.1.1/a?type=movie",
            "http://1.2.3.4.5/a?type=movie",
            "http://127.0.0.0x01/movie/1.ts",
            "http://0x7f000001/a?type=movie",
            "http://foo.0x10/a?type=movie",
            "http://foo.0X/a?type=movie",
            "http://example.com:99999/a?type=movie",
            "http://example.com:/movie/1.ts",
            "http://[::1]:8080/series/1.mp4",
            "http://user:pass@example.com/vod/1.ts",
            "http://xn--bcher-kva.example/movie/1.ts",
            "http://example.com/caf\u{00e9}.mp4",
            "rtsp://example.com/movie/1.mp4",
            "not-a-url?x=/movie/",
            "not-a-url/video.mp4?q=1",
            "file:///series/ep1.mkv",
        ];

        for case in cases {
            assert_eq!(
                ContentType::detect_from_url(case),
                reference_detect(case),
                "mismatch for URL: {case:?}"
            );
        }
    }
}
