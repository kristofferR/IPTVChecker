use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
use std::io::BufRead;
use std::path::Path;

use url::Url;

use crate::engine::search_pattern::ChannelSearchPattern;
use crate::error::AppError;
use crate::models::channel::{Channel, ContentType};
use crate::models::playlist::PlaylistPreview;

const PLAYLIST_GROUP_PREFIX: &str = "Playlist: ";
const MAX_PLAYLIST_DISCOVERY_DEPTH: usize = 64;

fn epg_sources_for_channels(
    epg_sources: &[String],
    epg_sources_by_playlist: &BTreeMap<String, Vec<String>>,
    channels: &[Channel],
) -> (Vec<String>, BTreeMap<String, Vec<String>>) {
    if epg_sources.is_empty() && epg_sources_by_playlist.is_empty() {
        return (Vec::new(), BTreeMap::new());
    }
    let mut represented_playlists = HashSet::new();
    for channel in channels {
        represented_playlists.insert(channel.playlist.as_str());
    }
    let filtered_by_playlist = epg_sources_by_playlist
        .iter()
        .filter(|(playlist, _)| represented_playlists.contains(playlist.as_str()))
        .map(|(playlist, sources)| (playlist.clone(), sources.clone()))
        .collect::<BTreeMap<_, _>>();
    let represented_sources = filtered_by_playlist
        .values()
        .flatten()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    let filtered_sources = epg_sources
        .iter()
        .filter(|source| represented_sources.contains(source.as_str()))
        .cloned()
        .collect();
    (filtered_sources, filtered_by_playlist)
}

/// Stream provider-supplied text escaped for an EXTINF quoted attribute directly
/// into `out`. Newlines are flattened so a value cannot inject extra playlist tags.
pub(crate) fn push_escaped_extinf_value(out: &mut String, value: &str) {
    let bytes = value.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let replacement = match b {
            b'\\' => "\\\\",
            b'"' => "\\\"",
            b'\r' | b'\n' => " ",
            _ => continue,
        };
        if start < i {
            out.push_str(&value[start..i]);
        }
        out.push_str(replacement);
        start = i + 1;
    }
    if start < value.len() {
        out.push_str(&value[start..]);
    }
}

/// Escape provider-supplied text before embedding it in a generated EXTINF
/// line. Newlines are flattened so a value cannot inject extra playlist tags.
pub(crate) fn escape_extinf_value(value: &str) -> String {
    if !value
        .bytes()
        .any(|b| matches!(b, b'\\' | b'"' | b'\r' | b'\n'))
    {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len() + 8);
    push_escaped_extinf_value(&mut out, value);
    out
}

/// Stream an EXTINF display title with line breaks flattened into `out` without
/// changing visible quotes or backslashes, which are not special after the comma.
pub(crate) fn push_flattened_extinf_title(out: &mut String, value: &str) {
    let bytes = value.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b != b'\r' && b != b'\n' {
            continue;
        }
        if start < i {
            out.push_str(&value[start..i]);
        }
        out.push(' ');
        start = i + 1;
    }
    if start < value.len() {
        out.push_str(&value[start..]);
    }
}

/// Flatten line breaks in an EXTINF display title without changing visible
/// quotes or backslashes, which are not special after the metadata comma.
pub(crate) fn flatten_extinf_title(value: &str) -> String {
    if !value.bytes().any(|b| b == b'\r' || b == b'\n') {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len());
    push_flattened_extinf_title(&mut out, value);
    out
}

pub fn find_unquoted_comma(input: &str) -> Option<usize> {
    let bytes = input.as_bytes();
    let mut quoted_by: Option<u8> = None;
    let mut escaped = false;

    for (i, &byte) in bytes.iter().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }

        if quoted_by.is_some() && byte == b'\\' {
            escaped = true;
            continue;
        }

        match quoted_by {
            Some(quote) if byte == quote => quoted_by = None,
            None if byte == b'"' || byte == b'\'' => quoted_by = Some(byte),
            None if byte == b',' => return Some(i),
            _ => {}
        }
    }

    None
}

fn unescape_quoted_attribute(raw: &str, quote: u8) -> String {
    let mut unescaped = if quote == b'"' {
        raw.replace("\\\"", "\"")
    } else {
        raw.replace("\\'", "'")
    };
    unescaped = unescaped.replace("\\\\", "\\");
    let trimmed = unescaped.trim();
    if trimmed.len() == unescaped.len() {
        unescaped
    } else {
        trimmed.to_string()
    }
}

/// Single-pass zero-allocation attribute scanner. Keys are yielded as borrowed
/// slices (not lowercased); unescaped values borrow straight from `payload`.
/// All byte indices used for slicing sit strictly at ASCII delimiters or `0`/`len`,
/// preserving UTF-8 char boundaries on arbitrary input.
fn scan_attributes<'a>(
    payload: &'a str,
    comma_terminates_unquoted_value: bool,
    mut on_attr: impl FnMut(&'a str, Cow<'a, str>),
) {
    let bytes = payload.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b',' {
            i += 1;
            continue;
        }

        let key_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b','
        {
            i += 1;
        }
        let key_end = i;

        let mut eq_pos = i;
        while eq_pos < bytes.len() && bytes[eq_pos].is_ascii_whitespace() {
            eq_pos += 1;
        }
        if eq_pos >= bytes.len() || bytes[eq_pos] != b'=' {
            i = key_end;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b',' {
                i += 1;
            }
            continue;
        }
        i = eq_pos + 1;

        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || key_start == key_end {
            continue;
        }

        let value: Cow<'a, str> = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let value_start = i;
            let mut escaped = false;
            let mut has_backslash = false;
            while i < bytes.len() {
                let byte = bytes[i];
                if escaped {
                    escaped = false;
                    i += 1;
                    continue;
                }
                if byte == b'\\' {
                    escaped = true;
                    has_backslash = true;
                    i += 1;
                    continue;
                }
                if byte == quote {
                    break;
                }
                i += 1;
            }

            let raw = &payload[value_start..i];
            if i < bytes.len() && bytes[i] == quote {
                i += 1;
            }
            if has_backslash {
                Cow::Owned(unescape_quoted_attribute(raw, quote))
            } else {
                Cow::Borrowed(raw.trim())
            }
        } else {
            let value_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && (!comma_terminates_unquoted_value || bytes[i] != b',')
            {
                i += 1;
            }
            Cow::Borrowed(payload[value_start..i].trim())
        };

        let key = payload[key_start..key_end].trim();
        if !key.is_empty() && !value.is_empty() {
            on_attr(key, value);
        }
    }
}

fn parse_attributes(payload: &str, comma_terminates_unquoted_value: bool) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    scan_attributes(payload, comma_terminates_unquoted_value, |key, value| {
        attrs.push((key.to_ascii_lowercase(), value.into_owned()));
    });
    attrs
}

/// Parse key-value attributes from an #EXTINF line header.
pub fn parse_extinf_attributes(extinf_line: &str) -> Vec<(String, String)> {
    let header_end = find_unquoted_comma(extinf_line).unwrap_or(extinf_line.len());
    let header = &extinf_line[..header_end];
    let payload = header
        .split_once(':')
        .map(|(_, after_colon)| after_colon)
        .unwrap_or(header);
    parse_attributes(payload, true)
}

/// Extract channel name from #EXTINF line (text after the last comma).
pub fn get_channel_name(extinf_line: &str) -> String {
    if extinf_line.starts_with("#EXTINF")
        && let Some(pos) = find_unquoted_comma(extinf_line)
    {
        let name = extinf_line[pos + 1..].trim();
        if !name.is_empty() {
            return name.to_string();
        }
    }
    "Unknown Channel".to_string()
}

/// Parse a line's attributes once (or return empty for non-EXTINF lines).
/// The per-channel helpers below all take this pre-parsed list — the parse
/// hot loop must not re-walk the EXTINF line once per extracted field.
fn extinf_attributes_for(extinf_line: &str) -> Vec<(String, String)> {
    if extinf_line.starts_with("#EXTINF") {
        parse_extinf_attributes(extinf_line)
    } else {
        Vec::new()
    }
}

fn group_name_from_attrs(attrs: &[(String, String)]) -> String {
    attrs
        .iter()
        .find(|(key, _)| key == "group-title")
        .map(|(_, value)| value.clone())
        .unwrap_or_else(|| "Unknown Group".to_string())
}

/// Extract group-title attribute from #EXTINF line.
pub fn get_group_name(extinf_line: &str) -> String {
    group_name_from_attrs(&extinf_attributes_for(extinf_line))
}

fn attr_value(attrs: &[(String, String)], key: &str) -> Option<String> {
    attrs
        .iter()
        .find_map(|(candidate_key, candidate_value)| {
            (candidate_key == key).then(|| candidate_value.trim().to_string())
        })
        .filter(|value| !value.is_empty())
}

fn tvg_metadata_from_attrs(
    attrs: &[(String, String)],
) -> (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
) {
    (
        attr_value(attrs, "tvg-id"),
        attr_value(attrs, "tvg-name"),
        attr_value(attrs, "tvg-logo"),
        attr_value(attrs, "tvg-chno"),
    )
}

pub fn extract_tvg_metadata(
    extinf_line: &str,
) -> (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
) {
    tvg_metadata_from_attrs(&extinf_attributes_for(extinf_line))
}

/// Extract XMLTV EPG source URLs from a playlist `#EXTM3U` header line.
/// Both `x-tvg-url` and `url-tvg` occur in the wild, each possibly holding a
/// comma-separated list of URLs.
fn parse_header_epg_sources(header_line: &str) -> Vec<String> {
    let payload = header_line.strip_prefix("#EXTM3U").unwrap_or(header_line);
    let attrs = parse_attributes(payload, false);
    let mut sources = Vec::new();
    for key in ["x-tvg-url", "url-tvg"] {
        if let Some(value) = attr_value(&attrs, key) {
            let value = value.replace("&amp;", "&");
            for url in value.split(',') {
                let url = url.trim();
                if Url::parse(url).is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https"))
                    && !sources.iter().any(|existing| existing == url)
                {
                    sources.push(url.to_string());
                }
            }
        }
    }
    sources
}

fn parse_catchup_days(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let digit_end = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    trimmed[..digit_end]
        .parse::<u32>()
        .ok()
        .filter(|days| *days > 0)
}

#[derive(Clone, Copy)]
struct LanguageCode {
    bytes: [u8; 3],
    len: u8,
}

impl LanguageCode {
    fn from_ascii_upper(src: &str) -> Self {
        let mut bytes = [0u8; 3];
        let src_bytes = src.as_bytes();
        let len = src_bytes.len().min(3);
        for (dst, &src_byte) in bytes.iter_mut().zip(&src_bytes[..len]) {
            *dst = src_byte.to_ascii_uppercase();
        }
        Self {
            bytes,
            len: len as u8,
        }
    }

    fn from_static_two(code: [u8; 2]) -> Self {
        Self {
            bytes: [code[0], code[1], 0],
            len: 2,
        }
    }

    fn as_str(&self) -> &str {
        // SAFETY: `bytes[..len]` is always populated from ASCII bytes.
        std::str::from_utf8(&self.bytes[..usize::from(self.len)]).expect("language code is ASCII")
    }

    fn into_string(self) -> String {
        self.as_str().to_string()
    }
}

/// Extract advertised catch-up metadata: `(type, days, source template)`.
///
/// `catchup-days`, `tvg-rec`, and `timeshift` all carry the archive depth in
/// days depending on the provider. A depth or source without an explicit type
/// still means the channel advertises catch-up, so the type defaults to
/// `default`; an explicitly disabled type suppresses everything.
#[cfg(test)]
fn catchup_metadata_from_attrs(
    attrs: &[(String, String)],
) -> (Option<String>, Option<u32>, Option<String>) {
    let kind = attr_value(attrs, "catchup")
        .or_else(|| attr_value(attrs, "catchup-type"))
        .map(|value| value.to_ascii_lowercase());
    if matches!(
        kind.as_deref(),
        Some("none" | "no" | "false" | "off" | "0" | "disabled")
    ) {
        return (None, None, None);
    }

    let days = ["catchup-days", "tvg-rec", "timeshift"]
        .iter()
        .find_map(|key| attr_value(attrs, key).and_then(|value| parse_catchup_days(&value)));
    let source = attr_value(attrs, "catchup-source");

    let kind = kind.or_else(|| (days.is_some() || source.is_some()).then(|| "default".to_string()));
    (kind, days, source)
}

fn is_disabled_catchup_kind(kind: &str) -> bool {
    kind.eq_ignore_ascii_case("none")
        || kind.eq_ignore_ascii_case("no")
        || kind.eq_ignore_ascii_case("false")
        || kind.eq_ignore_ascii_case("off")
        || kind == "0"
        || kind.eq_ignore_ascii_case("disabled")
}

fn normalize_language_candidate_code(raw: &str) -> Option<LanguageCode> {
    let first = raw
        .split(['|', ',', ';', '/'])
        .next()
        .map(str::trim)
        .unwrap_or("");
    if first.is_empty() {
        return None;
    }

    let bracket_trimmed = first
        .trim_matches(|c: char| {
            c == '[' || c == ']' || c == '(' || c == ')' || c == '{' || c == '}'
        })
        .trim();
    if bracket_trimmed.is_empty() {
        return None;
    }

    let primary = bracket_trimmed
        .split(['-', '_'])
        .next()
        .map(str::trim)
        .unwrap_or(bracket_trimmed);
    if (2..=3).contains(&primary.len()) && primary.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Some(LanguageCode::from_ascii_upper(primary));
    }

    if primary.eq_ignore_ascii_case("english") {
        Some(LanguageCode::from_static_two(*b"EN"))
    } else if primary.eq_ignore_ascii_case("french") {
        Some(LanguageCode::from_static_two(*b"FR"))
    } else if primary.eq_ignore_ascii_case("arabic") {
        Some(LanguageCode::from_static_two(*b"AR"))
    } else if primary.eq_ignore_ascii_case("german") {
        Some(LanguageCode::from_static_two(*b"DE"))
    } else if primary.eq_ignore_ascii_case("spanish") {
        Some(LanguageCode::from_static_two(*b"ES"))
    } else if primary.eq_ignore_ascii_case("italian") {
        Some(LanguageCode::from_static_two(*b"IT"))
    } else if primary.eq_ignore_ascii_case("portuguese") {
        Some(LanguageCode::from_static_two(*b"PT"))
    } else if primary.eq_ignore_ascii_case("russian") {
        Some(LanguageCode::from_static_two(*b"RU"))
    } else if primary.eq_ignore_ascii_case("turkish") {
        Some(LanguageCode::from_static_two(*b"TR"))
    } else if primary.eq_ignore_ascii_case("dutch") {
        Some(LanguageCode::from_static_two(*b"NL"))
    } else if primary.eq_ignore_ascii_case("polish") {
        Some(LanguageCode::from_static_two(*b"PL"))
    } else {
        None
    }
}

fn extract_prefixed_language_code(text: &str) -> Option<LanguageCode> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('[')
        && let Some((token, _)) = rest.split_once(']')
    {
        return normalize_language_candidate_code(token);
    }
    if let Some(rest) = trimmed.strip_prefix('(')
        && let Some((token, _)) = rest.split_once(')')
    {
        return normalize_language_candidate_code(token);
    }

    let bytes = trimmed.as_bytes();
    let mut end = 0usize;
    while end < bytes.len() && end < 3 && bytes[end].is_ascii_alphabetic() {
        end += 1;
    }

    if end < 2 {
        return None;
    }

    let rest = trimmed[end..].trim_start();
    let starts_with_separator = rest
        .chars()
        .next()
        .map(|ch| {
            matches!(
                ch,
                ':' | '|' | '-' | '/' | '▎' | '•' | '·' | '_' | '—' | '–'
            )
        })
        .unwrap_or(false);
    if !starts_with_separator {
        return None;
    }

    Some(LanguageCode::from_ascii_upper(&trimmed[..end]))
}

pub(crate) fn detect_language_from_group_and_name(group: &str, name: &str) -> Option<String> {
    extract_prefixed_language_code(group)
        .or_else(|| extract_prefixed_language_code(name))
        .map(LanguageCode::into_string)
}

fn language_from_attrs(attrs: &[(String, String)], group: &str, name: &str) -> Option<String> {
    for (key, value) in attrs {
        if matches!(
            key.as_str(),
            "tvg-language" | "tvg-lang" | "language" | "lang" | "tvg-country"
        ) && let Some(language) = normalize_language_candidate_code(value)
        {
            return Some(language.into_string());
        }
    }

    detect_language_from_group_and_name(group, name)
}

pub fn detect_channel_language(group: &str, name: &str, extinf_line: &str) -> Option<String> {
    language_from_attrs(&extinf_attributes_for(extinf_line), group, name)
}

/// Extract channel ID from the stream URL (last path segment, minus .ts extension).
pub fn get_channel_id(url: &str) -> String {
    if url.is_empty() {
        return "Unknown".to_string();
    }
    let segment = url.rsplit('/').next().unwrap_or("Unknown");
    if segment.is_empty() {
        return "Unknown".to_string();
    }
    segment.replace(".ts", "")
}

#[inline]
fn eq_lowercase(candidate: &str, expected_lower: &str, expected_is_ascii: bool) -> bool {
    if expected_is_ascii {
        if candidate.eq_ignore_ascii_case(expected_lower) {
            return true;
        }
        if candidate.is_ascii() {
            return false;
        }
    }
    candidate.to_lowercase() == expected_lower
}

#[inline]
fn trim_ascii_fast(s: &str) -> &str {
    let bytes = s.as_bytes();
    if !bytes.is_empty() {
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if first > b' ' && first < 0x7F && last > b' ' && last < 0x7F {
            return s;
        }
    }
    s.trim()
}

#[inline]
fn trim_line_and_bom(s: &str) -> &str {
    let bytes = s.as_bytes();
    if !bytes.is_empty() {
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if first > b' ' && first < 0x7F && last > b' ' && last < 0x7F {
            return s;
        }
    }
    s.trim().trim_start_matches('\u{feff}')
}

#[inline]
fn eq_trimmed_lowercase(candidate: &str, expected_lower: &str, expected_is_ascii: bool) -> bool {
    eq_lowercase(
        trim_ascii_fast(candidate),
        expected_lower,
        expected_is_ascii,
    )
}

fn playlist_group_matches(playlist: &str, expected_lower: &str, expected_is_ascii: bool) -> bool {
    if !expected_lower.starts_with("playlist:") {
        return false;
    }
    let trimmed_end = playlist.trim_end();
    if trimmed_end.is_empty() {
        expected_lower == "playlist:"
    } else {
        expected_lower
            .strip_prefix("playlist: ")
            .is_some_and(|suffix| eq_lowercase(trimmed_end, suffix, expected_is_ascii))
    }
}

fn compile_channel_search_pattern(
    channel_search: &Option<String>,
) -> Result<Option<ChannelSearchPattern>, AppError> {
    ChannelSearchPattern::compile(channel_search)
}

/// Derive a filtered preview from an already-parsed source while preserving
/// source indices and metadata. This avoids rereading very large playlists
/// when a scan adds only a group or channel-name filter.
pub fn filter_playlist_preview(
    preview: &PlaylistPreview,
    group_filter: &Option<String>,
    channel_search: &Option<String>,
) -> Result<PlaylistPreview, AppError> {
    let pattern = compile_channel_search_pattern(channel_search)?;
    let selected_group = group_filter
        .as_deref()
        .map(str::trim)
        .map(str::to_lowercase);
    let selected_is_ascii = selected_group.as_deref().is_some_and(str::is_ascii);
    let source_is_directory = Path::new(&preview.file_path).is_dir();

    let mut channels = Vec::new();
    let mut live_count = 0usize;
    let mut movie_count = 0usize;
    let mut series_count = 0usize;
    for channel in &preview.channels {
        let include_group = selected_group.as_ref().is_none_or(|selected| {
            eq_trimmed_lowercase(&channel.group, selected, selected_is_ascii)
                || (source_is_directory
                    && playlist_group_matches(&channel.playlist, selected, selected_is_ascii))
        });
        if !include_group {
            continue;
        }

        if let Some(pattern) = &pattern
            && !pattern.is_match(&channel.name)?
        {
            continue;
        }
        match channel.content_type {
            ContentType::Live => live_count += 1,
            ContentType::Movie => movie_count += 1,
            ContentType::Series => series_count += 1,
        }
        channels.push(channel.clone());
    }

    let (epg_sources, epg_sources_by_playlist) = if source_is_directory {
        epg_sources_for_channels(
            &preview.epg_sources,
            &preview.epg_sources_by_playlist,
            &channels,
        )
    } else {
        (
            preview.epg_sources.clone(),
            preview.epg_sources_by_playlist.clone(),
        )
    };
    Ok(PlaylistPreview {
        file_path: preview.file_path.clone(),
        file_name: preview.file_name.clone(),
        source_identity: preview.source_identity.clone(),
        saved_playlist_id: preview.saved_playlist_id.clone(),
        server_location: preview.server_location.clone(),
        single_provider: preview.single_provider,
        xtream_max_connections: preview.xtream_max_connections,
        xtream_account_info: preview.xtream_account_info.clone(),
        dispatcharr_connection: preview.dispatcharr_connection.clone(),
        dispatcharr_limited_accounts: preview.dispatcharr_limited_accounts,
        total_channels: channels.len(),
        live_count,
        movie_count,
        series_count,
        groups: preview.groups.clone(),
        epg_sources,
        epg_sources_by_playlist,
        channels,
    })
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ParseProgress {
    pub channels_found: usize,
    pub live_found: usize,
    pub movie_found: usize,
    pub series_found: usize,
}

#[derive(Default)]
struct ExtinfFields<'a> {
    group_title: Option<Cow<'a, str>>,
    tvg_id: Option<Cow<'a, str>>,
    tvg_name: Option<Cow<'a, str>>,
    tvg_logo: Option<Cow<'a, str>>,
    tvg_chno: Option<Cow<'a, str>>,
    language: Option<LanguageCode>,
    catchup: Option<Cow<'a, str>>,
    catchup_type: Option<Cow<'a, str>>,
    catchup_days: Option<Option<u32>>,
    tvg_rec: Option<Option<u32>>,
    timeshift: Option<Option<u32>>,
    catchup_source: Option<Cow<'a, str>>,
    saw_dispatcharr_max_streams: bool,
}

#[inline]
fn record_extinf_attr<'a>(fields: &mut ExtinfFields<'a>, key: &'a str, value: Cow<'a, str>) {
    match key.len() {
        4 => {
            if fields.language.is_none() && key.eq_ignore_ascii_case("lang") {
                fields.language = normalize_language_candidate_code(&value);
            }
        }
        6 => {
            if fields.tvg_id.is_none() && key.eq_ignore_ascii_case("tvg-id") {
                fields.tvg_id = Some(value);
            }
        }
        7 => {
            if fields.catchup.is_none() && key.eq_ignore_ascii_case("catchup") {
                fields.catchup = Some(value);
            } else if fields.tvg_rec.is_none() && key.eq_ignore_ascii_case("tvg-rec") {
                fields.tvg_rec = Some(parse_catchup_days(&value));
            }
        }
        8 => {
            if fields.tvg_name.is_none() && key.eq_ignore_ascii_case("tvg-name") {
                fields.tvg_name = Some(value);
            } else if fields.tvg_logo.is_none() && key.eq_ignore_ascii_case("tvg-logo") {
                fields.tvg_logo = Some(value);
            } else if fields.tvg_chno.is_none() && key.eq_ignore_ascii_case("tvg-chno") {
                fields.tvg_chno = Some(value);
            } else if fields.language.is_none()
                && (key.eq_ignore_ascii_case("tvg-lang") || key.eq_ignore_ascii_case("language"))
            {
                fields.language = normalize_language_candidate_code(&value);
            }
        }
        9 => {
            if fields.timeshift.is_none() && key.eq_ignore_ascii_case("timeshift") {
                fields.timeshift = Some(parse_catchup_days(&value));
            }
        }
        11 => {
            if fields.group_title.is_none() && key.eq_ignore_ascii_case("group-title") {
                fields.group_title = Some(value);
            } else if fields.language.is_none() && key.eq_ignore_ascii_case("tvg-country") {
                fields.language = normalize_language_candidate_code(&value);
            }
        }
        12 => {
            if key.eq_ignore_ascii_case("tvg-language") {
                if fields.language.is_none() {
                    fields.language = normalize_language_candidate_code(&value);
                }
            } else if fields.catchup_type.is_none() && key.eq_ignore_ascii_case("catchup-type") {
                fields.catchup_type = Some(value);
            } else if fields.catchup_days.is_none() && key.eq_ignore_ascii_case("catchup-days") {
                fields.catchup_days = Some(parse_catchup_days(&value));
            }
        }
        14 => {
            if fields.catchup_source.is_none() && key.eq_ignore_ascii_case("catchup-source") {
                fields.catchup_source = Some(value);
            }
        }
        25 if key.eq_ignore_ascii_case(crate::engine::dispatcharr::ATTR_MAX_STREAMS) => {
            fields.saw_dispatcharr_max_streams = true;
        }
        _ => {}
    }
}

fn scan_extinf_fields_fallback<'a>(header: &'a str) -> ExtinfFields<'a> {
    let payload = header
        .split_once(':')
        .map(|(_, after_colon)| after_colon)
        .unwrap_or(header);
    let mut fields = ExtinfFields::default();
    scan_attributes(payload, true, |key, value| {
        record_extinf_attr(&mut fields, key, value);
    });
    fields
}

/// Fused single-pass `#EXTINF` scanner that extracts attributes and finds the
/// unquoted title comma in one byte sweep. Falls back to `find_unquoted_comma`
/// + `scan_attributes` on unusual/malformed inputs (missing `:`, bare quotes).
fn scan_extinf_line<'a>(line: &'a str) -> (Option<usize>, ExtinfFields<'a>) {
    let bytes = line.as_bytes();
    if bytes.len() < 8 || bytes[7] != b':' {
        let comma = find_unquoted_comma(line);
        let header = comma.map_or(line, |pos| &line[..pos]);
        return (comma, scan_extinf_fields_fallback(header));
    }

    let mut fields = ExtinfFields::default();
    let mut i = 8usize;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b',' {
            return (Some(i), fields);
        }

        let key_start = i;
        let mut saw_quote_in_key = false;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b','
        {
            if bytes[i] == b'"' || bytes[i] == b'\'' {
                saw_quote_in_key = true;
            }
            i += 1;
        }
        if saw_quote_in_key {
            let comma = find_unquoted_comma(line);
            let header = comma.map_or(line, |pos| &line[..pos]);
            return (comma, scan_extinf_fields_fallback(header));
        }
        let key_end = i;

        let mut eq_pos = i;
        while eq_pos < bytes.len() && bytes[eq_pos].is_ascii_whitespace() {
            eq_pos += 1;
        }
        if eq_pos >= bytes.len() || bytes[eq_pos] != b'=' {
            i = key_end;
            continue;
        }
        i = eq_pos + 1;

        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if key_start == key_end {
            continue;
        }
        if bytes[i] == b',' {
            return (Some(i), fields);
        }

        let value: Cow<'a, str> = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let value_start = i;
            let mut escaped = false;
            let mut has_backslash = false;
            while i < bytes.len() {
                let byte = bytes[i];
                if escaped {
                    escaped = false;
                    i += 1;
                    continue;
                }
                if byte == b'\\' {
                    escaped = true;
                    has_backslash = true;
                    i += 1;
                    continue;
                }
                if byte == quote {
                    break;
                }
                i += 1;
            }

            let raw = &line[value_start..i];
            if i < bytes.len() && bytes[i] == quote {
                i += 1;
            }
            if has_backslash {
                Cow::Owned(unescape_quoted_attribute(raw, quote))
            } else {
                Cow::Borrowed(trim_ascii_fast(raw))
            }
        } else {
            let value_start = i;
            let mut saw_quote = false;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b',' {
                if bytes[i] == b'"' || bytes[i] == b'\'' {
                    saw_quote = true;
                }
                i += 1;
            }
            if saw_quote {
                let comma = find_unquoted_comma(line);
                let header = comma.map_or(line, |pos| &line[..pos]);
                return (comma, scan_extinf_fields_fallback(header));
            }
            Cow::Borrowed(trim_ascii_fast(&line[value_start..i]))
        };

        let key = trim_ascii_fast(&line[key_start..key_end]);
        if !key.is_empty() && !value.is_empty() {
            record_extinf_attr(&mut fields, key, value);
        }
    }

    (None, fields)
}

impl ExtinfFields<'_> {
    fn catchup_metadata(self) -> (Option<String>, Option<u32>, Option<String>) {
        let kind_raw = self.catchup.or(self.catchup_type);
        if let Some(ref kind) = kind_raw
            && is_disabled_catchup_kind(kind)
        {
            return (None, None, None);
        }

        let days = self
            .catchup_days
            .flatten()
            .or_else(|| self.tvg_rec.flatten())
            .or_else(|| self.timeshift.flatten());
        let source = self.catchup_source.map(Cow::into_owned);
        let kind = kind_raw
            .map(|value| value.to_ascii_lowercase())
            .or_else(|| (days.is_some() || source.is_some()).then(|| "default".to_string()));
        (kind, days, source)
    }
}

/// An `#EXTINF` line that matched filters and is awaiting its stream URL.
struct PendingChannel {
    extinf_line: String,
    name: String,
    group: String,
    language: Option<String>,
    tvg_id: Option<String>,
    tvg_name: Option<String>,
    tvg_logo: Option<String>,
    tvg_chno: Option<String>,
    catchup: Option<String>,
    catchup_days: Option<u32>,
    catchup_source: Option<String>,
    is_dispatcharr_row: bool,
    saw_dispatcharr_max_streams: bool,
}

/// Zero-copy line iterator over a `BufRead`: yields slices directly from the
/// reader's internal buffer whenever `\n` falls inside the current chunk, and
/// only copies into `overflow` for lines spanning buffer boundaries.
fn for_each_line_bytes<R: BufRead>(
    mut reader: R,
    mut on_line: impl FnMut(&[u8]) -> Result<(), AppError>,
) -> Result<(), AppError> {
    let mut overflow = Vec::with_capacity(512);
    loop {
        let buf = match reader.fill_buf() {
            Ok(buf) => buf,
            // Retried like `BufRead::split`, which this replaced.
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(AppError::Io(error)),
        };
        if buf.is_empty() {
            if !overflow.is_empty() {
                let line = overflow.strip_suffix(b"\r").unwrap_or(&overflow);
                on_line(line)?;
                overflow.clear();
            }
            break;
        }

        let mut consumed = 0usize;
        if !overflow.is_empty() {
            if let Some(nl) = buf.iter().position(|&b| b == b'\n') {
                overflow.extend_from_slice(&buf[..nl]);
                consumed = nl + 1;
                let line = overflow.strip_suffix(b"\r").unwrap_or(&overflow);
                on_line(line)?;
                overflow.clear();
            } else {
                overflow.extend_from_slice(buf);
                let len = buf.len();
                reader.consume(len);
                continue;
            }
        }

        while consumed < buf.len() {
            let rest = &buf[consumed..];
            if let Some(nl) = rest.iter().position(|&b| b == b'\n') {
                let mut line = &rest[..nl];
                if line.ends_with(b"\r") {
                    line = &line[..line.len() - 1];
                }
                consumed += nl + 1;
                on_line(line)?;
            } else {
                overflow.extend_from_slice(rest);
                consumed = buf.len();
                break;
            }
        }
        reader.consume(consumed);
    }
    Ok(())
}

fn parse_playlist_reader<R: BufRead>(
    reader: R,
    file_path: &str,
    playlist_name: String,
    group_filter: &Option<String>,
    pattern: &Option<ChannelSearchPattern>,
    on_channel_parsed: Option<&dyn Fn(ParseProgress)>,
    estimated_channels: usize,
) -> Result<PlaylistPreview, AppError> {
    let group_filter_lower = group_filter
        .as_deref()
        .map(str::trim)
        .map(str::to_lowercase);
    let group_filter_is_ascii = group_filter_lower.as_deref().is_some_and(str::is_ascii);
    let mut channels = Vec::with_capacity(estimated_channels);
    let mut groups = HashSet::<String>::new();
    let mut source_index = 0usize;
    let mut live_found = 0usize;
    let mut movie_found = 0usize;
    let mut series_found = 0usize;
    let mut live_count = 0usize;
    let mut movie_count = 0usize;
    let mut series_count = 0usize;
    let mut dispatcharr_limited_accounts = false;
    let mut pending_channel = false;
    let mut pending_extinf: Option<PendingChannel> = None;
    let mut pending_metadata: Vec<String> = Vec::new();
    let mut orphaned_extinf = 0u32;
    let mut epg_sources: Vec<String> = Vec::new();

    for_each_line_bytes(reader, |slice| {
        let line_cow = match std::str::from_utf8(slice) {
            Ok(valid) => Cow::Borrowed(valid),
            Err(_) => String::from_utf8_lossy(slice),
        };
        let line = trim_line_and_bom(line_cow.as_ref());

        if !pending_channel && line.starts_with("#EXTM3U") {
            for source in parse_header_epg_sources(line) {
                if !epg_sources.contains(&source) {
                    epg_sources.push(source);
                }
            }
            return Ok(());
        }

        if line.starts_with("#EXTINF") {
            // A new EXTINF supersedes any pending entry that never got a stream URL.
            if pending_channel && pending_extinf.is_some() {
                orphaned_extinf += 1;
            }
            pending_channel = true;
            pending_extinf = None;
            pending_metadata.clear();

            let (comma, mut fields) = scan_extinf_line(line);
            let group_cow = fields
                .group_title
                .take()
                .unwrap_or(Cow::Borrowed("Unknown Group"));
            // Always collect groups for the filter dropdown, even for skipped channels.
            if !groups.contains(group_cow.as_ref()) {
                groups.insert(group_cow.as_ref().to_string());
            }

            if let Some(ref selected_group) = group_filter_lower
                && !eq_trimmed_lowercase(group_cow.as_ref(), selected_group, group_filter_is_ascii)
            {
                return Ok(());
            }

            let name_str = comma
                .map(|pos| trim_ascii_fast(&line[pos + 1..]))
                .filter(|name| !name.is_empty())
                .unwrap_or("Unknown Channel");

            if let Some(pat) = pattern
                && !pat.is_match(name_str)?
            {
                return Ok(());
            }

            let language = fields
                .language
                .take()
                .or_else(|| extract_prefixed_language_code(group_cow.as_ref()))
                .or_else(|| extract_prefixed_language_code(name_str))
                .map(LanguageCode::into_string);
            let tvg_id = fields.tvg_id.take().map(Cow::into_owned);
            let tvg_name = fields.tvg_name.take().map(Cow::into_owned);
            let tvg_logo = fields.tvg_logo.take().map(Cow::into_owned);
            let tvg_chno = fields.tvg_chno.take().map(Cow::into_owned);
            let is_dispatcharr_row = crate::engine::dispatcharr::is_dispatcharr_row(line);
            let saw_dispatcharr_max_streams = fields.saw_dispatcharr_max_streams;
            let (catchup, catchup_days, catchup_source) = fields.catchup_metadata();

            pending_extinf = Some(PendingChannel {
                extinf_line: line.to_string(),
                name: name_str.to_string(),
                group: group_cow.into_owned(),
                language,
                tvg_id,
                tvg_name,
                tvg_logo,
                tvg_chno,
                catchup,
                catchup_days,
                catchup_source,
                is_dispatcharr_row,
                saw_dispatcharr_max_streams,
            });
            return Ok(());
        }

        if pending_channel {
            if line.is_empty() || line.starts_with('#') {
                if pending_extinf.is_some() {
                    pending_metadata.push(line.to_string());
                }
                return Ok(());
            }

            // Rows synthesized from Dispatcharr's channel list are live
            // channels whatever their stream URL looks like. When a channel is
            // filtered out and no progress callback is listening, skip URL
            // classification entirely.
            if let Some(pending) = pending_extinf.take() {
                let content_type = if pending.is_dispatcharr_row {
                    ContentType::Live
                } else {
                    ContentType::detect_from_url(line)
                };
                match content_type {
                    ContentType::Live => {
                        live_found += 1;
                        live_count += 1;
                    }
                    ContentType::Movie => {
                        movie_found += 1;
                        movie_count += 1;
                    }
                    ContentType::Series => {
                        series_found += 1;
                        series_count += 1;
                    }
                }
                if !dispatcharr_limited_accounts
                    && pending.saw_dispatcharr_max_streams
                    && crate::engine::dispatcharr::dispatcharr_connection_limit(
                        &pending.extinf_line,
                    )
                    .is_some()
                {
                    dispatcharr_limited_accounts = true;
                }
                channels.push(Channel {
                    index: source_index,
                    playlist: playlist_name.clone(),
                    name: pending.name,
                    group: pending.group,
                    language: pending.language,
                    tvg_id: pending.tvg_id,
                    tvg_name: pending.tvg_name,
                    tvg_logo: pending.tvg_logo,
                    tvg_chno: pending.tvg_chno,
                    catchup: pending.catchup,
                    catchup_days: pending.catchup_days,
                    catchup_source: pending.catchup_source,
                    url: line.to_string(),
                    content_type,
                    extinf_line: pending.extinf_line,
                    metadata_lines: std::mem::take(&mut pending_metadata),
                });
            } else if on_channel_parsed.is_some() {
                match ContentType::detect_from_url(line) {
                    ContentType::Live => live_found += 1,
                    ContentType::Movie => movie_found += 1,
                    ContentType::Series => series_found += 1,
                }
            }

            pending_channel = false;
            source_index += 1;
            if let Some(cb) = &on_channel_parsed {
                cb(ParseProgress {
                    channels_found: source_index,
                    live_found,
                    movie_found,
                    series_found,
                });
            }
        }
        Ok(())
    })?;

    if pending_channel && pending_extinf.is_some() {
        orphaned_extinf += 1;
    }
    if orphaned_extinf > 0 {
        log::warn!(
            "{}: {orphaned_extinf} EXTINF entry/entries had no stream URL and were skipped",
            file_path
        );
    }
    log::info!(
        "Parsed {} channels in {} groups",
        channels.len(),
        groups.len()
    );
    let mut sorted_groups: Vec<String> = groups.into_iter().collect();
    sorted_groups.sort();
    let epg_sources_by_playlist = BTreeMap::from([(playlist_name.clone(), epg_sources.clone())]);
    Ok(PlaylistPreview {
        file_path: file_path.to_string(),
        file_name: playlist_name,
        epg_sources,
        epg_sources_by_playlist,
        source_identity: None,
        saved_playlist_id: None,
        server_location: None,
        single_provider: false,
        xtream_max_connections: None,
        xtream_account_info: None,
        dispatcharr_connection: None,
        // Reopened Dispatcharr exports keep their account limits.
        dispatcharr_limited_accounts,
        total_channels: channels.len(),
        live_count,
        movie_count,
        series_count,
        groups: sorted_groups,
        channels,
    })
}

/// Parse an M3U/M3U8 file and return a PlaylistPreview.
pub fn parse_playlist(
    file_path: &str,
    group_filter: &Option<String>,
    channel_search: &Option<String>,
) -> Result<PlaylistPreview, AppError> {
    parse_playlist_with_progress(file_path, group_filter, channel_search, None)
}

pub fn parse_playlist_with_progress(
    file_path: &str,
    group_filter: &Option<String>,
    channel_search: &Option<String>,
    on_channel_parsed: Option<&dyn Fn(ParseProgress)>,
) -> Result<PlaylistPreview, AppError> {
    let path = Path::new(file_path);
    if !path.exists() {
        return Err(AppError::FileNotFound(file_path.to_string()));
    }
    if path.is_dir() {
        return parse_playlist_directory(
            file_path,
            group_filter,
            channel_search,
            on_channel_parsed,
        );
    }

    log::info!("Parsing playlist: {}", file_path);
    let file = std::fs::File::open(path).map_err(AppError::Io)?;
    let estimated_channels = if group_filter.is_none() && channel_search.is_none() {
        file.metadata()
            .ok()
            .map(|m| ((m.len() as usize) / 200).min(500_000))
            .unwrap_or(0)
    } else {
        0
    };
    let reader = std::io::BufReader::with_capacity(64 * 1024, file);
    let playlist_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| file_path.to_string());
    let pattern = compile_channel_search_pattern(channel_search)?;

    parse_playlist_reader(
        reader,
        file_path,
        playlist_name,
        group_filter,
        &pattern,
        on_channel_parsed,
        estimated_channels,
    )
}

/// Parse M3U/M3U8 data from memory (used by fuzz targets and in-memory tests).
pub fn parse_m3u(
    input: &[u8],
    playlist_name: &str,
    group_filter: &Option<String>,
    channel_search: &Option<String>,
) -> Result<PlaylistPreview, AppError> {
    let pattern = compile_channel_search_pattern(channel_search)?;
    let estimated_channels = if group_filter.is_none() && channel_search.is_none() {
        (input.len() / 200).min(500_000)
    } else {
        0
    };
    let reader = std::io::Cursor::new(input);
    parse_playlist_reader(
        reader,
        "<memory>",
        playlist_name.to_string(),
        group_filter,
        &pattern,
        None,
        estimated_channels,
    )
}

fn parse_playlist_directory(
    dir_path: &str,
    group_filter: &Option<String>,
    channel_search: &Option<String>,
    on_channel_parsed: Option<&dyn Fn(ParseProgress)>,
) -> Result<PlaylistPreview, AppError> {
    let files = find_playlists_in_dir(dir_path)?;
    if files.is_empty() {
        return Err(AppError::FileNotFound(
            "No .m3u/.m3u8 files found in directory".to_string(),
        ));
    }

    let pattern = compile_channel_search_pattern(channel_search)?;
    let group_filter_lower = group_filter
        .as_deref()
        .map(str::trim)
        .map(str::to_lowercase);
    let group_filter_is_ascii = group_filter_lower.as_deref().is_some_and(str::is_ascii);

    let mut channels = Vec::new();
    let mut groups = HashSet::<String>::new();
    let mut source_index = 0usize;
    let mut live_count = 0usize;
    let mut movie_count = 0usize;
    let mut series_count = 0usize;
    let mut dispatcharr_limited_accounts = false;
    let mut parsed_progress = ParseProgress::default();
    let mut epg_sources: Vec<String> = Vec::new();
    let mut epg_sources_by_playlist = BTreeMap::new();

    for file in files {
        let last_reported = std::cell::Cell::new(ParseProgress::default());
        let base_progress = parsed_progress;
        let child_progress = |child_count: ParseProgress| {
            last_reported.set(child_count);
            if let Some(cb) = on_channel_parsed {
                cb(ParseProgress {
                    channels_found: base_progress.channels_found + child_count.channels_found,
                    live_found: base_progress.live_found + child_count.live_found,
                    movie_found: base_progress.movie_found + child_count.movie_found,
                    series_found: base_progress.series_found + child_count.series_found,
                });
            }
        };
        let parsed = parse_playlist_with_progress(&file, &None, &None, Some(&child_progress))?;
        let playlist_id = Path::new(&file)
            .strip_prefix(dir_path)
            .unwrap_or_else(|_| Path::new(&file))
            .to_string_lossy()
            .replace('\\', "/");
        for source in &parsed.epg_sources {
            if !epg_sources.contains(source) {
                epg_sources.push(source.clone());
            }
        }
        epg_sources_by_playlist.insert(playlist_id.clone(), parsed.epg_sources);
        let last = last_reported.get();
        parsed_progress = ParseProgress {
            channels_found: base_progress.channels_found + last.channels_found,
            live_found: base_progress.live_found + last.live_found,
            movie_found: base_progress.movie_found + last.movie_found,
            series_found: base_progress.series_found + last.series_found,
        };

        if parsed.channels.is_empty() {
            continue;
        }
        let playlist_group = format!("{PLAYLIST_GROUP_PREFIX}{playlist_id}");
        let playlist_group_matches_filter = group_filter_lower.as_deref().is_some_and(|selected| {
            eq_trimmed_lowercase(&playlist_group, selected, group_filter_is_ascii)
        });
        if !groups.contains(playlist_group.as_str()) {
            groups.insert(playlist_group);
        }

        for mut channel in parsed.channels {
            channel.playlist.clone_from(&playlist_id);
            if !groups.contains(channel.group.as_str()) {
                groups.insert(channel.group.clone());
            }

            let include_group = match group_filter_lower.as_deref() {
                Some(selected) => {
                    playlist_group_matches_filter
                        || eq_trimmed_lowercase(&channel.group, selected, group_filter_is_ascii)
                }
                None => true,
            };

            let include_search = if let Some(ref pat) = pattern {
                pat.is_match(&channel.name)?
            } else {
                true
            };

            channel.index = source_index;
            source_index += 1;

            if include_group && include_search {
                match channel.content_type {
                    ContentType::Live => live_count += 1,
                    ContentType::Movie => movie_count += 1,
                    ContentType::Series => series_count += 1,
                }
                if !dispatcharr_limited_accounts
                    && crate::engine::dispatcharr::dispatcharr_connection_limit(
                        &channel.extinf_line,
                    )
                    .is_some()
                {
                    dispatcharr_limited_accounts = true;
                }
                channels.push(channel);
            }
        }
    }

    let dir_name = Path::new(dir_path)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| dir_path.to_string());

    let mut sorted_groups: Vec<String> = groups.into_iter().collect();
    sorted_groups.sort();
    let (epg_sources, epg_sources_by_playlist) =
        epg_sources_for_channels(&epg_sources, &epg_sources_by_playlist, &channels);
    Ok(PlaylistPreview {
        file_path: dir_path.to_string(),
        file_name: dir_name,
        epg_sources,
        epg_sources_by_playlist,
        source_identity: None,
        saved_playlist_id: None,
        server_location: None,
        single_provider: false,
        xtream_max_connections: None,
        xtream_account_info: None,
        dispatcharr_connection: None,
        // Reopened Dispatcharr exports keep their account limits.
        dispatcharr_limited_accounts,
        total_channels: channels.len(),
        live_count,
        movie_count,
        series_count,
        groups: sorted_groups,
        channels,
    })
}

/// Find all .m3u/.m3u8 files in a directory.
pub fn find_playlists_in_dir(dir_path: &str) -> Result<Vec<String>, AppError> {
    let path = Path::new(dir_path);
    if !path.is_dir() {
        return Err(AppError::FileNotFound(format!(
            "Not a directory: {}",
            dir_path
        )));
    }

    let mut playlists = Vec::new();
    collect_playlists_recursive(path, &mut playlists, 0)?;

    Ok(playlists)
}

fn collect_playlists_recursive(
    path: &Path,
    playlists: &mut Vec<String>,
    depth: usize,
) -> Result<(), AppError> {
    if depth > MAX_PLAYLIST_DISCOVERY_DEPTH {
        return Err(AppError::Parse(format!(
            "Directory nesting exceeds maximum depth of {}",
            MAX_PLAYLIST_DISCOVERY_DEPTH
        )));
    }

    let mut entries: Vec<_> = std::fs::read_dir(path)
        .map_err(AppError::Io)?
        .filter_map(|e| e.ok())
        .collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let entry_path = entry.path();
        let file_type = entry.file_type().map_err(AppError::Io)?;
        if file_type.is_dir() {
            collect_playlists_recursive(&entry_path, playlists, depth + 1)?;
            continue;
        }

        if !file_type.is_file() {
            continue;
        }

        if let Some(ext) = entry_path.extension() {
            let ext_lower = ext.to_string_lossy().to_lowercase();
            if ext_lower == "m3u" || ext_lower == "m3u8" {
                playlists.push(entry_path.to_string_lossy().to_string());
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn escape_extinf_value_flattens_injected_lines_and_escapes_quotes() {
        assert_eq!(
            escape_extinf_value("News \\ \"HD\"\r\n#EXT-X-KEY"),
            "News \\\\ \\\"HD\\\"  #EXT-X-KEY"
        );
    }

    #[test]
    fn test_get_channel_name() {
        assert_eq!(get_channel_name("#EXTINF:-1,ESPN HD"), "ESPN HD");
        assert_eq!(
            get_channel_name("#EXTINF:-1 group-title=\"Sports\",BBC One"),
            "BBC One"
        );
        assert_eq!(
            get_channel_name(
                "#EXTINF:-1 tvg-name=\"News, International\" group-title=\"World\",Channel, HD"
            ),
            "Channel, HD"
        );
        assert_eq!(get_channel_name("not an extinf line"), "Unknown Channel");
    }

    #[test]
    fn test_get_group_name() {
        assert_eq!(
            get_group_name("#EXTINF:-1 group-title=\"Sports\",ESPN"),
            "Sports"
        );
        assert_eq!(
            get_group_name("#EXTINF:-1 group-title='Kids & Family',Cartoon"),
            "Kids & Family"
        );
        assert_eq!(
            get_group_name("#EXTINF:-1 group-title=Documentary,HistoryTV"),
            "Documentary"
        );
        assert_eq!(
            get_group_name("#EXTINF:-1 group-title = \"Sports Plus\",ESPN"),
            "Sports Plus"
        );
        assert_eq!(get_group_name("#EXTINF:-1,ESPN"), "Unknown Group");
    }

    #[test]
    fn test_detect_channel_language_prefers_attributes_then_prefixes() {
        assert_eq!(
            detect_channel_language(
                "FR: Sports",
                "FR | News Channel",
                "#EXTINF:-1 tvg-language=\"en\",Sample"
            ),
            Some("EN".to_string())
        );
        assert_eq!(
            detect_channel_language("AR ▎ Movies", "Sample Channel", "#EXTINF:-1,Sample"),
            Some("AR".to_string())
        );
        assert_eq!(
            detect_channel_language("Unknown", "EN | Sample Channel", "#EXTINF:-1,Sample"),
            Some("EN".to_string())
        );
    }

    #[test]
    fn test_extract_tvg_metadata_reads_extinf_attributes() {
        let extinf = "#EXTINF:-1 tvg-id=\"epg-1\" tvg-name=\"Channel Name\" tvg-logo=\"http://img/logo.png\" tvg-chno=\"101\",Channel Name";
        let (tvg_id, tvg_name, tvg_logo, tvg_chno) = extract_tvg_metadata(extinf);
        assert_eq!(tvg_id.as_deref(), Some("epg-1"));
        assert_eq!(tvg_name.as_deref(), Some("Channel Name"));
        assert_eq!(tvg_logo.as_deref(), Some("http://img/logo.png"));
        assert_eq!(tvg_chno.as_deref(), Some("101"));
    }

    #[test]
    fn test_parse_header_epg_sources_reads_both_keys_and_lists() {
        assert_eq!(
            parse_header_epg_sources("#EXTM3U x-tvg-url=\"http://epg.example.com/guide.xml.gz\""),
            vec!["http://epg.example.com/guide.xml.gz".to_string()]
        );

        let line =
            "#EXTM3U x-tvg-url=\"http://a/epg.xml\" url-tvg=\"http://a/epg.xml,http://b/epg.xml\"";
        assert_eq!(
            parse_header_epg_sources(line),
            vec![
                "http://a/epg.xml".to_string(),
                "http://b/epg.xml".to_string()
            ]
        );

        assert_eq!(
            parse_header_epg_sources(
                "#EXTM3U x-tvg-url=http://a/epg.xml,http://b/epg.xml url-tvg=http://c/epg.xml"
            ),
            vec![
                "http://a/epg.xml".to_string(),
                "http://b/epg.xml".to_string(),
                "http://c/epg.xml".to_string()
            ]
        );

        assert!(parse_header_epg_sources("#EXTM3U").is_empty());
        assert!(parse_header_epg_sources("#EXTM3U x-tvg-url=\"not-a-url\"").is_empty());
        assert_eq!(
            parse_header_epg_sources("#EXTM3U x-tvg-url=\"HTTPS://epg.example.com/guide.xml\""),
            vec!["HTTPS://epg.example.com/guide.xml".to_string()]
        );
        assert_eq!(
            parse_header_epg_sources(
                "#EXTM3U x-tvg-url=\"https://epg.example.com/xmltv.php?username=u&amp;password=p\""
            ),
            vec!["https://epg.example.com/xmltv.php?username=u&password=p".to_string()]
        );
    }

    #[test]
    fn test_parse_m3u_reads_epg_sources_from_a_bom_prefixed_header() {
        let playlist = "\u{feff}#EXTM3U x-tvg-url=\"http://epg.example.com/guide.xml\"\n\
#EXTINF:-1,Channel One\n\
http://example.com/one.m3u8\n";

        let parsed = parse_m3u(playlist.as_bytes(), "bom.m3u8", &None, &None)
            .expect("BOM-prefixed playlist should parse");

        assert_eq!(
            parsed.epg_sources,
            vec!["http://epg.example.com/guide.xml".to_string()]
        );
    }

    #[test]
    fn test_catchup_metadata_reads_explicit_attributes() {
        let attrs = parse_extinf_attributes(
            "#EXTINF:-1 catchup=\"shift\" catchup-days=\"7\" catchup-source=\"http://x/${start}\",Ch",
        );
        assert_eq!(
            catchup_metadata_from_attrs(&attrs),
            (
                Some("shift".to_string()),
                Some(7),
                Some("http://x/${start}".to_string())
            )
        );
    }

    #[test]
    fn test_catchup_metadata_infers_default_type_from_day_aliases() {
        let rec = parse_extinf_attributes("#EXTINF:-1 tvg-rec=\"3\",Ch");
        assert_eq!(
            catchup_metadata_from_attrs(&rec),
            (Some("default".to_string()), Some(3), None)
        );

        let timeshift = parse_extinf_attributes("#EXTINF:-1 timeshift=\"5\",Ch");
        assert_eq!(
            catchup_metadata_from_attrs(&timeshift),
            (Some("default".to_string()), Some(5), None)
        );

        let none = parse_extinf_attributes("#EXTINF:-1 group-title=\"News\",Ch");
        assert_eq!(catchup_metadata_from_attrs(&none), (None, None, None));

        let invalid_then_valid = parse_extinf_attributes(
            "#EXTINF:-1 catchup-days=\"0\" tvg-rec=\"invalid\" timeshift=\"7\",Ch",
        );
        assert_eq!(
            catchup_metadata_from_attrs(&invalid_then_valid),
            (Some("default".to_string()), Some(7), None)
        );
    }

    #[test]
    fn test_catchup_metadata_respects_disabled_and_zero_values() {
        for value in ["none", "no", "false", "off", "0", "disabled"] {
            let line = format!("#EXTINF:-1 catchup=\"{value}\" catchup-days=\"7\",Ch");
            let disabled = parse_extinf_attributes(&line);
            assert_eq!(catchup_metadata_from_attrs(&disabled), (None, None, None));
        }

        let zero_days = parse_extinf_attributes("#EXTINF:-1 catchup-days=\"0\",Ch");
        assert_eq!(catchup_metadata_from_attrs(&zero_days), (None, None, None));
    }

    #[test]
    fn test_get_channel_id() {
        assert_eq!(get_channel_id("http://example.com/live/123.ts"), "123");
        assert_eq!(get_channel_id("http://example.com/live/stream"), "stream");
        assert_eq!(get_channel_id(""), "Unknown");
    }

    #[test]
    fn test_parse_playlist_streaming_preserves_behavior() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-parser-streaming-{unique}.m3u8"));

        let playlist = "\
#EXTM3U x-tvg-url=\"http://epg.example.com/all.xml\"
#EXTINF:-1 group-title=\"Sports\",Channel One
#KODIPROP:inputstream=ffmpegdirect
http://example.com/one.m3u8
#EXTINF:-1 group-title=\"News\",Channel Two
http://example.com/two.m3u8
#EXTINF:-1 group-title=\"Sports\",No URL
#EXTINF:-1 group-title=\"Sports\",Channel Three
http://example.com/three.m3u8
";

        std::fs::write(&path, playlist).expect("playlist fixture should be writable");

        let group_filter = Some("Sports".to_string());
        let preview = parse_playlist(&path.to_string_lossy(), &group_filter, &None)
            .expect("streaming parser should parse fixture");

        assert_eq!(preview.total_channels, 2);
        assert_eq!(preview.live_count, 2);
        assert_eq!(preview.movie_count, 0);
        assert_eq!(preview.series_count, 0);
        assert_eq!(preview.channels[0].name, "Channel One");
        assert_eq!(
            preview.channels[0].metadata_lines,
            vec!["#KODIPROP:inputstream=ffmpegdirect"]
        );
        assert_eq!(preview.channels[1].name, "Channel Three");
        assert!(preview.groups.contains(&"Sports".to_string()));
        assert!(preview.groups.contains(&"News".to_string()));
        assert_eq!(
            preview.epg_sources,
            vec!["http://epg.example.com/all.xml".to_string()]
        );

        std::fs::remove_file(path).expect("fixture file should be removable");
    }

    #[test]
    fn test_filter_cached_preview_matches_filtered_parse() {
        let playlist = b"\
#EXTM3U
#EXTINF:-1 group-title=\"Sports\",Channel One
http://example.com/one.m3u8
#EXTINF:-1 group-title=\"News\",Channel Two
http://example.com/two.m3u8
#EXTINF:-1 group-title=\"Sports\",Channel Three
http://example.com/three.mp4
";
        let full =
            parse_m3u(playlist, "cached.m3u8", &None, &None).expect("full playlist should parse");
        let group_filter = Some(" sports ".to_string());
        let channel_search = Some("one|three".to_string());
        let derived = filter_playlist_preview(&full, &group_filter, &channel_search)
            .expect("cached preview should filter");
        let reparsed = parse_m3u(playlist, "cached.m3u8", &group_filter, &channel_search)
            .expect("filtered playlist should parse");

        assert_eq!(
            derived
                .channels
                .iter()
                .map(|channel| channel.index)
                .collect::<Vec<_>>(),
            reparsed
                .channels
                .iter()
                .map(|channel| channel.index)
                .collect::<Vec<_>>()
        );
        assert_eq!(derived.total_channels, reparsed.total_channels);
        assert_eq!(derived.live_count, reparsed.live_count);
        assert_eq!(derived.movie_count, reparsed.movie_count);
        assert_eq!(derived.series_count, reparsed.series_count);
        assert_eq!(derived.groups, reparsed.groups);
    }

    #[test]
    fn test_parse_playlist_keeps_stable_indices_across_filters() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-parser-stable-index-{unique}.m3u8"));

        let playlist = "\
#EXTM3U x-tvg-url=\"http://epg.example.com/all.xml\"
#EXTINF:-1 group-title=\"Sports\",Channel One
http://example.com/one.m3u8
#EXTINF:-1 group-title=\"News\",Channel Two
http://example.com/two.m3u8
#EXTINF:-1 group-title=\"Sports\",Channel Three
http://example.com/three.m3u8
";

        std::fs::write(&path, playlist).expect("playlist fixture should be writable");

        let unfiltered = parse_playlist(&path.to_string_lossy(), &None, &None)
            .expect("unfiltered parse should succeed");
        assert_eq!(
            unfiltered
                .channels
                .iter()
                .map(|c| c.index)
                .collect::<Vec<_>>(),
            vec![0, 1, 2]
        );

        let sports = parse_playlist(&path.to_string_lossy(), &Some("Sports".to_string()), &None)
            .expect("group filtered parse should succeed");
        assert_eq!(
            sports.channels.iter().map(|c| c.index).collect::<Vec<_>>(),
            vec![0, 2]
        );

        let searched = parse_playlist(&path.to_string_lossy(), &None, &Some("Three".to_string()))
            .expect("search filtered parse should succeed");
        assert_eq!(
            searched
                .channels
                .iter()
                .map(|c| c.index)
                .collect::<Vec<_>>(),
            vec![2]
        );

        std::fs::remove_file(path).expect("fixture file should be removable");
    }

    #[test]
    fn test_parse_playlist_directory_combines_sources_recursively() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("iptv-parser-dir-{unique}"));
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).expect("nested fixture dir should be created");

        let first = root.join("live.m3u8");
        let second = nested.join("live.m3u8");
        std::fs::write(
            &first,
            "\
#EXTM3U x-tvg-url=\"http://provider-a.example/epg.xml\"
#EXTINF:-1 group-title=\"Sports\",Alpha
http://example.com/alpha.m3u8
",
        )
        .expect("first fixture should be writable");
        std::fs::write(
            &second,
            "\
#EXTM3U x-tvg-url=\"http://provider-b.example/epg.xml\"
#EXTINF:-1 group-title=\"News\",Beta
http://example.com/beta.m3u8
",
        )
        .expect("second fixture should be writable");

        let preview = parse_playlist(&root.to_string_lossy(), &None, &None)
            .expect("directory parse should succeed");
        assert_eq!(preview.total_channels, 2);
        assert_eq!(
            preview
                .channels
                .iter()
                .map(|channel| channel.index)
                .collect::<Vec<_>>(),
            vec![0, 1]
        );
        assert_eq!(
            preview
                .channels
                .iter()
                .map(|channel| channel.playlist.clone())
                .collect::<Vec<_>>(),
            vec!["live.m3u8".to_string(), "nested/live.m3u8".to_string()]
        );
        assert!(preview.groups.contains(&"Sports".to_string()));
        assert!(preview.groups.contains(&"News".to_string()));
        assert!(preview.groups.contains(&"Playlist: live.m3u8".to_string()));
        assert!(
            preview
                .groups
                .contains(&"Playlist: nested/live.m3u8".to_string())
        );
        assert_eq!(
            preview.epg_sources_by_playlist.get("live.m3u8"),
            Some(&vec!["http://provider-a.example/epg.xml".to_string()])
        );
        assert_eq!(
            preview.epg_sources_by_playlist.get("nested/live.m3u8"),
            Some(&vec!["http://provider-b.example/epg.xml".to_string()])
        );

        let playlist_filtered = parse_playlist(
            &root.to_string_lossy(),
            &Some("Playlist: nested/live.m3u8".to_string()),
            &None,
        )
        .expect("playlist-filtered directory parse should succeed");
        assert_eq!(playlist_filtered.total_channels, 1);
        assert_eq!(playlist_filtered.channels[0].name, "Beta");
        assert_eq!(playlist_filtered.channels[0].index, 1);
        assert_eq!(
            playlist_filtered.epg_sources,
            vec!["http://provider-b.example/epg.xml".to_string()]
        );
        assert_eq!(playlist_filtered.epg_sources_by_playlist.len(), 1);
        assert_eq!(
            playlist_filtered
                .epg_sources_by_playlist
                .get("nested/live.m3u8"),
            Some(&vec!["http://provider-b.example/epg.xml".to_string()])
        );

        let cached_filtered = filter_playlist_preview(
            &preview,
            &Some("Playlist: nested/live.m3u8".to_string()),
            &None,
        )
        .expect("cached directory preview should filter");
        assert_eq!(cached_filtered.epg_sources, playlist_filtered.epg_sources);
        assert_eq!(
            cached_filtered.epg_sources_by_playlist,
            playlist_filtered.epg_sources_by_playlist
        );

        std::fs::remove_dir_all(root).expect("fixture directory should be removable");
    }

    #[test]
    fn test_parse_playlist_directory_reports_cumulative_progress() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("iptv-parser-progress-{unique}"));
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).expect("nested fixture dir should be created");

        let first = root.join("first.m3u8");
        let second = nested.join("second.m3u");
        std::fs::write(
            &first,
            "\
#EXTM3U
#EXTINF:-1 group-title=\"Sports\",Alpha
http://example.com/alpha.m3u8
",
        )
        .expect("first fixture should be writable");
        std::fs::write(
            &second,
            "\
#EXTM3U
#EXTINF:-1 group-title=\"News\",Beta
http://example.com/beta.m3u8
",
        )
        .expect("second fixture should be writable");

        let progress = std::cell::RefCell::new(Vec::new());
        let on_progress = |count: ParseProgress| progress.borrow_mut().push(count);
        parse_playlist_with_progress(&root.to_string_lossy(), &None, &None, Some(&on_progress))
            .expect("directory parse should succeed");

        assert_eq!(
            *progress.borrow(),
            vec![
                ParseProgress {
                    channels_found: 1,
                    live_found: 1,
                    movie_found: 0,
                    series_found: 0,
                },
                ParseProgress {
                    channels_found: 2,
                    live_found: 2,
                    movie_found: 0,
                    series_found: 0,
                },
            ]
        );

        std::fs::remove_dir_all(root).expect("fixture directory should be removable");
    }

    #[test]
    fn test_parse_playlist_progress_tracks_live_and_vod_counts() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("iptv-parser-mixed-progress-{unique}.m3u8"));
        std::fs::write(
            &path,
            "\
#EXTM3U
#EXTINF:-1 group-title=\"Live\",Live One
http://example.com/live.m3u8
#EXTINF:-1 group-title=\"Movies\",Movie One
http://example.com/movie/one.mp4
#EXTINF:-1 group-title=\"Series\",Series One
http://example.com/series/one.mkv
",
        )
        .expect("fixture should be writable");

        let progress = std::cell::RefCell::new(Vec::new());
        let on_progress = |count: ParseProgress| progress.borrow_mut().push(count);
        parse_playlist_with_progress(&path.to_string_lossy(), &None, &None, Some(&on_progress))
            .expect("mixed parse should succeed");

        assert_eq!(
            *progress.borrow(),
            vec![
                ParseProgress {
                    channels_found: 1,
                    live_found: 1,
                    movie_found: 0,
                    series_found: 0,
                },
                ParseProgress {
                    channels_found: 2,
                    live_found: 1,
                    movie_found: 1,
                    series_found: 0,
                },
                ParseProgress {
                    channels_found: 3,
                    live_found: 1,
                    movie_found: 1,
                    series_found: 1,
                },
            ]
        );

        std::fs::remove_file(path).expect("fixture should be removable");
    }

    #[test]
    fn test_parse_m3u_from_memory() {
        let payload =
            b"#EXTM3U\n#EXTINF:-1 tvg-id=\"epg-1\" tvg-name=\"Channel One HD\" tvg-logo=\"http://example.com/logo.png\" tvg-chno=\"42\" group-title=\"News\",Channel One\nhttp://example.com/live.m3u8\n";
        let parsed = parse_m3u(payload, "memory-playlist.m3u8", &None, &None)
            .expect("in-memory parser should succeed");

        assert_eq!(parsed.file_path, "<memory>");
        assert_eq!(parsed.file_name, "memory-playlist.m3u8");
        assert_eq!(parsed.total_channels, 1);
        assert_eq!(parsed.live_count, 1);
        assert_eq!(parsed.movie_count, 0);
        assert_eq!(parsed.series_count, 0);
        assert_eq!(parsed.channels[0].name, "Channel One");
        assert_eq!(parsed.channels[0].group, "News");
        assert_eq!(parsed.channels[0].language, None);
        assert_eq!(parsed.channels[0].tvg_id.as_deref(), Some("epg-1"));
        assert_eq!(
            parsed.channels[0].tvg_name.as_deref(),
            Some("Channel One HD")
        );
        assert_eq!(
            parsed.channels[0].tvg_logo.as_deref(),
            Some("http://example.com/logo.png")
        );
        assert_eq!(parsed.channels[0].tvg_chno.as_deref(), Some("42"));
        assert_eq!(parsed.channels[0].url, "http://example.com/live.m3u8");
    }

    #[test]
    fn test_parse_m3u_detects_language_from_group_and_name_prefixes() {
        let payload = b"#EXTM3U\n#EXTINF:-1 group-title=\"FR: Sports\",France Sports\nhttp://example.com/fr.m3u8\n#EXTINF:-1 group-title=\"Other\",EN | World News\nhttp://example.com/en.m3u8\n";

        let parsed = parse_m3u(payload, "languages.m3u8", &None, &None)
            .expect("in-memory parser should succeed");

        assert_eq!(parsed.total_channels, 2);
        assert_eq!(parsed.channels[0].language.as_deref(), Some("FR"));
        assert_eq!(parsed.channels[1].language.as_deref(), Some("EN"));
    }

    #[test]
    fn test_parse_m3u_supports_negative_lookahead_channel_search() {
        let payload = b"#EXTM3U\n#EXTINF:-1 group-title=\"Sports\",News Hour\nhttp://example.com/news.m3u8\n#EXTINF:-1 group-title=\"Sports\",Friday Event\nhttp://example.com/event.m3u8\n#EXTINF:-1 group-title=\"Sports\",PPV Main Event\nhttp://example.com/ppv.m3u8\n";
        let channel_search = Some("^(?!.*(event|ppv))".to_string());

        let parsed = parse_m3u(payload, "lookahead.m3u8", &None, &channel_search)
            .expect("negative lookahead search should succeed");

        assert_eq!(parsed.total_channels, 1);
        assert_eq!(parsed.channels[0].name, "News Hour");
    }

    #[test]
    fn test_parse_m3u_detects_live_movie_and_series_content_types() {
        let payload = b"#EXTM3U\n#EXTINF:-1 group-title=\"Live\",Live One\nhttp://server/user/pass/100\n#EXTINF:-1 group-title=\"Movies\",Movie One\nhttp://server/movie/user/pass/200.mp4\n#EXTINF:-1 group-title=\"Series\",Series One\nhttp://server/series/user/pass/300.mkv\n";

        let parsed =
            parse_m3u(payload, "content-types.m3u8", &None, &None).expect("parse should succeed");

        assert_eq!(parsed.total_channels, 3);
        assert_eq!(parsed.live_count, 1);
        assert_eq!(parsed.movie_count, 1);
        assert_eq!(parsed.series_count, 1);
        assert_eq!(parsed.channels[0].content_type, ContentType::Live);
        assert_eq!(parsed.channels[1].content_type, ContentType::Movie);
        assert_eq!(parsed.channels[2].content_type, ContentType::Series);
    }

    #[test]
    fn test_find_playlists_in_dir_enforces_depth_limit() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("iptv-parser-depth-{unique}"));
        std::fs::create_dir_all(&root).expect("root fixture dir should be created");

        let mut nested = root.clone();
        for level in 0..=MAX_PLAYLIST_DISCOVERY_DEPTH + 1 {
            nested = nested.join(format!("d{}", level));
            std::fs::create_dir_all(&nested).expect("nested fixture dir should be created");
        }
        std::fs::write(
            nested.join("too-deep.m3u8"),
            "#EXTM3U\n#EXTINF:-1,Deep\nhttp://example.com/deep.m3u8\n",
        )
        .expect("deep fixture file should be writable");

        let error = find_playlists_in_dir(&root.to_string_lossy())
            .expect_err("depth guard should reject deeply nested directories");
        assert!(
            error
                .to_string()
                .contains("Directory nesting exceeds maximum depth")
        );

        std::fs::remove_dir_all(root).expect("fixture directory should be removable");
    }

    #[test]
    fn test_parser_handles_adversarial_utf8_escapes_and_malformed_lines() {
        // Lone backslash before multi-byte UTF-8, unclosed quote, invalid UTF-8 bytes,
        // mixed-case attributes, duplicate attributes (first wins), escaped quotes, CRLF.
        let inputs: &[&[u8]] = &[
            b"#EXTINF:-1 tvg-name=\"\\\xc3\xa9\" group-title=\"A\\\"B\\\\C\",Ch \xc3\xa9\nhttp://example.com/1.ts\n",
            b"#EXTINF:-1 tvg-name=\"unclosed\\",
            b"#EXTINF:-1 tvg-name='unclosed\\\xf0\x9f\x93\xba",
            b"#EXTINF:-1 \xc2\xa0group-title=\"NBSP\",Test\r\nhttp://example.com/2.ts",
            b"\xff\xfe#EXTINF:-1 group-title=\"Bad\xffBytes\",Name\xff\nhttp://example.com/3.ts\n",
            b"#EXTINF:-1 GROUP-TITLE=\"First\" group-title=\"Second\" CATCHUP-DAYS=\"0\" TVG-REC=\"bad\" TIMESHIFT=\"5\" TVG-LANGUAGE=\"invalid\" LANG=\"german\",Ch\nhttp://example.com/4.ts\n",
            b"#EXTINF:-1 catchup=\"OFF\" catchup-days=\"7\",Disabled\nhttp://example.com/5.ts\n",
        ];

        for raw in inputs {
            let text = String::from_utf8_lossy(raw);
            let _ = parse_extinf_attributes(&text);
            let _ = get_channel_name(&text);
            let _ = get_group_name(&text);
            let _ = parse_m3u(raw, "adv.m3u8", &None, &None);
        }

        let escaped = parse_m3u(inputs[0], "esc.m3u8", &None, &None).expect("escaped parse");
        assert_eq!(escaped.channels.len(), 1);
        assert_eq!(escaped.channels[0].group, "A\"B\\C");
        assert_eq!(escaped.channels[0].tvg_name.as_deref(), Some("\\é"));
        assert_eq!(escaped.channels[0].name, "Ch é");

        let mixed = parse_m3u(inputs[5], "mixed.m3u8", &None, &None).expect("mixed parse");
        assert_eq!(mixed.channels.len(), 1);
        assert_eq!(mixed.channels[0].group, "First");
        assert_eq!(mixed.channels[0].catchup.as_deref(), Some("default"));
        assert_eq!(mixed.channels[0].catchup_days, Some(5));
        assert_eq!(mixed.channels[0].language.as_deref(), Some("DE"));

        let disabled = parse_m3u(inputs[6], "disabled.m3u8", &None, &None).expect("disabled parse");
        assert_eq!(disabled.channels[0].catchup, None);
        assert_eq!(disabled.channels[0].catchup_days, None);

        // Empty Dispatcharr stream-ID marker still agrees with `is_dispatcharr_row` (Live).
        let empty_dispatcharr = parse_m3u(
            b"#EXTINF:-1 x-dispatcharr-stream-id=\"\",VOD Looking\nhttp://example.com/movie/1.mp4\n",
            "disp.m3u8",
            &None,
            &None,
        )
        .expect("dispatcharr marker parse");
        assert_eq!(
            empty_dispatcharr.channels[0].content_type,
            ContentType::Live
        );

        // Uppercase Dispatcharr max-streams attribute must still trigger the
        // connection-limit check whenever `dispatcharr_connection_limit` matches.
        let uppercase_limit = parse_m3u(
            b"#EXTINF:-1 x-dispatcharr-account-id=\"7\" X-DISPATCHARR-MAX-STREAMS=\"1\",Title x-dispatcharr-max-streams\nhttp://example.com/live/7.ts\n",
            "disp-upper.m3u8",
            &None,
            &None,
        )
        .expect("uppercase dispatcharr limit parse");
        assert!(
            uppercase_limit.dispatcharr_limited_accounts,
            "single-file preview should detect uppercase X-DISPATCHARR-MAX-STREAMS"
        );
    }

    #[test]
    fn test_for_each_line_bytes_matches_read_line_across_small_buffers() {
        use std::io::{BufReader, Cursor};

        let cases: &[&str] = &[
            // Empty input and blank lines
            "",
            "\n",
            "\r\n",
            "\r\n\r\n\n",
            // Final line without trailing newline (short and multi-buffer)
            "tail",
            "tail-without-newline-crossing-multiple-small-buffers-0123456789",
            // Trailing CR without LF (both short and multi-buffer)
            "abc\r",
            "long-line-ending-with-bare-carriage-return-0123456789\r",
            // CRLF split right across a 5-byte boundary (`\r` at byte 4, `\n` at byte 5)
            "abcd\r\nefgh\r\n",
            // Multiple buffer crossings + CRLF + LF + empty lines + multi-byte UTF-8 split across boundaries
            concat!(
                "#EXTM3U\r\n",
                "\n",
                "#EXTINF:-1 tvg-name=\"Chaîne Café 📺 日本語\" group-title=\"Émissions\",Long Title Crossing Several Buffers 0123456789\r\n",
                "http://example.com/live/stream.ts\n",
                "\r\n",
                "#EXTINF:-1,Final UTF-8 🎬 without newline"
            ),
        ];

        for &input in cases {
            let mut expected = Vec::new();
            let mut std_reader = Cursor::new(input.as_bytes());
            let mut line_buf = String::new();
            loop {
                line_buf.clear();
                let read = std_reader
                    .read_line(&mut line_buf)
                    .expect("read_line should succeed");
                if read == 0 {
                    break;
                }
                let stripped = line_buf.strip_suffix('\n').unwrap_or(&line_buf);
                let stripped = stripped.strip_suffix('\r').unwrap_or(stripped);
                expected.push(stripped.as_bytes().to_vec());
            }

            for cap in [1usize, 2, 3, 5, 7, 13] {
                let reader = BufReader::with_capacity(cap, Cursor::new(input.as_bytes()));
                let mut actual = Vec::new();
                for_each_line_bytes(reader, |line| {
                    actual.push(line.to_vec());
                    Ok(())
                })
                .expect("for_each_line_bytes should succeed");

                assert_eq!(
                    actual, expected,
                    "mismatch for capacity={cap} on input={input:?}"
                );
            }
        }
    }

    #[test]
    fn for_each_line_bytes_retries_interrupted_reads() {
        struct InterruptOnce {
            inner: std::io::Cursor<&'static [u8]>,
            interrupted: bool,
        }
        impl std::io::Read for InterruptOnce {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if !self.interrupted {
                    self.interrupted = true;
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
                self.inner.read(buf)
            }
        }

        let reader = std::io::BufReader::new(InterruptOnce {
            inner: std::io::Cursor::new(b"#EXTM3U\nhttp://example.com/a\n"),
            interrupted: false,
        });
        let mut lines = Vec::new();
        for_each_line_bytes(reader, |line| {
            lines.push(line.to_vec());
            Ok(())
        })
        .expect("an interrupted read is retried");
        assert_eq!(
            lines,
            vec![b"#EXTM3U".to_vec(), b"http://example.com/a".to_vec()]
        );
    }
}
