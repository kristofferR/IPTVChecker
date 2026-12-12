//! XMLTV EPG store: streamed download with a disk cache, gzip-aware parsing,
//! and an in-memory programme index filtered to the playlist's tvg-ids so a
//! multi-hundred-MB provider guide does not balloon into memory.

use std::borrow::Cow;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use quick_xml::encoding::{DecodingReader, DetectedEncoding, detect_encoding};
use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::attributes::{Attribute, Attributes};
use quick_xml::events::{BytesRef, Event};
use quick_xml::name::QName;
use quick_xml::{Reader, XmlVersion};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

use crate::engine::remote_cache::PLAYLIST_DOWNLOAD_USER_AGENT;
use crate::error::AppError;

const EPG_CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const EPG_DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const EPG_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
/// Hard cap on a single downloaded guide; anything larger is a broken feed.
const EPG_MAX_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;
/// Prevent compressed XMLTV feeds from expanding without bound while parsing.
const EPG_MAX_DECOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024;
/// Missing XMLTV stop times use the following programme, or this fallback.
const EPG_MISSING_STOP_FALLBACK: i64 = 6 * 60 * 60;
/// Keep recently used EPG downloads bounded across distinct playlist sources.
const EPG_CACHE_MAX_BYTES: u64 = 5 * 1024 * 1024 * 1024;
/// Buffered I/O size for reading and gunzipping multi-hundred-MB guides.
const EPG_READ_BUF_CAPACITY: usize = 128 * 1024;
/// Buffered async write size for streaming EPG downloads to disk.
const EPG_WRITE_BUF_CAPACITY: usize = 256 * 1024;
/// Initial bytes inspected to detect UTF-8 vs non-UTF-8 encodings before parsing.
const ENCODING_PREFIX_PROBE_LEN: usize = 256;
/// Upper bound on non-whitespace bytes collected while streaming a padded `<?xml ...?>` declaration.
const MAX_COMPACT_XML_DECL_LEN: usize = 4096;
const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];
static NEXT_TEMP_FILE_ID: AtomicU64 = AtomicU64::new(0);

struct PartialEpgDownload {
    path: Option<PathBuf>,
}

impl PartialEpgDownload {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for PartialEpgDownload {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

struct LimitedReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: Read> LimitedReader<R> {
    fn new(inner: R, limit: u64) -> Self {
        Self {
            inner,
            remaining: limit,
        }
    }
}

impl<R: Read> Read for LimitedReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            let mut extra = [0u8; 1];
            return match self.inner.read(&mut extra)? {
                0 => Ok(0),
                _ => Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "EPG source exceeds decompressed size limit",
                )),
            };
        }
        let readable = buffer.len().min(self.remaining as usize);
        let read = self.inner.read(&mut buffer[..readable])?;
        self.remaining -= read as u64;
        Ok(read)
    }
}

/// One XMLTV programme; times are unix epoch seconds.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[ts(export)]
pub struct EpgProgramme {
    pub start: i64,
    pub stop: i64,
    pub title: String,
}

#[derive(Debug, Default, Clone)]
struct ChannelProgrammes {
    items: Vec<EpgProgramme>,
    /// Longest `stop - start` duration across `items`, enabling exact binary-search
    /// lower bounds on `[from, to)` overlap queries even when programmes vary in length.
    max_duration: u64,
}

#[derive(Debug, Default)]
pub struct EpgIndex {
    /// Nested as `source_identity -> tvg_id -> programmes` (sorted by `start`).
    sources: HashMap<String, HashMap<String, ChannelProgrammes>>,
}

impl EpgIndex {
    const OVERLAP_TOLERANCE_S: i64 = 60;

    pub fn channel_count(&self) -> usize {
        if self.sources.len() <= 1 {
            return self.sources.values().next().map_or(0, HashMap::len);
        }
        let mut ids = HashSet::new();
        for channels in self.sources.values() {
            ids.extend(channels.keys().map(String::as_str));
        }
        ids.len()
    }

    pub fn matched_channel_count(&self, tvg_ids: &[String]) -> usize {
        if self.sources.is_empty() || tvg_ids.is_empty() {
            return 0;
        }
        let mut seen = HashSet::with_capacity(tvg_ids.len());
        let mut matched = 0usize;
        for tvg_id in tvg_ids {
            if seen.insert(tvg_id.as_str())
                && self
                    .sources
                    .values()
                    .any(|channels| channels.contains_key(tvg_id.as_str()))
            {
                matched += 1;
            }
        }
        matched
    }

    pub fn programme_count(&self) -> usize {
        self.sources
            .values()
            .flat_map(HashMap::values)
            .map(|channel| channel.items.len())
            .sum()
    }

    pub fn has_channel(&self, tvg_id: &str) -> bool {
        self.sources
            .values()
            .any(|channels| channels.contains_key(tvg_id))
    }

    pub fn matched_channel_ids(&self) -> Vec<String> {
        self.sources
            .values()
            .flat_map(HashMap::keys)
            .cloned()
            .collect()
    }

    /// Programmes overlapping `[from, to)`, oldest first.
    pub fn programmes_for(&self, tvg_id: &str, from: i64, to: i64) -> Vec<EpgProgramme> {
        self.programmes_for_sources(&[], tvg_id, from, to)
    }

    fn overlapping_slice(channel: &ChannelProgrammes, from: i64, to: i64) -> &[EpgProgramme] {
        let items = &channel.items;
        let end_idx = items.partition_point(|programme| programme.start < to);
        if end_idx == 0 {
            return &[];
        }
        // Every item satisfies `stop - start <= max_duration`, so `start <= from - max_duration`
        // implies `stop <= from`, which cannot overlap `[from, to)`.
        let min_start = (from as i128) - (channel.max_duration as i128);
        let start_idx =
            items[..end_idx].partition_point(|programme| (programme.start as i128) <= min_start);
        &items[start_idx..end_idx]
    }

    pub fn programmes_for_sources(
        &self,
        sources: &[String],
        tvg_id: &str,
        from: i64,
        to: i64,
    ) -> Vec<EpgProgramme> {
        if sources.len() <= 1 {
            let source_key = sources.first().map_or("", String::as_str);
            let Some(channel) = self
                .sources
                .get(source_key)
                .and_then(|channels| channels.get(tvg_id))
            else {
                return Vec::new();
            };
            let candidates = Self::overlapping_slice(channel, from, to);
            let mut programmes = Vec::with_capacity(candidates.len());
            let mut last_stop = i64::MIN;
            for programme in candidates {
                if programme.stop <= from {
                    continue;
                }
                if programme.start < last_stop.saturating_sub(Self::OVERLAP_TOLERANCE_S) {
                    continue;
                }
                if programmes.last() == Some(programme) {
                    continue;
                }
                last_stop = last_stop.max(programme.stop);
                programmes.push(programme.clone());
            }
            return programmes;
        }

        let mut programmes = Vec::new();
        for source in sources {
            if let Some(channel) = self
                .sources
                .get(source.as_str())
                .and_then(|channels| channels.get(tvg_id))
            {
                for programme in Self::overlapping_slice(channel, from, to) {
                    if programme.stop > from {
                        programmes.push(programme.clone());
                    }
                }
            }
        }
        programmes.sort_by_key(|programme| programme.start);
        programmes.dedup();
        Self::drop_overlaps(&mut programmes);
        programmes
    }

    /// Guides sometimes list a slot twice with slightly different times (two
    /// listings merged, or a provider's own duplicates). Keep the earlier
    /// entry and drop anything that starts inside it; a minute of overlap is
    /// tolerated as rounding.
    fn drop_overlaps(programmes: &mut Vec<EpgProgramme>) {
        let mut last_stop = i64::MIN;
        programmes.retain(|programme| {
            if programme.start < last_stop.saturating_sub(Self::OVERLAP_TOLERANCE_S) {
                return false;
            }
            last_stop = last_stop.max(programme.stop);
            true
        });
    }

    pub fn merge(&mut self, other: EpgIndex) {
        for (source, other_channels) in other.sources {
            if other_channels.is_empty() {
                continue;
            }
            match self.sources.entry(source) {
                Entry::Vacant(entry) => {
                    // Brand-new source whose channels were already finalized when parsed.
                    entry.insert(other_channels);
                }
                Entry::Occupied(mut entry) => {
                    Self::merge_channel_map(entry.get_mut(), other_channels);
                }
            }
        }
    }

    fn merge_channel_map(
        target: &mut HashMap<String, ChannelProgrammes>,
        incoming: HashMap<String, ChannelProgrammes>,
    ) {
        for (tvg_id, mut channel) in incoming {
            match target.entry(tvg_id) {
                Entry::Vacant(ch_entry) => {
                    // Brand-new channel in this source, already finalized.
                    ch_entry.insert(channel);
                }
                Entry::Occupied(mut ch_entry) => {
                    let merged = ch_entry.get_mut();
                    merged.items.append(&mut channel.items);
                    Self::finalize_programmes(merged);
                }
            }
        }
    }

    pub fn merge_sources_from(
        &mut self,
        other: &Self,
        sources: &HashSet<String>,
        tvg_ids: &HashSet<String>,
    ) {
        for source in sources {
            let Some(other_channels) = other.sources.get(source.as_str()) else {
                continue;
            };
            let mut copied = HashMap::new();
            for (tvg_id, channel) in other_channels {
                if tvg_ids.contains(tvg_id) {
                    copied.insert(tvg_id.clone(), channel.clone());
                }
            }
            if copied.is_empty() {
                continue;
            }
            match self.sources.entry(source.clone()) {
                Entry::Vacant(entry) => {
                    entry.insert(copied);
                }
                Entry::Occupied(mut entry) => {
                    entry.get_mut().extend(copied);
                }
            }
        }
    }

    fn insert_parsed_channels(
        &mut self,
        source_identity: &str,
        mut incoming: HashMap<String, ChannelProgrammes>,
    ) {
        if incoming.is_empty() {
            return;
        }
        if let Some(existing) = self.sources.get_mut(source_identity) {
            for (tvg_id, mut channel) in incoming {
                match existing.entry(tvg_id) {
                    Entry::Vacant(ch_entry) => {
                        Self::finalize_programmes(&mut channel);
                        ch_entry.insert(channel);
                    }
                    Entry::Occupied(mut ch_entry) => {
                        let merged = ch_entry.get_mut();
                        merged.items.append(&mut channel.items);
                        Self::finalize_programmes(merged);
                    }
                }
            }
        } else {
            Self::finalize_channels(&mut incoming);
            self.sources.insert(source_identity.to_string(), incoming);
        }
    }

    fn finalize_channels(channels: &mut HashMap<String, ChannelProgrammes>) {
        for channel in channels.values_mut() {
            Self::finalize_programmes(channel);
        }
    }

    fn finalize_programmes(channel: &mut ChannelProgrammes) {
        let programmes = &mut channel.items;
        if !programmes.is_sorted_by_key(|programme| programme.start) {
            programmes.sort_by_key(|programme| programme.start);
        }
        // O(n) backward pass: for any programme omitting `stop` (sentinel `stop == start`),
        // inherit the next strictly greater `start` or fall back to EPG_MISSING_STOP_FALLBACK.
        let mut next_distinct_start: Option<i64> = None;
        let mut last_seen_start: Option<i64> = None;
        let mut max_duration = 0u64;
        for programme in programmes.iter_mut().rev() {
            let start = programme.start;
            if let Some(prev_start) = last_seen_start
                && prev_start > start
            {
                next_distinct_start = Some(prev_start);
            }
            last_seen_start = Some(start);
            if programme.stop == start {
                programme.stop = next_distinct_start
                    .unwrap_or_else(|| start.saturating_add(EPG_MISSING_STOP_FALLBACK));
            }
            max_duration = max_duration.max(programme.stop.abs_diff(start));
        }
        programmes.dedup();
        channel.max_duration = max_duration;
    }
}

/// Howard Hinnant's days-from-civil: days since 1970-01-01 for a Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146097 + day_of_era - 719468
}

#[inline]
fn parse_2_digits(bytes: &[u8]) -> i64 {
    ((bytes[0] - b'0') as i64) * 10 + (bytes[1] - b'0') as i64
}

#[inline]
fn parse_4_digits(bytes: &[u8]) -> i64 {
    ((bytes[0] - b'0') as i64) * 1000
        + ((bytes[1] - b'0') as i64) * 100
        + ((bytes[2] - b'0') as i64) * 10
        + (bytes[3] - b'0') as i64
}

/// Parse an XMLTV timestamp (`YYYYMMDDHHMMSS ±HHMM`, seconds and offset
/// optional) into unix epoch seconds. Timestamps without an offset are UTC.
pub fn parse_xmltv_time(raw: &str) -> Option<i64> {
    let raw_bytes = raw.as_bytes();
    let trimmed = if raw_bytes
        .first()
        .is_some_and(|b| !b.is_ascii_whitespace() && *b < 0x80)
        && raw_bytes
            .last()
            .is_some_and(|b| !b.is_ascii_whitespace() && *b < 0x80)
    {
        raw
    } else {
        raw.trim()
    };
    let bytes = trimmed.as_bytes();
    // The offset starts at the first space or sign after the date digits.
    let split = bytes
        .iter()
        .position(|&b| b == b' ' || b == b'+' || b == b'-');
    let (digits, offset) = match split {
        Some(position) if position >= 12 => {
            let tail = &bytes[position..];
            let offset_bytes =
                if tail.len() == 6 && tail[0] == b' ' && matches!(tail[1], b'+' | b'-') {
                    &tail[1..]
                } else {
                    trimmed[position..].trim().as_bytes()
                };
            (&bytes[..position], offset_bytes)
        }
        _ => (bytes, &b""[..]),
    };

    if digits.len() < 12 || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let year = parse_4_digits(&digits[0..4]);
    let month = parse_2_digits(&digits[4..6]);
    let day = parse_2_digits(&digits[6..8]);
    let hour = parse_2_digits(&digits[8..10]);
    let minute = parse_2_digits(&digits[10..12]);
    let second = if digits.len() >= 14 {
        parse_2_digits(&digits[12..14])
    } else {
        0
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 {
        return None;
    }

    let mut epoch =
        days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second;

    // Offset formats: "+0200", "-0530", "0200" (sign consumed by split above).
    if !offset.is_empty() {
        let (sign, body) = match offset[0] {
            b'-' => (-1, &offset[1..]),
            b'+' => (1, &offset[1..]),
            _ => (1, offset),
        };
        if body.len() == 4 && body.iter().all(u8::is_ascii_digit) {
            let hours = parse_2_digits(&body[0..2]);
            let minutes = parse_2_digits(&body[2..4]);
            epoch -= sign * (hours * 3_600 + minutes * 60);
        }
    }
    Some(epoch)
}

#[derive(Default)]
struct XmltvTimeCache {
    prev_stop_raw: [u8; 32],
    prev_stop_len: usize,
    prev_stop_ts: i64,
    last_date_raw: [u8; 8],
    has_last_date: bool,
    last_date_epoch: i64,
}

impl XmltvTimeCache {
    #[inline]
    fn parse_start(&mut self, raw: &[u8]) -> Option<i64> {
        if self.prev_stop_len > 0
            && raw.len() == self.prev_stop_len
            && raw == &self.prev_stop_raw[..self.prev_stop_len]
        {
            return Some(self.prev_stop_ts);
        }
        self.parse_bytes(raw)
    }

    #[inline]
    fn parse_stop(&mut self, raw: &[u8]) -> Option<i64> {
        let ts = self.parse_bytes(raw)?;
        if raw.len() <= self.prev_stop_raw.len() {
            self.prev_stop_raw[..raw.len()].copy_from_slice(raw);
            self.prev_stop_len = raw.len();
            self.prev_stop_ts = ts;
        } else {
            self.prev_stop_len = 0;
        }
        Some(ts)
    }

    #[inline]
    fn parse_bytes(&mut self, raw: &[u8]) -> Option<i64> {
        if !raw.is_ascii() {
            return std::str::from_utf8(raw).ok().and_then(parse_xmltv_time);
        }
        let bytes = raw.trim_ascii();
        let split = bytes
            .iter()
            .position(|&b| b == b' ' || b == b'+' || b == b'-');
        let (digits, offset) = match split {
            Some(position) if position >= 12 => {
                (&bytes[..position], bytes[position..].trim_ascii())
            }
            _ => (bytes, &b""[..]),
        };

        if digits.len() < 12 || !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }

        let date_epoch = if self.has_last_date && digits[0..8] == self.last_date_raw {
            self.last_date_epoch
        } else {
            let year = parse_4_digits(&digits[0..4]);
            let month = parse_2_digits(&digits[4..6]);
            let day = parse_2_digits(&digits[6..8]);
            if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
                return None;
            }
            let epoch = days_from_civil(year, month, day) * 86_400;
            self.last_date_raw.copy_from_slice(&digits[0..8]);
            self.last_date_epoch = epoch;
            self.has_last_date = true;
            epoch
        };

        let hour = parse_2_digits(&digits[8..10]);
        let minute = parse_2_digits(&digits[10..12]);
        if hour > 23 || minute > 59 {
            return None;
        }
        let second = if digits.len() >= 14 {
            parse_2_digits(&digits[12..14])
        } else {
            0
        };

        let mut epoch = date_epoch + hour * 3_600 + minute * 60 + second;

        if !offset.is_empty() {
            let (sign, body) = match offset[0] {
                b'-' => (-1, &offset[1..]),
                b'+' => (1, &offset[1..]),
                _ => (1, offset),
            };
            if body.len() == 4 && body.iter().all(u8::is_ascii_digit) {
                let hours = parse_2_digits(&body[0..2]);
                let minutes = parse_2_digits(&body[2..4]);
                epoch -= sign * (hours * 3_600 + minutes * 60);
            }
        }
        Some(epoch)
    }
}

#[derive(Clone, Copy)]
struct ProgrammeTagAttrs {
    channel: Option<(usize, usize)>,
    start: Option<(usize, usize)>,
    stop: Option<(usize, usize)>,
    end: usize,
    self_closing: bool,
}

#[derive(Default)]
struct ChannelRunState {
    parsed_channels: HashMap<String, ChannelProgrammes>,
    last_raw_channel: Vec<u8>,
    last_channel_decoded: String,
    last_channel_wanted: bool,
    has_last_channel: bool,
    pending_items: Vec<EpgProgramme>,
    ts_cache: XmltvTimeCache,
}

impl ChannelRunState {
    fn flush(&mut self) {
        if self.pending_items.is_empty() {
            return;
        }
        if let Some(existing) = self
            .parsed_channels
            .get_mut(self.last_channel_decoded.as_str())
        {
            existing.items.append(&mut self.pending_items);
        } else {
            self.parsed_channels.insert(
                self.last_channel_decoded.clone(),
                ChannelProgrammes {
                    items: std::mem::take(&mut self.pending_items),
                    max_duration: 0,
                },
            );
        }
    }

    /// Check whether `ch_raw` is wanted (using the single-channel run cache) and,
    /// if so, parse and validate `(start, stop)`.
    fn evaluate_programme(
        &mut self,
        ch_raw: Option<&[u8]>,
        start_raw: Option<&[u8]>,
        stop_raw: Option<&[u8]>,
        wanted: &HashSet<String>,
    ) -> Result<Option<(i64, Option<i64>)>, AppError> {
        let Some(ch_raw) = ch_raw else {
            return Ok(None);
        };
        let is_wanted = if self.has_last_channel && ch_raw == self.last_raw_channel.as_slice() {
            self.last_channel_wanted
        } else {
            self.flush();
            let channel = decode_attr_value(ch_raw)?;
            let matched = wanted.is_empty() || wanted.contains(channel.as_ref());
            self.last_raw_channel.clear();
            self.last_raw_channel.extend_from_slice(ch_raw);
            self.last_channel_decoded.clear();
            if matched {
                self.last_channel_decoded.push_str(channel.as_ref());
            }
            self.last_channel_wanted = matched;
            self.has_last_channel = true;
            matched
        };
        if !is_wanted {
            return Ok(None);
        }
        let start_ts = match start_raw {
            Some(raw)
                if memchr::memchr3(b'&', b'\r', b'\n', raw).is_none()
                    && memchr::memchr(b'\t', raw).is_none() =>
            {
                self.ts_cache.parse_start(raw)
            }
            Some(raw) => {
                let decoded = decode_attr_value(raw)?;
                parse_xmltv_time(decoded.as_ref())
            }
            None => None,
        };
        let stop_ts = match stop_raw {
            Some(raw)
                if memchr::memchr3(b'&', b'\r', b'\n', raw).is_none()
                    && memchr::memchr(b'\t', raw).is_none() =>
            {
                self.ts_cache.parse_stop(raw)
            }
            Some(raw) => {
                let decoded = decode_attr_value(raw)?;
                parse_xmltv_time(decoded.as_ref())
            }
            None => None,
        };
        if let Some(start_ts) = start_ts
            && stop_ts.is_none_or(|stop_ts| stop_ts > start_ts)
        {
            Ok(Some((start_ts, stop_ts)))
        } else {
            Ok(None)
        }
    }
}

#[derive(Default)]
struct TagStack {
    names: Vec<u8>,
    starts: Vec<usize>,
}

impl TagStack {
    #[inline]
    fn clear(&mut self) {
        self.names.clear();
        self.starts.clear();
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.starts.is_empty()
    }

    #[inline]
    fn push(&mut self, name: &[u8]) {
        self.starts.push(self.names.len());
        self.names.extend_from_slice(name);
    }

    #[inline]
    fn pop(&mut self) {
        if let Some(start) = self.starts.pop() {
            self.names.truncate(start);
        }
    }

    #[inline]
    fn pop_matching(&mut self, name: &[u8]) -> bool {
        let Some(&start) = self.starts.last() else {
            return false;
        };
        if &self.names[start..] == name {
            self.starts.pop();
            self.names.truncate(start);
            true
        } else {
            false
        }
    }
}

#[inline]
fn is_xml_ws(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

#[inline]
fn parse_end_tag_name(inner: &[u8]) -> Result<&[u8], AppError> {
    let name_end = inner
        .iter()
        .position(|&b| is_xml_ws(b))
        .unwrap_or(inner.len());
    if !inner[name_end..].iter().all(|&b| is_xml_ws(b)) {
        return Err(AppError::Other(
            "Failed to parse XMLTV: malformed end tag".to_string(),
        ));
    }
    Ok(&inner[..name_end])
}

enum ResolvedXmlEncoding {
    Utf8,
    /// UTF-16 (LE/BE, with or without BOM) — auto-detected by `DecodingReader`.
    Utf16,
    /// ASCII-compatible non-UTF-8 declared in `<?xml ... encoding="..."?>` (e.g. windows-1252).
    /// Carries the compact declaration bytes so `DecodingReader::set_encoding` can be applied
    /// before any body bytes are read.
    NonUtf8AsciiCompat(Vec<u8>),
}

/// Classify a complete `<?xml ...?>` declaration slice using `quick_xml`.
fn classify_xml_decl(decl_slice: &[u8]) -> Result<ResolvedXmlEncoding, AppError> {
    std::str::from_utf8(decl_slice)
        .map_err(|error| AppError::Other(format!("Failed to parse XMLTV: {error}")))?;
    let mut decl_reader = Reader::from_reader(decl_slice);
    let mut tmp_buf = Vec::new();
    match decl_reader.read_event_into(&mut tmp_buf) {
        Ok(Event::Decl(declaration)) => match declaration.encoder() {
            None => Ok(ResolvedXmlEncoding::Utf8),
            Some(encoding) if encoding.name() == "UTF-8" => Ok(ResolvedXmlEncoding::Utf8),
            Some(_) => Ok(ResolvedXmlEncoding::NonUtf8AsciiCompat(decl_slice.to_vec())),
        },
        Ok(_) => Ok(ResolvedXmlEncoding::Utf8),
        Err(error) => Err(AppError::Other(format!("Failed to parse XMLTV: {error}"))),
    }
}

#[inline]
fn push_xml10_text(out: &mut String, text: &str) {
    let bytes = text.as_bytes();
    if memchr::memchr(b'\r', bytes).is_none() {
        out.push_str(text);
        return;
    }
    let mut start = 0usize;
    while let Some(rel) = memchr::memchr(b'\r', &bytes[start..]) {
        let idx = start + rel;
        out.push_str(&text[start..idx]);
        out.push('\n');
        start = idx + 1;
        if bytes.get(start) == Some(&b'\n') {
            start += 1;
        }
    }
    out.push_str(&text[start..]);
}

/// Normalize an XML 1.0 attribute value, using a zero-alloc fast path when no
/// `&` or control whitespace is present and delegating to `quick_xml` otherwise
/// so entity errors and whitespace normalization match `quick_xml` identically.
fn decode_attr_value(raw: &[u8]) -> Result<Cow<'_, str>, AppError> {
    let s = std::str::from_utf8(raw)
        .map_err(|error| AppError::Other(format!("Failed to parse XMLTV: {error}")))?;
    if memchr::memchr3(b'&', b'\r', b'\n', raw).is_none() && memchr::memchr(b'\t', raw).is_none() {
        return Ok(Cow::Borrowed(s));
    }
    Ok(Attribute {
        key: QName(""),
        value: Cow::Borrowed(s),
    }
    .normalized_value(XmlVersion::Implicit1_0)
    .unwrap_or_default())
}

/// Replays the initial encoding-probe bytes ahead of `inner` when falling back
/// to `DecodingReader` for non-UTF-8 encodings.
struct PrefixChainReader<R> {
    prefix: Vec<u8>,
    pos: usize,
    inner: R,
}

impl<R: Read> Read for PrefixChainReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos < self.prefix.len() {
            let available = &self.prefix[self.pos..];
            let n = available.len().min(buf.len());
            buf[..n].copy_from_slice(&available[..n]);
            self.pos += n;
            return Ok(n);
        }
        self.inner.read(buf)
    }
}

/// Streaming zero-copy UTF-8 XMLTV scanner operating directly on a 128 KiB
/// sliding buffer. Validates every byte as UTF-8 on read (carrying incomplete
/// multi-byte code points across refills), enforces full open/close tag stack
/// matching even inside skipped subtrees, and delegates DOCTYPE and attribute
/// normalization edge cases to `quick_xml`.
struct FastXmltvScanner<R> {
    inner: R,
    buf: Vec<u8>,
    pos: usize,
    /// End of validated UTF-8 bytes in `buf` (`pos <= validated_end <= len`).
    validated_end: usize,
    len: usize,
    eof: bool,
    probe_invalid_utf8: bool,
}

impl<R: Read> FastXmltvScanner<R> {
    fn new(inner: R) -> Result<Self, AppError> {
        let mut scanner = Self {
            inner,
            buf: vec![0u8; EPG_READ_BUF_CAPACITY],
            pos: 0,
            validated_end: 0,
            len: 0,
            eof: false,
            probe_invalid_utf8: false,
        };
        scanner.fill_probe(ENCODING_PREFIX_PROBE_LEN)?;
        Ok(scanner)
    }

    // Probe raw bytes, recording UTF-8 errors without rejecting them until
    // the declaration has selected a decoder.
    fn fill_probe(&mut self, needed: usize) -> Result<(), AppError> {
        if self.buffered().len() < needed && !self.eof {
            // Retain any incomplete UTF-8 code point, even if the raw prologue
            // cursor has consumed its first bytes. Enforce validity only after
            // selecting UTF-8; other declared encodings may use those bytes.
            let discard = self.pos.min(self.validated_end);
            self.buf.copy_within(discard..self.len, 0);
            self.len -= discard;
            self.pos -= discard;
            self.validated_end -= discard;
            while self.len - self.pos < needed {
                match self.inner.read(&mut self.buf[self.len..]) {
                    Ok(0) => {
                        self.eof = true;
                        self.probe_invalid_utf8 |= self.validate_utf8_tail().is_err();
                        break;
                    }
                    Ok(n) => {
                        self.len += n;
                        if self.validate_utf8_tail().is_err() {
                            self.probe_invalid_utf8 = true;
                            self.validated_end = self.len;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        return Err(AppError::Other(format!("Failed to parse XMLTV: {error}")));
                    }
                }
            }
        }
        Ok(())
    }

    fn skip_encoding_prologue(&mut self) -> Result<(), AppError> {
        if self.buffered().starts_with(UTF8_BOM) {
            self.pos += UTF8_BOM.len();
        }
        loop {
            self.fill_probe(6)?;
            let bytes = self.buffered();
            let terminator: &[u8] = if bytes.starts_with(b"<!--") {
                self.pos += 4;
                b"-->"
            } else if bytes.starts_with(b"<?")
                && !(bytes.starts_with(b"<?xml")
                    && bytes.get(5).is_some_and(|&b| is_xml_ws(b) || b == b'?'))
            {
                self.pos += 2;
                b"?>"
            } else if bytes.first().is_some_and(|&b| is_xml_ws(b)) {
                self.pos += bytes.iter().take_while(|&&b| is_xml_ws(b)).count();
                continue;
            } else {
                return Ok(());
            };
            loop {
                self.fill_probe(terminator.len())?;
                if let Some(end) = memchr::memmem::find(self.buffered(), terminator) {
                    self.pos += end + terminator.len();
                    break;
                }
                if self.eof {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: unclosed prologue markup".to_string(),
                    ));
                }
                self.pos = self.len - (terminator.len() - 1);
            }
        }
    }

    /// Resolve whether the stream is UTF-8, UTF-16, or an ASCII-compatible
    /// non-UTF-8 encoding (e.g. windows-1252). If `<?xml` extends past the
    /// initial buffer, streams through it up to `?>` in O(1) memory while
    /// collapsing runs of whitespace so arbitrary padding never misclassifies
    /// the declared encoding.
    fn resolve_xml_encoding(&mut self) -> Result<ResolvedXmlEncoding, AppError> {
        let prefix = self.buffered();
        if prefix.is_empty() {
            return Ok(ResolvedXmlEncoding::Utf8);
        }
        if matches!(
            detect_encoding(prefix),
            Some(
                DetectedEncoding::Utf16BeBom
                    | DetectedEncoding::Utf16LeBom
                    | DetectedEncoding::Utf16BeLike
                    | DetectedEncoding::Utf16LeLike
            )
        ) || prefix.iter().take(4).any(|&b| b == 0)
        {
            return Ok(ResolvedXmlEncoding::Utf16);
        }
        self.skip_encoding_prologue()?;
        if !self.buffered().starts_with(b"<?xml") {
            return Ok(ResolvedXmlEncoding::Utf8);
        }

        // Fast path: complete `<?xml ...?>` already lies inside the initial buffer.
        let decl_start = self.pos;
        if let Some(rel_end) = self.buf[decl_start + 2..self.len]
            .windows(2)
            .position(|window| window == b"?>")
        {
            let decl_end = decl_start + rel_end + 4;
            return classify_xml_decl(&self.buf[decl_start..decl_end]);
        }

        // Streaming path: consume `<?xml ...?>` up to `?>` collapsing consecutive
        // unquoted XML whitespace so arbitrarily padded declarations resolve their
        // `encoding="..."` attribute in constant memory.
        let mut compact_decl = Vec::with_capacity(128);
        let mut in_quote: Option<u8> = None;
        let mut prev_was_ws = false;
        let mut prev_was_qmark = false;

        loop {
            for i in self.pos..self.len {
                let b = self.buf[i];
                if in_quote.is_none() && prev_was_qmark && b == b'>' {
                    compact_decl.push(b'>');
                    self.pos = i + 1;
                    return classify_xml_decl(&compact_decl);
                }
                prev_was_qmark = in_quote.is_none() && b == b'?';
                if let Some(q) = in_quote {
                    if b == q {
                        in_quote = None;
                    }
                    prev_was_ws = false;
                    if compact_decl.len() >= MAX_COMPACT_XML_DECL_LEN {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: oversized XML declaration".to_string(),
                        ));
                    }
                    compact_decl.push(b);
                } else if is_xml_ws(b) {
                    if !prev_was_ws {
                        prev_was_ws = true;
                        if compact_decl.len() >= MAX_COMPACT_XML_DECL_LEN {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: oversized XML declaration".to_string(),
                            ));
                        }
                        compact_decl.push(b' ');
                    }
                } else {
                    if b == b'"' || b == b'\'' {
                        in_quote = Some(b);
                    }
                    prev_was_ws = false;
                    if compact_decl.len() >= MAX_COMPACT_XML_DECL_LEN {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: oversized XML declaration".to_string(),
                        ));
                    }
                    compact_decl.push(b);
                }
            }

            self.pos = self.len;
            self.fill_probe(1)?;
            if self.eof {
                return Err(AppError::Other(
                    "Failed to parse XMLTV: unclosed XML declaration".to_string(),
                ));
            }
        }
    }

    fn buffered(&self) -> &[u8] {
        &self.buf[self.pos..self.len]
    }

    fn into_prefix_reader(mut self) -> PrefixChainReader<R> {
        self.buf.truncate(self.len);
        PrefixChainReader {
            prefix: self.buf,
            pos: self.pos,
            inner: self.inner,
        }
    }

    fn validate_utf8_tail(&mut self) -> std::io::Result<()> {
        if self.validated_end >= self.len {
            return Ok(());
        }
        match std::str::from_utf8(&self.buf[self.validated_end..self.len]) {
            Ok(_) => {
                self.validated_end = self.len;
                Ok(())
            }
            Err(error) if error.error_len().is_none() && !self.eof => {
                // Leave trailing 1..3 bytes of an incomplete multi-byte UTF-8
                // code point for the next read to complete.
                self.validated_end += error.valid_up_to();
                Ok(())
            }
            Err(error) => Err(std::io::Error::new(std::io::ErrorKind::InvalidData, error)),
        }
    }

    fn refill_io(&mut self) -> std::io::Result<usize> {
        let prev_avail = self.validated_end - self.pos;
        loop {
            if self.eof {
                self.validate_utf8_tail()?;
                return Ok(0);
            }
            let rem = self.len - self.pos;
            if rem > 0 && self.pos > 0 {
                self.buf.copy_within(self.pos..self.len, 0);
            }
            self.validated_end -= self.pos;
            self.pos = 0;
            self.len = rem;
            if self.len == self.buf.len() {
                let new_cap = self.buf.len().saturating_mul(2);
                self.buf.resize(new_cap, 0);
            }
            loop {
                match self.inner.read(&mut self.buf[self.len..]) {
                    Ok(0) => {
                        self.eof = true;
                        self.validate_utf8_tail()?;
                        return Ok((self.validated_end - self.pos).saturating_sub(prev_avail));
                    }
                    Ok(n) => {
                        self.len += n;
                        self.validate_utf8_tail()?;
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }
            let new_avail = self.validated_end - self.pos;
            if new_avail > prev_avail {
                return Ok(new_avail - prev_avail);
            }
        }
    }

    fn refill(&mut self) -> Result<usize, AppError> {
        self.refill_io()
            .map_err(|error| AppError::Other(format!("Failed to parse XMLTV: {error}")))
    }

    #[inline]
    fn ensure(&mut self, needed: usize) -> Result<bool, AppError> {
        while self.validated_end - self.pos < needed {
            if self.refill()? == 0 {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Advance `self.pos` to the next `<` byte, returning `Ok(true)` if found or
    /// `Ok(false)` at EOF.
    #[inline]
    fn skip_to_next_lt(&mut self) -> Result<bool, AppError> {
        loop {
            if let Some(rel) = memchr::memchr(b'<', &self.buf[self.pos..self.validated_end]) {
                self.pos += rel;
                return Ok(true);
            }
            self.pos = self.validated_end;
            if self.refill()? == 0 {
                return Ok(false);
            }
        }
    }

    /// Skip bytes until `first` followed immediately by `end` (e.g. `?>`).
    fn skip_until_2(&mut self, first: u8, end: u8) -> Result<bool, AppError> {
        let mut prev_was_first = false;
        loop {
            let slice = &self.buf[self.pos..self.validated_end];
            if !slice.is_empty() {
                match memchr::memchr(end, slice) {
                    Some(i) => {
                        let matched = if i == 0 {
                            prev_was_first
                        } else {
                            slice[i - 1] == first
                        };
                        self.pos += i + 1;
                        if matched {
                            return Ok(true);
                        }
                        prev_was_first = false;
                        continue;
                    }
                    None => {
                        prev_was_first = slice[slice.len() - 1] == first;
                        self.pos = self.validated_end;
                    }
                }
            }
            if self.refill()? == 0 {
                return Ok(false);
            }
        }
    }

    /// Skip bytes until two consecutive `rep` bytes followed by `end` (e.g. `-->` or `]]>`).
    fn skip_until_3(&mut self, rep: u8, end: u8) -> Result<bool, AppError> {
        let mut rep_run = 0usize;
        loop {
            let slice = &self.buf[self.pos..self.validated_end];
            if !slice.is_empty() {
                match memchr::memchr(end, slice) {
                    Some(i) => {
                        let matched = match i {
                            0 => rep_run >= 2,
                            1 => slice[0] == rep && rep_run >= 1,
                            _ => slice[i - 1] == rep && slice[i - 2] == rep,
                        };
                        self.pos += i + 1;
                        if matched {
                            return Ok(true);
                        }
                        rep_run = 0;
                        continue;
                    }
                    None => {
                        let slen = slice.len();
                        rep_run = if slen >= 2 && slice[slen - 1] == rep && slice[slen - 2] == rep {
                            2
                        } else if slice[slen - 1] == rep {
                            if slen == 1 { (rep_run + 1).min(2) } else { 1 }
                        } else {
                            0
                        };
                        self.pos = self.validated_end;
                    }
                }
            }
            if self.refill()? == 0 {
                return Ok(false);
            }
        }
    }

    /// Skip through the next unquoted `>`, respecting `'...'` and `"..."` quotes,
    /// carrying quote state and the preceding byte across refills in O(n) time
    /// and constant buffer space. Returns `Ok(Some(self_closing))` if `>` was
    /// found, or `Ok(None)` on EOF.
    fn skip_tag_end_from(
        &mut self,
        mut quote: Option<u8>,
        mut prev_byte: u8,
    ) -> Result<Option<bool>, AppError> {
        loop {
            let slice = &self.buf[self.pos..self.validated_end];
            if !slice.is_empty() {
                if let Some(q) = quote {
                    match memchr::memchr(q, slice) {
                        Some(i) => {
                            prev_byte = q;
                            quote = None;
                            self.pos += i + 1;
                            continue;
                        }
                        None => {
                            prev_byte = slice[slice.len() - 1];
                            self.pos = self.validated_end;
                        }
                    }
                } else {
                    match memchr::memchr3(b'>', b'"', b'\'', slice) {
                        Some(i) => {
                            let found = slice[i];
                            let before = if i == 0 { prev_byte } else { slice[i - 1] };
                            self.pos += i + 1;
                            if found == b'>' {
                                return Ok(Some(before == b'/'));
                            }
                            prev_byte = found;
                            quote = Some(found);
                            continue;
                        }
                        None => {
                            prev_byte = slice[slice.len() - 1];
                            self.pos = self.validated_end;
                        }
                    }
                }
            }
            if self.refill()? == 0 {
                return Ok(None);
            }
        }
    }

    /// Consume only XML whitespace up to the `>` closing an end tag, rejecting
    /// any non-whitespace junk (e.g. `</display-name junk>`).
    fn skip_closing_tag_ws_to_gt(&mut self) -> Result<bool, AppError> {
        loop {
            let slice = &self.buf[self.pos..self.validated_end];
            if !slice.is_empty() {
                for (i, &b) in slice.iter().enumerate() {
                    if b == b'>' {
                        self.pos += i + 1;
                        return Ok(true);
                    }
                    if !is_xml_ws(b) {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: malformed end tag".to_string(),
                        ));
                    }
                }
                self.pos = self.validated_end;
            }
            if self.refill()? == 0 {
                return Ok(false);
            }
        }
    }

    /// Skip `<!-- ... -->` or `<![CDATA[ ... ]]>` inside an element after `<!` has been consumed.
    fn skip_bang_in_element(&mut self) -> Result<bool, AppError> {
        if !self.ensure(1)? {
            return Ok(false);
        }
        let first = self.buf[self.pos];
        match first {
            b'-' => {
                if !self.ensure(2)? {
                    return Ok(false);
                }
                if self.buf[self.pos + 1] != b'-' {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: unexpected markup declaration".to_string(),
                    ));
                }
                self.pos += 2;
                self.skip_until_3(b'-', b'>')
            }
            b'[' => {
                if !self.ensure(7)? {
                    return Ok(false);
                }
                if &self.buf[self.pos..self.pos + 7] != b"[CDATA[" {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: unexpected markup declaration".to_string(),
                    ));
                }
                self.pos += 7;
                self.skip_until_3(b']', b'>')
            }
            _ => Err(AppError::Other(
                "Failed to parse XMLTV: unexpected markup declaration".to_string(),
            )),
        }
    }

    /// Ensure the opening tag's name (starting at `self.pos + 1`) and its
    /// immediate delimiter (`>`, `/`, or XML whitespace) lie in `self.buf`,
    /// returning `(name_start, name_end)` while keeping `self.pos` at `<`.
    fn peek_open_tag_name(&mut self) -> Result<(usize, usize), AppError> {
        let mut scan_rel = 1usize;
        loop {
            let start = self.pos;
            let slice = &self.buf[start + scan_rel..self.validated_end];
            for (i, &b) in slice.iter().enumerate() {
                if matches!(b, b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n') {
                    let name_start = start + 1;
                    let name_end = start + scan_rel + i;
                    if name_end == name_start {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: empty tag name".to_string(),
                        ));
                    }
                    return Ok((name_start, name_end));
                }
            }
            scan_rel += slice.len();
            if self.refill()? == 0 {
                return Err(AppError::Other(
                    "Failed to parse XMLTV: unclosed tag".to_string(),
                ));
            }
        }
    }

    /// Finish consuming an opening tag whose name ended at `delim_pos`
    /// (`self.buf[delim_pos]` is `>`, `/`, or XML whitespace), streaming any
    /// attributes in constant buffer space. Returns `Ok(self_closing)`.
    fn finish_open_tag_from(&mut self, delim_pos: usize) -> Result<bool, AppError> {
        match self.buf[delim_pos] {
            b'>' => {
                self.pos = delim_pos + 1;
                Ok(false)
            }
            b'/' => {
                self.pos = delim_pos + 1;
                if !self.ensure(1)? {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: unclosed tag".to_string(),
                    ));
                }
                if self.buf[self.pos] != b'>' {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: malformed empty tag".to_string(),
                    ));
                }
                self.pos += 1;
                Ok(true)
            }
            delim => {
                self.pos = delim_pos + 1;
                self.skip_tag_end_from(None, delim)?.ok_or_else(|| {
                    AppError::Other("Failed to parse XMLTV: unclosed tag".to_string())
                })
            }
        }
    }

    /// Ensure the complete tag starting at `self.pos` (`self.buf[self.pos] == b'<'`)
    /// is contiguous in `self.buf`, returning `(start, end)` where `buf[end] == b'>'`.
    fn read_tag_bounds(&mut self) -> Result<(usize, usize), AppError> {
        let mut scan_rel = 1usize;
        let mut quote: Option<u8> = None;
        loop {
            let start = self.pos;
            let slice = &self.buf[start + scan_rel..self.validated_end];
            if !slice.is_empty() {
                if let Some(q) = quote {
                    match memchr::memchr(q, slice) {
                        Some(i) => {
                            scan_rel += i + 1;
                            quote = None;
                            continue;
                        }
                        None => {
                            scan_rel += slice.len();
                        }
                    }
                } else {
                    match memchr::memchr3(b'>', b'"', b'\'', slice) {
                        Some(i) => {
                            let found = slice[i];
                            let abs = start + scan_rel + i;
                            if found == b'>' {
                                return Ok((start, abs));
                            }
                            scan_rel += i + 1;
                            quote = Some(found);
                            continue;
                        }
                        None => {
                            scan_rel += slice.len();
                        }
                    }
                }
            }
            if self.refill()? == 0 {
                return Err(AppError::Other(
                    "Failed to parse XMLTV: unclosed tag".to_string(),
                ));
            }
        }
    }

    /// Skip the entire body of an open `root_tag` element including its matching
    /// `</root_tag...>` closing tag while validating every nested open/close tag
    /// pair against `stack`. With `programme_wrappers`, stop before a nested
    /// programme and transfer its ancestors so the caller can dispatch it.
    fn skip_element(
        &mut self,
        root_tag: &[u8],
        stack: &mut TagStack,
        mut programme_wrappers: Option<&mut TagStack>,
    ) -> Result<bool, AppError> {
        stack.clear();

        loop {
            let len = self.validated_end;
            let mut p = self.pos;
            let mut need_refill = false;

            loop {
                let slice = &self.buf[..len];
                let Some(rel) = memchr::memchr(b'<', &slice[p..len]) else {
                    self.pos = len;
                    need_refill = true;
                    break;
                };
                p += rel;
                if p + 2 > len {
                    self.pos = p;
                    need_refill = true;
                    break;
                }
                match slice[p + 1] {
                    b'/' => {
                        let name_start = p + 2;
                        let mut q = name_start;
                        while q < len && slice[q] != b'>' && !is_xml_ws(slice[q]) {
                            q += 1;
                        }
                        if q >= len {
                            self.pos = p;
                            need_refill = true;
                            break;
                        }
                        let name = &slice[name_start..q];
                        if stack.is_empty() {
                            if name != root_tag {
                                return Err(AppError::Other(
                                    "Failed to parse XMLTV: mismatched end tag".to_string(),
                                ));
                            }
                            if slice[q] == b'>' {
                                self.pos = q + 1;
                                return Ok(true);
                            }
                            self.pos = q + 1;
                            return self.skip_closing_tag_ws_to_gt();
                        }
                        if !stack.pop_matching(name) {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: mismatched end tag".to_string(),
                            ));
                        }
                        if slice[q] == b'>' {
                            p = q + 1;
                        } else {
                            self.pos = q + 1;
                            if !self.skip_closing_tag_ws_to_gt()? {
                                return Ok(false);
                            }
                            break;
                        }
                    }
                    b'!' => {
                        self.pos = p + 2;
                        if !self.skip_bang_in_element()? {
                            return Ok(false);
                        }
                        break;
                    }
                    b'?' => {
                        self.pos = p + 2;
                        if !self.skip_until_2(b'?', b'>')? {
                            return Ok(false);
                        }
                        break;
                    }
                    _ => {
                        let name_start = p + 1;
                        let mut q = name_start;
                        while q < len
                            && !matches!(slice[q], b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
                        {
                            q += 1;
                        }
                        if q >= len {
                            self.pos = p;
                            need_refill = true;
                            break;
                        }
                        if q == name_start {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: empty tag name".to_string(),
                            ));
                        }
                        if &slice[name_start..q] == b"programme"
                            && let Some(wrappers) = programme_wrappers.as_mut()
                        {
                            // Resume normal dispatch at a nested listing while
                            // retaining the skipped ancestors for end-tag checks.
                            wrappers.push(root_tag);
                            let offset = wrappers.names.len();
                            wrappers
                                .starts
                                .extend(stack.starts.iter().map(|start| offset + start));
                            wrappers.names.extend_from_slice(&stack.names);
                            self.pos = p;
                            return Ok(true);
                        }
                        match slice[q] {
                            b'>' => {
                                stack.push(&slice[name_start..q]);
                                p = q + 1;
                            }
                            b'/' => {
                                if q + 1 >= len {
                                    self.pos = p;
                                    need_refill = true;
                                    break;
                                }
                                if slice[q + 1] != b'>' {
                                    return Err(AppError::Other(
                                        "Failed to parse XMLTV: malformed empty tag".to_string(),
                                    ));
                                }
                                p = q + 2;
                            }
                            _ => {
                                let mut gt = q + 1;
                                let mut quote = 0u8;
                                let mut found_gt = false;
                                while gt < len {
                                    let b = slice[gt];
                                    if quote == 0 {
                                        if b == b'>' {
                                            found_gt = true;
                                            break;
                                        }
                                        if b == b'"' || b == b'\'' {
                                            quote = b;
                                        }
                                        gt += 1;
                                    } else if let Some(rel_q) =
                                        memchr::memchr(quote, &slice[gt..len])
                                    {
                                        gt += rel_q + 1;
                                        quote = 0;
                                    } else {
                                        break;
                                    }
                                }
                                if !found_gt {
                                    // Stream past the remainder of this opening tag's attributes
                                    // in O(n) time and constant buffer space instead of retaining
                                    // the whole tag in `self.buf`.
                                    let initial_quote = if quote == 0 { None } else { Some(quote) };
                                    let initial_prev = slice[len - 1];
                                    stack.push(&slice[name_start..q]);
                                    self.pos = len;
                                    let Some(self_closing) =
                                        self.skip_tag_end_from(initial_quote, initial_prev)?
                                    else {
                                        return Ok(false);
                                    };
                                    if self_closing {
                                        stack.pop();
                                    }
                                    break;
                                }
                                if slice[gt - 1] != b'/' {
                                    stack.push(&slice[name_start..q]);
                                }
                                p = gt + 1;
                            }
                        }
                    }
                }
            }

            if need_refill && self.refill()? == 0 {
                self.pos = self.validated_end;
                return Ok(false);
            }
        }
    }

    /// Read a `<![CDATA[ ... ]]>` body (after `<![CDATA[` has been consumed)
    /// into `out`, normalizing `\r\n`/`\r` to `\n`.
    fn read_cdata_into(&mut self, out: &mut String) -> Result<bool, AppError> {
        loop {
            let slice = &self.buf[self.pos..self.validated_end];
            if let Some(rel) = memchr::memmem::find(slice, b"]]>") {
                let text = std::str::from_utf8(&slice[..rel])
                    .map_err(|error| AppError::Other(format!("Failed to parse XMLTV: {error}")))?;
                push_xml10_text(out, text);
                self.pos += rel + 3;
                return Ok(true);
            }
            // Leave trailing bytes in case `]]>` or `\r\n` straddles a refill boundary
            // (backing up to a UTF-8 char boundary if needed).
            if slice.len() > 2 {
                let mut safe = slice.len() - 2;
                while safe > 0 && (slice[safe] & 0b1100_0000) == 0b1000_0000 {
                    safe -= 1;
                }
                if safe > 0 && slice[safe - 1] == b'\r' {
                    safe -= 1;
                }
                if safe > 0 {
                    let text = std::str::from_utf8(&slice[..safe]).map_err(|error| {
                        AppError::Other(format!("Failed to parse XMLTV: {error}"))
                    })?;
                    push_xml10_text(out, text);
                    self.pos += safe;
                }
            }
            if self.refill()? == 0 {
                return Ok(false);
            }
        }
    }

    /// Read text, CDATA, and entity references inside an open `<title ...>` until
    /// its matching `</title>` into `out`, validating nested open/close tags and
    /// resolving arbitrary-length numeric character references in O(n) time.
    fn read_title_into(
        &mut self,
        out: &mut String,
        ref_buf: &mut Vec<u8>,
        stack: &mut TagStack,
    ) -> Result<bool, AppError> {
        out.clear();
        stack.clear();

        loop {
            let slice = &self.buf[self.pos..self.validated_end];
            if slice.is_empty() {
                if self.refill()? == 0 {
                    return Ok(false);
                }
                continue;
            }
            match memchr::memchr2(b'<', b'&', slice) {
                None => {
                    // Leave a trailing `\r` in case `\r\n` straddles the refill boundary.
                    let emit_len = if slice.last() == Some(&b'\r') && !self.eof {
                        slice.len() - 1
                    } else {
                        slice.len()
                    };
                    if emit_len > 0 {
                        let text = std::str::from_utf8(&slice[..emit_len]).map_err(|error| {
                            AppError::Other(format!("Failed to parse XMLTV: {error}"))
                        })?;
                        push_xml10_text(out, text);
                        self.pos += emit_len;
                    }
                    if self.refill()? == 0 {
                        let rem = &self.buf[self.pos..self.validated_end];
                        if !rem.is_empty() {
                            let text = std::str::from_utf8(rem).map_err(|error| {
                                AppError::Other(format!("Failed to parse XMLTV: {error}"))
                            })?;
                            push_xml10_text(out, text);
                            self.pos = self.validated_end;
                        }
                        return Ok(false);
                    }
                }
                Some(rel) => {
                    if rel > 0 {
                        let text = std::str::from_utf8(&slice[..rel]).map_err(|error| {
                            AppError::Other(format!("Failed to parse XMLTV: {error}"))
                        })?;
                        push_xml10_text(out, text);
                        self.pos += rel;
                    }
                    if self.buf[self.pos] == b'&' {
                        // Scan forward once through `;`, `&`, `<`, or EOF (linear O(n)
                        // even on repeated bare `&`, supporting arbitrary-length numeric refs).
                        self.pos += 1;
                        ref_buf.clear();
                        let mut closed_semi = false;
                        loop {
                            let avail = &self.buf[self.pos..self.validated_end];
                            if avail.is_empty() {
                                if self.refill()? == 0 {
                                    break;
                                }
                                continue;
                            }
                            match memchr::memchr3(b';', b'&', b'<', avail) {
                                Some(i) => {
                                    let delim = avail[i];
                                    if ref_buf.is_empty() && delim == b';' {
                                        let ent =
                                            std::str::from_utf8(&avail[..i]).map_err(|error| {
                                                AppError::Other(format!(
                                                    "Failed to parse XMLTV: {error}"
                                                ))
                                            })?;
                                        if let Ok(Some(ch)) = BytesRef::new(ent).resolve_char_ref()
                                        {
                                            out.push(ch);
                                        } else if let Some(val) = resolve_predefined_entity(ent) {
                                            out.push_str(val);
                                        } else {
                                            out.push('&');
                                            push_xml10_text(out, ent);
                                            out.push(';');
                                        }
                                        self.pos += i + 1;
                                        closed_semi = true;
                                        break;
                                    }
                                    ref_buf.extend_from_slice(&avail[..i]);
                                    if delim == b';' {
                                        self.pos += i + 1;
                                        closed_semi = true;
                                    } else {
                                        self.pos += i;
                                    }
                                    break;
                                }
                                None => {
                                    ref_buf.extend_from_slice(avail);
                                    self.pos = self.validated_end;
                                    if self.refill()? == 0 {
                                        break;
                                    }
                                }
                            }
                        }
                        if !ref_buf.is_empty() || !closed_semi {
                            let ent = std::str::from_utf8(ref_buf).map_err(|error| {
                                AppError::Other(format!("Failed to parse XMLTV: {error}"))
                            })?;
                            if closed_semi {
                                if let Ok(Some(ch)) = BytesRef::new(ent).resolve_char_ref() {
                                    out.push(ch);
                                } else if let Some(val) = resolve_predefined_entity(ent) {
                                    out.push_str(val);
                                } else {
                                    out.push('&');
                                    push_xml10_text(out, ent);
                                    out.push(';');
                                }
                            } else {
                                out.push('&');
                                push_xml10_text(out, ent);
                            }
                        }
                    } else {
                        // Positioned at `<`.
                        if !self.ensure(2)? {
                            return Ok(false);
                        }
                        match self.buf[self.pos + 1] {
                            b'/' => {
                                let (start, end) = self.read_tag_bounds()?;
                                let name = parse_end_tag_name(&self.buf[start + 2..end])?;
                                if stack.is_empty() {
                                    if name != b"title" {
                                        return Err(AppError::Other(
                                            "Failed to parse XMLTV: mismatched end tag".to_string(),
                                        ));
                                    }
                                    self.pos = end + 1;
                                    return Ok(true);
                                }
                                if !stack.pop_matching(name) {
                                    return Err(AppError::Other(
                                        "Failed to parse XMLTV: mismatched end tag".to_string(),
                                    ));
                                }
                                self.pos = end + 1;
                            }
                            b'!' => {
                                self.pos += 2;
                                if self.ensure(7)?
                                    && &self.buf[self.pos..self.pos + 7] == b"[CDATA["
                                {
                                    self.pos += 7;
                                    if !self.read_cdata_into(out)? {
                                        return Ok(false);
                                    }
                                } else if !self.skip_bang_in_element()? {
                                    return Ok(false);
                                }
                            }
                            b'?' => {
                                self.pos += 2;
                                if !self.skip_until_2(b'?', b'>')? {
                                    return Ok(false);
                                }
                            }
                            _ => {
                                let (name_start, name_end) = self.peek_open_tag_name()?;
                                stack.push(&self.buf[name_start..name_end]);
                                let self_closing = self.finish_open_tag_from(name_end)?;
                                if self_closing {
                                    stack.pop();
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// Single-pass fast parser for `<programme ...>` when the full opening tag
    /// lies inside the current validated buffer.
    #[inline]
    fn try_parse_programme_tag_fast(&self) -> Option<ProgrammeTagAttrs> {
        let len = self.validated_end;
        let start = self.pos;
        if start + 11 > len {
            return None;
        }
        let slice = &self.buf[..len];
        if &slice[start..start + 10] != b"<programme" || !is_xml_ws(slice[start + 10]) {
            return None;
        }
        let mut p = start + 11;
        let mut channel = None;
        let mut start_range = None;
        let mut stop_range = None;

        loop {
            while p < len && is_xml_ws(slice[p]) {
                p += 1;
            }
            if p >= len {
                return None;
            }
            let b = slice[p];
            if b == b'>' {
                return Some(ProgrammeTagAttrs {
                    channel,
                    start: start_range,
                    stop: stop_range,
                    end: p,
                    self_closing: false,
                });
            }
            if b == b'/' {
                return if p + 1 < len && slice[p + 1] == b'>' {
                    Some(ProgrammeTagAttrs {
                        channel,
                        start: start_range,
                        stop: stop_range,
                        end: p + 1,
                        self_closing: true,
                    })
                } else {
                    None
                };
            }
            let key_start = p;
            while p < len && !is_xml_ws(slice[p]) && !matches!(slice[p], b'=' | b'>' | b'/' | b'<')
            {
                p += 1;
            }
            let key = &slice[key_start..p];
            while p < len && is_xml_ws(slice[p]) {
                p += 1;
            }
            if p >= len || slice[p] != b'=' {
                return None;
            }
            p += 1;
            while p < len && is_xml_ws(slice[p]) {
                p += 1;
            }
            if p >= len {
                return None;
            }
            let quote = slice[p];
            if quote != b'"' && quote != b'\'' {
                return None;
            }
            p += 1;
            let val_start = p;
            let rel_end = memchr::memchr(quote, &slice[p..len])?;
            let val_end = p + rel_end;
            p = val_end + 1;

            match key {
                b"channel" => {
                    channel.get_or_insert((val_start, val_end));
                }
                b"start" => {
                    start_range.get_or_insert((val_start, val_end));
                }
                b"stop" => {
                    stop_range.get_or_insert((val_start, val_end));
                }
                _ => {}
            }
        }
    }

    /// Read inside a kept `<programme ...>` until `</programme>` is consumed,
    /// returning the first non-empty trimmed `<title>` if present.
    fn read_programme_title(
        &mut self,
        title_buf: &mut String,
        ref_buf: &mut Vec<u8>,
        stack: &mut TagStack,
        cdata_end: &memchr::memmem::Finder<'_>,
    ) -> Result<Option<Option<String>>, AppError> {
        // Fast path: `<title ...>plain or CDATA</title>` immediately after `<programme ...>`.
        let len = self.validated_end;
        let mut p = self.pos;
        while p < len && is_xml_ws(self.buf[p]) {
            p += 1;
        }
        if p + 7 < len
            && &self.buf[p..p + 6] == b"<title"
            && (self.buf[p + 6] == b'>' || is_xml_ws(self.buf[p + 6]))
        {
            let mut tag_p = p + 6;
            let mut title_open_end = None;
            let mut quote = 0u8;
            while tag_p < len {
                let b = self.buf[tag_p];
                if quote == 0 {
                    if b == b'>' {
                        title_open_end = Some(tag_p);
                        break;
                    } else if b == b'"' || b == b'\'' {
                        quote = b;
                    }
                } else if b == quote {
                    quote = 0;
                }
                tag_p += 1;
            }
            if let Some(open_end) = title_open_end
                && self.buf[open_end - 1] != b'/'
            {
                let content_start = open_end + 1;
                let content_slice = &self.buf[content_start..len];
                if let Some(rel) = memchr::memchr2(b'<', b'&', content_slice) {
                    if rel > 0
                        && content_slice[rel..].starts_with(b"</title>")
                        && memchr::memchr(b'\r', &content_slice[..rel]).is_none()
                    {
                        let raw_title =
                            std::str::from_utf8(&content_slice[..rel]).map_err(|error| {
                                AppError::Other(format!("Failed to parse XMLTV: {error}"))
                            })?;
                        let trimmed = raw_title.trim();
                        self.pos = content_start + rel + 8;
                        if !trimmed.is_empty() {
                            let title = trimmed.to_string();
                            if !self.skip_element(b"programme", stack, None)? {
                                return Ok(None);
                            }
                            return Ok(Some(Some(title)));
                        }
                    } else if rel == 0
                        && content_slice.starts_with(b"<![CDATA[")
                        && let Some(cdata_rel) = cdata_end.find(&content_slice[9..])
                    {
                        let after_cdata = 9 + cdata_rel + 3;
                        if content_slice[after_cdata..].starts_with(b"</title>")
                            && memchr::memchr(b'\r', &content_slice[9..9 + cdata_rel]).is_none()
                        {
                            let raw_title = std::str::from_utf8(&content_slice[9..9 + cdata_rel])
                                .map_err(|error| {
                                AppError::Other(format!("Failed to parse XMLTV: {error}"))
                            })?;
                            let trimmed = raw_title.trim();
                            self.pos = content_start + after_cdata + 8;
                            if !trimmed.is_empty() {
                                let title = trimmed.to_string();
                                if !self.skip_element(b"programme", stack, None)? {
                                    return Ok(None);
                                }
                                return Ok(Some(Some(title)));
                            }
                        }
                    }
                }
            }
        }

        let mut current_title: Option<String> = None;
        let mut wrappers = TagStack::default();

        loop {
            if !self.skip_to_next_lt()? {
                return Ok(None);
            }
            if !self.ensure(2)? {
                return Ok(None);
            }
            match self.buf[self.pos + 1] {
                b'/' => {
                    let (start, end) = self.read_tag_bounds()?;
                    let name = parse_end_tag_name(&self.buf[start + 2..end])?;
                    if !wrappers.is_empty() {
                        if !wrappers.pop_matching(name) {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: mismatched end tag".to_string(),
                            ));
                        }
                        self.pos = end + 1;
                        continue;
                    }
                    if name != b"programme" {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: mismatched end tag".to_string(),
                        ));
                    }
                    self.pos = end + 1;
                    return Ok(Some(current_title));
                }
                b'!' => {
                    self.pos += 2;
                    if !self.skip_bang_in_element()? {
                        return Ok(None);
                    }
                }
                b'?' => {
                    self.pos += 2;
                    if !self.skip_until_2(b'?', b'>')? {
                        return Ok(None);
                    }
                }
                _ => {
                    let (name_start, name_end) = self.peek_open_tag_name()?;
                    let is_title =
                        current_title.is_none() && &self.buf[name_start..name_end] == b"title";
                    if !is_title {
                        wrappers.push(&self.buf[name_start..name_end]);
                    }
                    if self.finish_open_tag_from(name_end)? {
                        if !is_title {
                            wrappers.pop();
                        }
                    } else if is_title {
                        if !self.read_title_into(title_buf, ref_buf, stack)? {
                            return Ok(None);
                        }
                        let trimmed = title_buf.trim();
                        if !trimmed.is_empty() {
                            current_title = Some(trimmed.to_string());
                            if wrappers.is_empty() {
                                if !self.skip_element(b"programme", stack, None)? {
                                    return Ok(None);
                                }
                                return Ok(Some(current_title));
                            }
                        }
                    }
                }
            }
        }
    }

    fn consume_programme_body(
        &mut self,
        (start_ts, stop_ts): (i64, Option<i64>),
        run: &mut ChannelRunState,
        title_buf: &mut String,
        ref_buf: &mut Vec<u8>,
        stack: &mut TagStack,
        cdata_end: &memchr::memmem::Finder<'_>,
    ) -> Result<bool, AppError> {
        let Some(title) = self.read_programme_title(title_buf, ref_buf, stack, cdata_end)? else {
            return Ok(false);
        };
        run.pending_items.push(EpgProgramme {
            start: start_ts,
            // `start` is an internal sentinel for an omitted stop time;
            // finalize replaces it with the following programme or fallback.
            stop: stop_ts.unwrap_or(start_ts),
            title: title.unwrap_or_else(|| "Untitled".to_string()),
        });
        Ok(true)
    }

    fn parse(
        &mut self,
        wanted: &HashSet<String>,
        source_identity: &str,
        index: &mut EpgIndex,
    ) -> Result<(), AppError> {
        if self.probe_invalid_utf8 {
            return Err(AppError::Other(
                "Failed to parse XMLTV: invalid UTF-8".to_string(),
            ));
        }
        self.validate_utf8_tail()
            .map_err(|error| AppError::Other(format!("Failed to parse XMLTV: {error}")))?;

        let cdata_end = memchr::memmem::Finder::new(b"]]>");
        let mut run = ChannelRunState::default();
        let mut stack = TagStack::default();
        let mut title_buf = String::with_capacity(128);
        let mut ref_buf: Vec<u8> = Vec::with_capacity(64);
        let mut wrappers = TagStack::default();
        let mut saw_xmltv_root = false;
        let mut closed_xmltv_root = false;

        while self.skip_to_next_lt()? {
            if saw_xmltv_root
                && !closed_xmltv_root
                && let Some(attrs) = self.try_parse_programme_tag_fast()
            {
                if attrs.self_closing {
                    self.pos = attrs.end + 1;
                    continue;
                }
                let kept = run.evaluate_programme(
                    attrs.channel.map(|(s, e)| &self.buf[s..e]),
                    attrs.start.map(|(s, e)| &self.buf[s..e]),
                    attrs.stop.map(|(s, e)| &self.buf[s..e]),
                    wanted,
                )?;
                self.pos = attrs.end + 1;
                let consumed = if let Some(kept) = kept {
                    self.consume_programme_body(
                        kept,
                        &mut run,
                        &mut title_buf,
                        &mut ref_buf,
                        &mut stack,
                        &cdata_end,
                    )?
                } else {
                    self.skip_element(b"programme", &mut stack, Some(&mut wrappers))?
                };
                if !consumed {
                    break;
                }
                continue;
            }

            if !self.ensure(2)? {
                return Err(AppError::Other(
                    "Failed to parse XMLTV: unclosed tag".to_string(),
                ));
            }
            match self.buf[self.pos + 1] {
                b'!' => {
                    if self.ensure(4)? && &self.buf[self.pos..self.pos + 4] == b"<!--" {
                        self.pos += 4;
                        if !self.skip_until_3(b'-', b'>')? {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: unclosed comment".to_string(),
                            ));
                        }
                    } else if !saw_xmltv_root {
                        // Delegate DOCTYPE parsing (including internal subsets, comments,
                        // and PIs with quotes or brackets) directly to quick_xml.
                        let mut dtd_reader = Reader::from_reader(&mut *self);
                        let mut dtd_buf = Vec::new();
                        match dtd_reader.read_event_into(&mut dtd_buf) {
                            Ok(Event::DocType(_)) => {}
                            Ok(_) => {
                                return Err(AppError::Other(
                                    "Failed to parse XMLTV: invalid DOCTYPE declaration"
                                        .to_string(),
                                ));
                            }
                            Err(error) => {
                                return Err(AppError::Other(format!(
                                    "Failed to parse XMLTV: {error}"
                                )));
                            }
                        }
                    } else if closed_xmltv_root {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: unexpected markup declaration".to_string(),
                        ));
                    } else {
                        self.pos += 2;
                        if !self.skip_bang_in_element()? {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: unclosed markup".to_string(),
                            ));
                        }
                    }
                }
                b'?' => {
                    self.pos += 2;
                    if closed_xmltv_root
                        && self.ensure(4)?
                        && self.buf[self.pos..self.pos + 3].eq_ignore_ascii_case(b"xml")
                        && (is_xml_ws(self.buf[self.pos + 3]) || self.buf[self.pos + 3] == b'?')
                    {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: unexpected XML declaration after </tv>"
                                .to_string(),
                        ));
                    }
                    if !self.skip_until_2(b'?', b'>')? {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: unclosed processing instruction".to_string(),
                        ));
                    }
                }
                b'/' => {
                    let (start, end) = self.read_tag_bounds()?;
                    let name = parse_end_tag_name(&self.buf[start + 2..end])?;
                    if !wrappers.is_empty() {
                        if !wrappers.pop_matching(name) {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: mismatched end tag".to_string(),
                            ));
                        }
                    } else if saw_xmltv_root && !closed_xmltv_root && name == b"tv" {
                        closed_xmltv_root = true;
                    } else {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: mismatched end tag".to_string(),
                        ));
                    }
                    self.pos = end + 1;
                }
                _ => {
                    if closed_xmltv_root {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: unexpected element after </tv>".to_string(),
                        ));
                    }
                    let (name_start, name_end) = self.peek_open_tag_name()?;
                    let name_len = name_end - name_start;

                    if !saw_xmltv_root {
                        if &self.buf[name_start..name_end] != b"tv" {
                            return Err(AppError::Other(
                                "Failed to parse XMLTV: document root is not <tv>".to_string(),
                            ));
                        }
                        saw_xmltv_root = true;
                        closed_xmltv_root = self.finish_open_tag_from(name_end)?;
                        continue;
                    }

                    if &self.buf[name_start..name_end] == b"programme" {
                        match self.buf[name_end] {
                            b'/' => {
                                self.finish_open_tag_from(name_end)?;
                                continue;
                            }
                            b'>' => {
                                self.pos = name_end + 1;
                                if !self.skip_element(
                                    b"programme",
                                    &mut stack,
                                    Some(&mut wrappers),
                                )? {
                                    break;
                                }
                                continue;
                            }
                            _ => {}
                        }
                        let (start, end) = self.read_tag_bounds()?;
                        let self_closing = end > start + 1 && self.buf[end - 1] == b'/';
                        if self_closing {
                            self.pos = end + 1;
                            continue;
                        }
                        let raw = std::str::from_utf8(&self.buf[start + 1 + name_len..end])
                            .map_err(|error| {
                                AppError::Other(format!("Failed to parse XMLTV: {error}"))
                            })?;
                        let fields = programme_attrs(Attributes::new(raw, 0));
                        let [channel, start, stop] = fields
                            .each_ref()
                            .map(|field| field.as_ref().map(|attr| attr.value.as_bytes()));
                        let kept = run.evaluate_programme(channel, start, stop, wanted)?;
                        self.pos = end + 1;
                        let consumed = if let Some(kept) = kept {
                            self.consume_programme_body(
                                kept,
                                &mut run,
                                &mut title_buf,
                                &mut ref_buf,
                                &mut stack,
                                &cdata_end,
                            )?
                        } else {
                            self.skip_element(b"programme", &mut stack, Some(&mut wrappers))?
                        };
                        if !consumed {
                            break;
                        }
                    } else {
                        wrappers.push(&self.buf[name_start..name_end]);
                        if self.finish_open_tag_from(name_end)? {
                            wrappers.pop();
                        }
                    }
                }
            }
        }

        run.flush();

        if !saw_xmltv_root {
            return Err(AppError::Other(
                "Failed to parse XMLTV: missing <tv> root".to_string(),
            ));
        }
        if !closed_xmltv_root {
            return Err(AppError::Other(
                "Failed to parse XMLTV: document ended before </tv>".to_string(),
            ));
        }

        index.insert_parsed_channels(source_identity, run.parsed_channels);
        Ok(())
    }
}

impl<R: Read> Read for FastXmltvScanner<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let avail = self.fill_buf()?;
        let n = avail.len().min(buf.len());
        buf[..n].copy_from_slice(&avail[..n]);
        self.consume(n);
        Ok(n)
    }
}

impl<R: Read> BufRead for FastXmltvScanner<R> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        while self.pos >= self.validated_end {
            if self.eof {
                self.validate_utf8_tail()?;
                return Ok(&[]);
            }
            self.refill_io()?;
        }
        Ok(&self.buf[self.pos..self.validated_end])
    }

    fn consume(&mut self, amt: usize) {
        self.pos += amt;
    }
}

// Use the same duplicate checks and malformed-attribute recovery on both slow paths.
fn programme_attrs(attributes: Attributes<'_>) -> [Option<Attribute<'_>>; 3] {
    let mut fields = [None, None, None];
    for attr in attributes.flatten() {
        match attr.key.as_ref() {
            "channel" => fields[0] = Some(attr),
            "start" => fields[1] = Some(attr),
            "stop" => fields[2] = Some(attr),
            _ => {}
        }
    }
    fields
}

/// Parse an XMLTV document into `index`, keeping only programmes whose
/// `channel` is in `wanted` (an empty filter keeps everything).
pub fn parse_xmltv_into<R: Read>(
    source: R,
    wanted: &HashSet<String>,
    index: &mut EpgIndex,
) -> Result<(), AppError> {
    parse_xmltv_into_with_source(source, wanted, "", index)
}

/// Parse one XMLTV source while retaining the source identity in the index.
pub fn parse_xmltv_into_with_source<R: Read>(
    source: R,
    wanted: &HashSet<String>,
    source_identity: &str,
    index: &mut EpgIndex,
) -> Result<(), AppError> {
    let mut scanner = FastXmltvScanner::new(source)?;
    match scanner.resolve_xml_encoding()? {
        ResolvedXmlEncoding::Utf8 => scanner.parse(wanted, source_identity, index),
        ResolvedXmlEncoding::Utf16 => {
            // DecodingReader auto-detects UTF-16 LE/BE from the BOM or byte pattern.
            let chained = scanner.into_prefix_reader();
            let buffered = BufReader::with_capacity(EPG_READ_BUF_CAPACITY, chained);
            let mut reader = Reader::from_reader(DecodingReader::new(buffered));
            parse_xmltv_with_decoding_reader(&mut reader, wanted, source_identity, index)
        }
        ResolvedXmlEncoding::NonUtf8AsciiCompat(decl_bytes) => {
            // Pre-apply the declared ASCII-compatible encoding before any reads so
            // long or short-chunked declarations never panic in `set_encoding()`.
            let chained = scanner.into_prefix_reader();
            let buffered = BufReader::with_capacity(EPG_READ_BUF_CAPACITY, chained);
            let mut decoding = DecodingReader::new(buffered);
            let mut decl_reader = Reader::from_reader(decl_bytes.as_slice());
            let mut tmp_buf = Vec::new();
            if let Ok(Event::Decl(declaration)) = decl_reader.read_event_into(&mut tmp_buf)
                && let Some(encoding) = declaration.encoder()
            {
                decoding.set_encoding(encoding);
            }
            let mut reader = Reader::from_reader(decoding);
            parse_xmltv_with_decoding_reader(&mut reader, wanted, source_identity, index)
        }
    }
}

fn parse_xmltv_with_decoding_reader<R: Read>(
    reader: &mut Reader<DecodingReader<BufReader<R>>>,
    wanted: &HashSet<String>,
    source_identity: &str,
    index: &mut EpgIndex,
) -> Result<(), AppError> {
    // Provider guides often contain a bare `&` ("Tom & Jerry"); keep it as text.
    reader.config_mut().allow_dangling_amp = true;

    let mut buffer = Vec::with_capacity(512);
    let mut parsed_channels: HashMap<String, ChannelProgrammes> = HashMap::new();
    let mut current_channel = String::new();
    let mut current: Option<(i64, Option<i64>)> = None;
    let mut current_title: Option<String> = None;
    let mut title_buf = String::new();
    let mut reading_title = false;
    let mut saw_xmltv_root = false;
    let mut closed_xmltv_root = false;
    let mut element_depth = 0usize;

    loop {
        buffer.clear();
        let event = reader
            .read_event_into(&mut buffer)
            .map_err(|error| AppError::Other(format!("Failed to parse XMLTV: {error}")))?;
        if closed_xmltv_root {
            match event {
                Event::Eof => break,
                Event::Comment(_) => continue,
                Event::PI(pi) => {
                    let bytes = pi.as_ref().as_bytes();
                    if bytes.len() >= 3
                        && bytes[..3].eq_ignore_ascii_case(b"xml")
                        && bytes.get(3).is_none_or(|&b| is_xml_ws(b))
                    {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: unexpected XML declaration after </tv>"
                                .to_string(),
                        ));
                    }
                    continue;
                }
                Event::Text(_) | Event::GeneralRef(_) => continue,
                _ => {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: unexpected content after </tv>".to_string(),
                    ));
                }
            }
        }
        match event {
            Event::Decl(_) => {
                // Encoding was already detected and configured before reading started.
            }
            Event::Start(element) => {
                let tag_name = element.name();
                let tag_str = tag_name.as_ref();
                if !saw_xmltv_root {
                    if tag_str != "tv" {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: document root is not <tv>".to_string(),
                        ));
                    }
                    saw_xmltv_root = true;
                }
                element_depth += 1;

                match tag_str {
                    "programme" => {
                        let [channel_attr, start_attr, stop_attr] =
                            programme_attrs(element.attributes());
                        current = None;
                        if let Some(channel_attr) = channel_attr {
                            let channel = channel_attr
                                .normalized_value(XmlVersion::Implicit1_0)
                                .unwrap_or_default();
                            if wanted.is_empty() || wanted.contains(channel.as_ref()) {
                                let start = start_attr.and_then(|attr| {
                                    let value = attr
                                        .normalized_value(XmlVersion::Implicit1_0)
                                        .unwrap_or_default();
                                    parse_xmltv_time(value.as_ref())
                                });
                                let stop = stop_attr.and_then(|attr| {
                                    let value = attr
                                        .normalized_value(XmlVersion::Implicit1_0)
                                        .unwrap_or_default();
                                    parse_xmltv_time(value.as_ref())
                                });
                                if let Some(start) = start
                                    && stop.is_none_or(|stop| stop > start)
                                {
                                    current_channel.clear();
                                    current_channel.push_str(channel.as_ref());
                                    current = Some((start, stop));
                                }
                            }
                        }
                        current_title = None;
                        reading_title = false;
                    }
                    "title" if current.is_some() && current_title.is_none() => {
                        title_buf.clear();
                        reading_title = true;
                    }
                    _ => {}
                }
            }
            Event::Empty(element) => {
                if !saw_xmltv_root {
                    if element.name().as_ref() != "tv" {
                        return Err(AppError::Other(
                            "Failed to parse XMLTV: document root is not <tv>".to_string(),
                        ));
                    }
                    saw_xmltv_root = true;
                    closed_xmltv_root = true;
                }
            }
            Event::Text(text) => {
                if reading_title {
                    title_buf.push_str(&text.xml10_content());
                }
            }
            Event::CData(text) => {
                if reading_title {
                    title_buf.push_str(&text.xml10_content());
                }
            }
            Event::GeneralRef(entity) => {
                if reading_title {
                    if let Ok(Some(ch)) = entity.resolve_char_ref() {
                        title_buf.push(ch);
                    } else if let Some(value) = resolve_predefined_entity(&entity) {
                        title_buf.push_str(value);
                    } else {
                        // Undeclared entities (e.g. HTML's `&nbsp;`) stay literal.
                        title_buf.push('&');
                        title_buf.push_str(&entity);
                        title_buf.push(';');
                    }
                }
            }
            Event::End(element) => {
                let tag_name = element.name();
                let tag_str = tag_name.as_ref();
                let closes_root = element_depth == 1 && tag_str == "tv";
                match tag_str {
                    "programme" => {
                        if let Some((start, stop)) = current.take() {
                            let programme = EpgProgramme {
                                start,
                                stop: stop.unwrap_or(start),
                                title: current_title
                                    .take()
                                    .unwrap_or_else(|| "Untitled".to_string()),
                            };
                            if let Some(channel_programmes) =
                                parsed_channels.get_mut(current_channel.as_str())
                            {
                                channel_programmes.items.push(programme);
                            } else {
                                parsed_channels.insert(
                                    current_channel.clone(),
                                    ChannelProgrammes {
                                        items: vec![programme],
                                        max_duration: 0,
                                    },
                                );
                            }
                        }
                        reading_title = false;
                    }
                    "title" if reading_title => {
                        reading_title = false;
                        let trimmed = title_buf.trim();
                        if !trimmed.is_empty() {
                            current_title = Some(trimmed.to_string());
                        }
                    }
                    _ => {}
                }
                if closes_root {
                    closed_xmltv_root = true;
                }
                element_depth = element_depth.saturating_sub(1);
            }
            Event::Eof => {
                if !saw_xmltv_root {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: missing <tv> root".to_string(),
                    ));
                }
                if !closed_xmltv_root {
                    return Err(AppError::Other(
                        "Failed to parse XMLTV: document ended before </tv>".to_string(),
                    ));
                }
                break;
            }
            _ => {}
        }
    }

    index.insert_parsed_channels(source_identity, parsed_channels);
    Ok(())
}

/// Open a cached guide file, transparently gunzipping `.gz` payloads.
pub fn open_guide_file(path: &Path) -> Result<Box<dyn Read + Send>, AppError> {
    let mut file = std::fs::File::open(path).map_err(AppError::Io)?;
    let mut magic = [0u8; 2];
    let read = std::io::Read::read(&mut file, &mut magic).map_err(AppError::Io)?;
    use std::io::Seek;
    file.seek(std::io::SeekFrom::Start(0))
        .map_err(AppError::Io)?;
    if read == 2 && magic == [0x1f, 0x8b] {
        Ok(Box::new(LimitedReader::new(
            flate2::bufread::MultiGzDecoder::new(BufReader::with_capacity(
                EPG_READ_BUF_CAPACITY,
                file,
            )),
            EPG_MAX_DECOMPRESSED_BYTES,
        )))
    } else {
        Ok(Box::new(LimitedReader::new(
            file,
            EPG_MAX_DECOMPRESSED_BYTES,
        )))
    }
}

pub fn cache_path_for(cache_dir: &Path, url: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(url.as_bytes());
    let hash = hasher.finalize();
    let hex: String = hash.iter().take(16).map(|b| format!("{b:02x}")).collect();
    cache_dir.join(format!("epg-{hex}.bin"))
}

/// Return a safe source label for logs and UI-visible failure summaries.
pub fn redact_epg_source(source: &str) -> String {
    let Ok(mut url) = url::Url::parse(source) else {
        return "<invalid EPG source>".to_string();
    };
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    url.to_string()
}

async fn cache_is_fresh_async(path: &Path) -> bool {
    tokio::fs::metadata(path)
        .await
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < EPG_CACHE_TTL)
}

fn temporary_cache_path(target: &Path) -> PathBuf {
    let id = NEXT_TEMP_FILE_ID.fetch_add(1, Ordering::Relaxed);
    target.with_extension(format!("{}.{}.part", std::process::id(), id))
}

fn remove_stale_partial_downloads(cache_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !name.starts_with("epg-") || !name.ends_with(".part") {
            continue;
        }
        let is_stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age >= EPG_DOWNLOAD_TIMEOUT);
        if is_stale && let Err(error) = std::fs::remove_file(&path) {
            log::warn!(
                "Failed to remove stale partial EPG download {}: {error}",
                path.display()
            );
        }
    }
}

/// Ensure the EPG cache directory exists and clear any stale `.part` files on a
/// blocking worker thread.
pub async fn prepare_epg_cache_dir(cache_dir: &Path) -> Result<(), AppError> {
    let dir = cache_dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(AppError::Io)?;
        remove_stale_partial_downloads(&dir);
        Ok::<(), AppError>(())
    })
    .await
    .map_err(|error| AppError::Other(format!("EPG cache setup task failed: {error}")))?
}

pub(crate) const EPG_CACHE_MAX_BYTES_LIMIT: u64 = EPG_CACHE_MAX_BYTES;

fn prune_epg_cache_with_limit(cache_dir: &Path, keep: &HashSet<PathBuf>, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    let mut cached = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !name.starts_with("epg-") || !name.ends_with(".bin") {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then_some((
                metadata
                    .modified()
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH),
                metadata.len(),
                path,
            ))
        })
        .collect::<Vec<_>>();
    let mut total_bytes = cached.iter().map(|(_, size, _)| size).sum::<u64>();
    cached.sort_by_key(|(modified, _, _)| *modified);

    for (_, size, path) in cached {
        if total_bytes <= max_bytes {
            break;
        }
        if keep.contains(&path) {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => total_bytes = total_bytes.saturating_sub(size),
            Err(error) => log::warn!("Failed to prune EPG cache {}: {error}", path.display()),
        }
    }
}

pub(crate) async fn prune_epg_cache_async_with_limit(
    cache_dir: &Path,
    keep: HashSet<PathBuf>,
    max_bytes: u64,
) {
    let dir = cache_dir.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        prune_epg_cache_with_limit(&dir, &keep, max_bytes);
    })
    .await;
}

pub fn build_epg_http_client(accept_invalid_certs: bool) -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        // Provider aliases may share a connection limit, including idle sockets.
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(EPG_DOWNLOAD_CONNECT_TIMEOUT)
        .timeout(EPG_DOWNLOAD_TIMEOUT)
        .danger_accept_invalid_certs(accept_invalid_certs)
        .build()
        .map_err(|error| AppError::Other(format!("Failed to build HTTP client: {error}")))
}

/// Download one EPG source using a shared `reqwest::Client`, returning `(path, downloaded_fresh)`.
/// Callers must call `prepare_epg_cache_dir(cache_dir)` beforehand.
pub(crate) async fn download_epg_source_with_client(
    url: &str,
    cache_dir: &Path,
    client_slot: &tokio::sync::OnceCell<reqwest::Client>,
    accept_invalid_certs: bool,
    force_refresh: bool,
    cancel: &CancellationToken,
) -> Result<(PathBuf, bool), AppError> {
    let target = cache_path_for(cache_dir, url);
    if !force_refresh && cache_is_fresh_async(&target).await {
        log::info!("EPG cache hit for {}", redact_epg_source(url));
        return Ok((target, false));
    }

    if cancel.is_cancelled() {
        return Err(AppError::Other("EPG load superseded".to_string()));
    }

    let client = client_slot
        .get_or_try_init(|| async { build_epg_http_client(accept_invalid_certs) })
        .await?;

    let response = tokio::select! {
        _ = cancel.cancelled() => return Err(AppError::Other("EPG load superseded".to_string())),
        response = client
            .get(url)
            .header(reqwest::header::USER_AGENT, PLAYLIST_DOWNLOAD_USER_AGENT)
            .send() => response.map_err(|error| {
            AppError::Other(format!("EPG download failed: {}", error.without_url()))
        })?,
    };
    if !response.status().is_success() {
        return Err(AppError::Other(format!(
            "EPG download failed: HTTP {}",
            response.status()
        )));
    }

    let temp = temporary_cache_path(&target);
    let partial_download = PartialEpgDownload::new(temp.clone());
    let file = tokio::fs::File::create(&temp).await.map_err(AppError::Io)?;
    let mut writer = BufWriter::with_capacity(EPG_WRITE_BUF_CAPACITY, file);
    let mut downloaded: u64 = 0;
    let mut stream = response;
    loop {
        let chunk = tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::Other("EPG load superseded".to_string())),
            chunk = stream.chunk() => chunk.map_err(|error| {
                AppError::Other(format!("EPG download failed: {}", error.without_url()))
            })?,
        };
        let Some(chunk) = chunk else {
            break;
        };
        downloaded += chunk.len() as u64;
        if downloaded > EPG_MAX_DOWNLOAD_BYTES {
            return Err(AppError::Other(format!(
                "EPG source exceeds {} MB limit",
                EPG_MAX_DOWNLOAD_BYTES / (1024 * 1024)
            )));
        }
        writer.write_all(&chunk).await.map_err(AppError::Io)?;
    }
    writer.flush().await.map_err(AppError::Io)?;
    drop(writer);
    publish_epg_download(target.clone(), temp, partial_download).await?;
    log::info!(
        "Downloaded EPG {} ({downloaded} bytes)",
        redact_epg_source(url)
    );
    Ok((target, true))
}

// Once queued, the worker owns the staging file even if its caller is dropped.
async fn publish_epg_download(
    target: PathBuf,
    temp: PathBuf,
    mut partial_download: PartialEpgDownload,
) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || {
        crate::engine::disk::atomic_rename(&target, &temp)?;
        partial_download.disarm();
        Ok::<_, AppError>(())
    })
    .await
    .map_err(|error| AppError::Other(format!("EPG rename task failed: {error}")))?
}

/// Download one EPG source into the cache (streamed), reusing a fresh copy.
pub async fn download_epg_source(
    url: &str,
    cache_dir: &Path,
    accept_invalid_certs: bool,
    force_refresh: bool,
    cancel: &CancellationToken,
) -> Result<PathBuf, AppError> {
    prepare_epg_cache_dir(cache_dir).await?;
    let client_slot = tokio::sync::OnceCell::new();
    let (target, downloaded_fresh) = download_epg_source_with_client(
        url,
        cache_dir,
        &client_slot,
        accept_invalid_certs,
        force_refresh,
        cancel,
    )
    .await?;
    if downloaded_fresh {
        prune_epg_cache_async_with_limit(
            cache_dir,
            HashSet::from([target.clone()]),
            EPG_CACHE_MAX_BYTES,
        )
        .await;
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    #[test]
    fn overlapping_listings_keep_the_earlier_entry() {
        let mut programmes = vec![
            EpgProgramme {
                start: 100,
                stop: 200,
                title: "A".into(),
            },
            EpgProgramme {
                start: 130,
                stop: 220,
                title: "A again".into(),
            },
            EpgProgramme {
                start: 199,
                stop: 300,
                title: "B (rounded)".into(),
            },
            EpgProgramme {
                start: 300,
                stop: 400,
                title: "C".into(),
            },
        ];
        EpgIndex::drop_overlaps(&mut programmes);
        let titles: Vec<&str> = programmes.iter().map(|p| p.title.as_str()).collect();
        assert_eq!(titles, vec!["A", "B (rounded)", "C"]);
    }

    use super::*;
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn parses_xmltv_timestamps_with_and_without_offsets() {
        // 2026-08-29 06:30:00 UTC
        assert_eq!(parse_xmltv_time("20260829063000"), Some(1_787_985_000));
        // Same instant expressed with +02:00
        assert_eq!(
            parse_xmltv_time("20260829083000 +0200"),
            Some(1_787_985_000)
        );
        assert_eq!(
            parse_xmltv_time("20260829043000 -0200"),
            Some(1_787_985_000)
        );
        // Minute precision only
        assert_eq!(parse_xmltv_time("202608290630"), Some(1_787_985_000));
        assert_eq!(parse_xmltv_time("garbage"), None);
        assert_eq!(parse_xmltv_time(""), None);
    }

    #[test]
    fn parses_programmes_filtered_by_channel() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="nrk1.no"><display-name>NRK1</display-name></channel>
  <programme start="20260828200000 +0000" stop="20260828210000 +0000" channel="nrk1.no">
    <title lang="no">Dagsrevyen</title>
    <desc>News broadcast</desc>
  </programme>
  <programme start="20260828210000 +0000" stop="20260828220000 +0000" channel="nrk1.no">
    <title>Exit</title>
  </programme>
  <programme start="20260828200000 +0000" stop="20260828210000 +0000" channel="unwanted.tv">
    <title>Skipped</title>
  </programme>
</tv>"#;

        let wanted = HashSet::from(["nrk1.no".to_string()]);
        let mut index = EpgIndex::default();
        parse_xmltv_into(xml.as_bytes(), &wanted, &mut index).expect("xmltv should parse");

        assert_eq!(index.channel_count(), 1);
        assert_eq!(
            index.matched_channel_count(&[
                "nrk1.no".to_string(),
                "nrk1.no".to_string(),
                "unwanted.tv".to_string(),
            ]),
            1
        );
        assert_eq!(index.programme_count(), 2);
        let programmes = index.programmes_for("nrk1.no", 0, i64::MAX);
        assert_eq!(programmes[0].title, "Dagsrevyen");
        assert_eq!(programmes[1].title, "Exit");
        assert_eq!(programmes[1].stop - programmes[1].start, 3600);

        // Window queries clip to overlapping programmes.
        let start = programmes[0].start;
        let only_first = index.programmes_for("nrk1.no", start, start + 1800);
        assert_eq!(only_first.len(), 1);
        assert!(index.programmes_for("unwanted.tv", 0, i64::MAX).is_empty());
    }

    #[test]
    fn infers_missing_programme_stop_times() {
        let xml = r#"<tv>
  <programme start="20260828200000" channel="nrk1.no"><title>News</title></programme>
  <programme start="20260828210000" stop="20260828211000" channel="nrk1.no"><title>Weather</title></programme>
  <programme start="20260828220000" channel="nrk1.no"><title>Late</title></programme>
</tv>"#;
        let mut index = EpgIndex::default();

        parse_xmltv_into(xml.as_bytes(), &HashSet::new(), &mut index).expect("xmltv should parse");

        let programmes = index.programmes_for("nrk1.no", 0, i64::MAX);
        assert_eq!(programmes.len(), 3);
        assert_eq!(programmes[0].stop, programmes[1].start);
        assert_eq!(
            programmes[2].stop - programmes[2].start,
            EPG_MISSING_STOP_FALLBACK
        );
    }

    #[test]
    fn parses_cdata_programme_titles() {
        let xml = r#"<tv><programme start="20260828200000" stop="20260828210000" channel="nrk1.no"><title><![CDATA[News & Weather]]></title></programme></tv>"#;
        let mut index = EpgIndex::default();
        parse_xmltv_into(xml.as_bytes(), &HashSet::new(), &mut index).expect("xmltv should parse");

        let programmes = index.programmes_for("nrk1.no", 0, i64::MAX);
        assert_eq!(programmes[0].title, "News & Weather");
    }

    #[test]
    fn accepts_an_empty_xmltv_guide() {
        let mut index = EpgIndex::default();

        parse_xmltv_into("<tv/>".as_bytes(), &HashSet::new(), &mut index)
            .expect("empty XMLTV guide should parse");

        assert_eq!(index.programme_count(), 0);
    }

    #[test]
    fn rejects_documents_without_an_xmltv_root() {
        for document in ["", "<html><body>Sign in</body></html>"] {
            let mut index = EpgIndex::default();

            let error = parse_xmltv_into(document.as_bytes(), &HashSet::new(), &mut index)
                .expect_err("non-XMLTV document should fail");

            assert!(error.to_string().contains("XMLTV"));
        }
    }

    #[test]
    fn rejects_xmltv_documents_with_an_unclosed_root() {
        let xml = r#"<tv><programme start="20260828200000" stop="20260828210000" channel="news"><title>News</title></programme>"#;
        let mut index = EpgIndex::default();

        let error = parse_xmltv_into(xml.as_bytes(), &HashSet::new(), &mut index)
            .expect_err("truncated XMLTV document should fail");

        assert!(error.to_string().contains("before </tv>"));
    }

    #[test]
    fn keeps_entities_and_bare_ampersands_in_titles() {
        let xml = r#"<tv>
<programme start="20260828200000" stop="20260828210000" channel="news"><title> Tom &amp; Jerry &#8211; Part&#x20;2 </title></programme>
<programme start="20260828210000" stop="20260828220000" channel="news"><title>Fish & Chips&nbsp;Live</title></programme>
</tv>"#;
        let mut index = EpgIndex::default();

        parse_xmltv_into(xml.as_bytes(), &HashSet::new(), &mut index).expect("xmltv should parse");

        let titles: Vec<_> = index
            .programmes_for("news", 0, i64::MAX)
            .into_iter()
            .map(|programme| programme.title)
            .collect();
        assert_eq!(
            titles,
            ["Tom & Jerry \u{2013} Part 2", "Fish & Chips&nbsp;Live"]
        );
    }

    #[test]
    fn parses_windows_1252_channel_ids_and_titles() {
        let xml = b"<?xml version=\"1.0\" encoding=\"windows-1252\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"caf\xe9\"><title>Caf\xe9 News</title></programme></tv>";
        let wanted = HashSet::from(["café".to_string()]);
        let mut index = EpgIndex::default();

        parse_xmltv_into(xml.as_slice(), &wanted, &mut index).expect("xmltv should parse");

        let programmes = index.programmes_for("café", 0, i64::MAX);
        assert_eq!(programmes[0].title, "Café News");
    }

    #[test]
    fn keeps_programmes_with_matching_ids_scoped_to_their_source() {
        let first = r#"<tv><programme start="20260828200000" stop="20260828210000" channel="news"><title>Provider A</title></programme></tv>"#;
        let second = r#"<tv><programme start="20260828200000" stop="20260828210000" channel="news"><title>Provider B</title></programme></tv>"#;
        let wanted = HashSet::from(["news".to_string()]);
        let first_source = "https://provider-a.example/epg.xml".to_string();
        let second_source = "https://provider-b.example/epg.xml".to_string();
        let mut index = EpgIndex::default();

        parse_xmltv_into_with_source(first.as_bytes(), &wanted, &first_source, &mut index)
            .expect("first source should parse");
        parse_xmltv_into_with_source(second.as_bytes(), &wanted, &second_source, &mut index)
            .expect("second source should parse");

        assert_eq!(index.channel_count(), 1);
        assert_eq!(
            index.programmes_for_sources(&[first_source], "news", 0, i64::MAX)[0].title,
            "Provider A"
        );
        assert_eq!(
            index.programmes_for_sources(&[second_source], "news", 0, i64::MAX)[0].title,
            "Provider B"
        );
    }

    #[test]
    fn merges_only_programmes_from_requested_sources() {
        let parsed_ids = HashSet::from(["news".to_string(), "old".to_string()]);
        let retained_source = "https://failed.example/epg.xml".to_string();
        let replaced_source = "https://loaded.example/epg.xml".to_string();
        let mut previous = EpgIndex::default();
        parse_xmltv_into_with_source(
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="news"><title>Retained</title></programme><programme start="20260828200000" stop="20260828210000" channel="old"><title>Stale</title></programme></tv>"#.as_bytes(),
            &parsed_ids,
            &retained_source,
            &mut previous,
        )
        .expect("retained source should parse");
        parse_xmltv_into_with_source(
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="news"><title>Old</title></programme></tv>"#.as_bytes(),
            &parsed_ids,
            &replaced_source,
            &mut previous,
        )
        .expect("replaced source should parse");

        let mut refreshed = EpgIndex::default();
        refreshed.merge_sources_from(
            &previous,
            &HashSet::from([retained_source.clone()]),
            &HashSet::from(["news".to_string()]),
        );

        assert_eq!(
            refreshed.programmes_for_sources(
                std::slice::from_ref(&retained_source),
                "news",
                0,
                i64::MAX,
            )[0]
            .title,
            "Retained"
        );
        assert!(refreshed
            .programmes_for_sources(std::slice::from_ref(&replaced_source), "news", 0, i64::MAX,)
            .is_empty());
        assert!(
            refreshed
                .programmes_for_sources(std::slice::from_ref(&retained_source), "old", 0, i64::MAX,)
                .is_empty()
        );
    }

    #[test]
    fn redacts_epg_source_credentials() {
        assert_eq!(
            redact_epg_source(
                "https://alice:secret@example.com/xmltv.php?username=alice&password=secret"
            ),
            "https://example.com/"
        );
        assert_eq!(
            redact_epg_source("https://example.com/xmltv/alice/secret"),
            "https://example.com/"
        );
    }

    #[test]
    fn uses_unique_temporary_cache_paths() {
        let target = Path::new("epg-cache.bin");

        assert_ne!(temporary_cache_path(target), temporary_cache_path(target));
    }

    #[test]
    fn rejects_readers_that_exceed_the_decompressed_limit() {
        let mut reader = LimitedReader::new("too long".as_bytes(), 3);
        let mut output = Vec::new();

        let error = reader
            .read_to_end(&mut output)
            .expect_err("should exceed limit");

        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(output, b"too");
    }

    #[test]
    fn prunes_old_epg_cache_entries_but_keeps_current_download() {
        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-cache-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let oldest = dir.join("epg-oldest.bin");
        let newest = dir.join("epg-newest.bin");
        let keep = dir.join("epg-keep.bin");
        std::fs::write(&oldest, [0; 4]).expect("write oldest");
        std::fs::write(&newest, [0; 4]).expect("write newest");
        std::fs::write(&keep, [0; 4]).expect("write keep");
        // Windows only changes a file's time through a writable handle.
        std::fs::OpenOptions::new()
            .write(true)
            .open(&oldest)
            .expect("open oldest")
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .expect("age oldest");

        prune_epg_cache_with_limit(&dir, &HashSet::from([keep.clone(), newest.clone()]), 4);

        assert!(!oldest.exists());
        assert!(newest.exists());
        assert!(keep.exists());
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn removes_stale_partial_epg_downloads() {
        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-partial-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let stale = dir.join("epg-stale.1.0.part");
        let unrelated = dir.join("other-stale.part");
        std::fs::write(&stale, [0; 4]).expect("write stale partial");
        std::fs::write(&unrelated, [0; 4]).expect("write unrelated partial");
        // Windows only changes a file's time through a writable handle.
        std::fs::OpenOptions::new()
            .write(true)
            .open(&stale)
            .expect("open stale partial")
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .expect("age stale partial");

        remove_stale_partial_downloads(&dir);

        assert!(!stale.exists());
        assert!(unrelated.exists());
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn queued_epg_publication_survives_dropped_caller() {
        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-publish-test-{}-{}",
            std::process::id(),
            NEXT_TEMP_FILE_ID.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("guide.xml");
        let temp = dir.join("guide.part");
        std::fs::write(&target, b"previous guide").unwrap();
        std::fs::write(&temp, b"replacement guide").unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        runtime.block_on(async {
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            });
            started_rx.await.unwrap();
            let mut publish = Box::pin(publish_epg_download(
                target.clone(),
                temp.clone(),
                PartialEpgDownload::new(temp.clone()),
            ));
            std::future::poll_fn(|cx| {
                assert!(std::future::Future::poll(publish.as_mut(), cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            drop(publish);
            assert!(temp.exists(), "queued worker still owns its input");
            release_tx.send(()).unwrap();
            blocker.await.unwrap();
        });
        // Runtime shutdown joins queued blocking work, including the detached rename.
        drop(runtime);
        assert_eq!(std::fs::read(&target).unwrap(), b"replacement guide");
        assert!(!temp.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn cancels_epg_downloads_before_connecting() {
        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-cancel-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let cancel = CancellationToken::new();
        cancel.cancel();

        let error = download_epg_source(
            "https://example.invalid/guide.xml",
            &dir,
            false,
            false,
            &cancel,
        )
        .await
        .expect_err("cancelled EPG download should stop");

        assert!(error.to_string().contains("superseded"));
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[tokio::test]
    async fn downloads_epg_with_iptv_user_agent() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test server should bind");
        let address = listener
            .local_addr()
            .expect("test server should have local address");
        let (request_tx, request_rx) = tokio::sync::oneshot::channel();

        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("test server should accept");
            let mut request = Vec::new();
            loop {
                let mut chunk = [0u8; 1024];
                let read = socket
                    .read(&mut chunk)
                    .await
                    .expect("test server should read request");
                request.extend_from_slice(&chunk[..read]);
                if read == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let _ = request_tx.send(String::from_utf8_lossy(&request).into_owned());
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n<tv/>",
                )
                .await
                .expect("test server should write response");
        });

        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-user-agent-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let cancel = CancellationToken::new();
        download_epg_source(
            &format!("http://{address}/guide.xml"),
            &dir,
            false,
            false,
            &cancel,
        )
        .await
        .expect("EPG should download");

        let request = request_rx.await.expect("request should be captured");
        assert!(request.to_ascii_lowercase().contains(&format!(
            "user-agent: {}",
            PLAYLIST_DOWNLOAD_USER_AGENT.to_ascii_lowercase()
        )));
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn gunzips_cached_guides_transparently() {
        let xml = "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"a\"><title>T</title></programme></tv>";
        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("guide.xml.gz");
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(xml.as_bytes()).expect("gzip write");
        std::fs::write(&path, encoder.finish().expect("gzip finish")).expect("write");

        let mut index = EpgIndex::default();
        parse_xmltv_into(
            open_guide_file(&path).expect("open"),
            &HashSet::new(),
            &mut index,
        )
        .expect("parse");
        assert_eq!(index.programme_count(), 1);

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn gunzips_concatenated_cached_guides_transparently() {
        let chunks = [
            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"a\">",
            "<title>T</title></programme></tv>",
        ];
        let compressed = chunks
            .into_iter()
            .flat_map(|chunk| {
                let mut encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                encoder.write_all(chunk.as_bytes()).expect("gzip write");
                encoder.finish().expect("gzip finish")
            })
            .collect::<Vec<_>>();
        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-multigzip-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("guide.xml.gz");
        std::fs::write(&path, compressed).expect("write");

        let mut index = EpgIndex::default();
        parse_xmltv_into(
            open_guide_file(&path).expect("open"),
            &HashSet::new(),
            &mut index,
        )
        .expect("parse");
        assert_eq!(index.programme_count(), 1);

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    struct ChunkedReader<'a> {
        data: &'a [u8],
        pos: usize,
        chunk_size: usize,
    }

    impl Read for ChunkedReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let n = buf
                .len()
                .min(self.chunk_size)
                .min(self.data.len() - self.pos);
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    #[test]
    fn parses_utf8_bom_utf16_le_and_utf16_be_guides() {
        let doc = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"café\"><title>Café Live</title></programme></tv>";
        let mut utf8_bom = UTF8_BOM.to_vec();
        utf8_bom.extend_from_slice(doc.as_bytes());
        let wanted = HashSet::from(["café".to_string()]);
        let mut idx = EpgIndex::default();
        parse_xmltv_into(utf8_bom.as_slice(), &wanted, &mut idx).expect("utf8 bom");
        assert_eq!(
            idx.programmes_for("café", 0, i64::MAX)[0].title,
            "Café Live"
        );

        let utf16_doc = "<?xml version=\"1.0\" encoding=\"UTF-16\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"café\"><title>Café UTF-16</title></programme></tv>";

        let mut utf16_le = vec![0xFF, 0xFE];
        for unit in utf16_doc.encode_utf16() {
            utf16_le.extend_from_slice(&unit.to_le_bytes());
        }
        let mut idx_le = EpgIndex::default();
        parse_xmltv_into(utf16_le.as_slice(), &wanted, &mut idx_le).expect("utf16 le");
        assert_eq!(
            idx_le.programmes_for("café", 0, i64::MAX)[0].title,
            "Café UTF-16"
        );

        let mut utf16_be = vec![0xFE, 0xFF];
        for unit in utf16_doc.encode_utf16() {
            utf16_be.extend_from_slice(&unit.to_be_bytes());
        }
        let mut idx_be = EpgIndex::default();
        parse_xmltv_into(utf16_be.as_slice(), &wanted, &mut idx_be).expect("utf16 be");
        assert_eq!(
            idx_be.programmes_for("café", 0, i64::MAX)[0].title,
            "Café UTF-16"
        );

        // Long (>64 byte) windows-1252 declaration must also decode without panicking.
        let long_win1252 = b"<?xml version=\"1.0\"                                   encoding=\"windows-1252\" standalone=\"yes\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"caf\xe9\"><title>Caf\xe9 Long</title></programme></tv>";
        let mut idx_win = EpgIndex::default();
        parse_xmltv_into(long_win1252.as_slice(), &wanted, &mut idx_win)
            .expect("long windows-1252 decl");
        assert_eq!(
            idx_win.programmes_for("café", 0, i64::MAX)[0].title,
            "Café Long"
        );
    }

    #[test]
    fn fast_skip_handles_comments_cdata_pis_nesting_and_1byte_chunks() {
        let xml = concat!(
            "\u{FEFF}<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<!DOCTYPE tv [ <!ELEMENT tv ANY> ]>\n",
            "<tv>\n",
            "  <channel id=\"ch1\"><!-- </channel> --><display-name><![CDATA[</channel>]]></display-name></channel>\n",
            "  <programme start=\"20260828190000\" stop=\"20260828200000\" channel=\"skip\">\n",
            "    <title>Ignored! Why?</title>\n",
            "    <desc><!-- </programme> --><![CDATA[</programme>]]><?pi </programme> ?></desc>\n",
            "    <programme><nested/></programme>\n",
            "  </programme>\n",
            "  <programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"a&amp;b\">\n",
            "    <desc>Before title! Check? https://img.example/?x=1</desc>\n",
            "    <title>   </title>\n",
            "    <title lang=\"en\"> Tom &amp; Jerry &#8211; <![CDATA[Café & Co]]> \r\n</title>\n",
            "    <desc><!-- </programme> -->After title</desc>\n",
            "  </programme>\n",
            "  <programme start=\"20260828210000\" stop=\"20260828220000\" channel=\"a&amp;b\">\n",
            "    <desc>No title element</desc>\n",
            "  </programme>\n",
            "</tv>\n"
        );

        let wanted = HashSet::from(["a&b".to_string()]);
        for chunk_size in [1usize, 3, 7, 17, xml.len()] {
            let mut index = EpgIndex::default();
            parse_xmltv_into(
                ChunkedReader {
                    data: xml.as_bytes(),
                    pos: 0,
                    chunk_size,
                },
                &wanted,
                &mut index,
            )
            .unwrap_or_else(|e| panic!("failed at chunk_size={chunk_size}: {e}"));

            let progs = index.programmes_for("a&b", 0, i64::MAX);
            assert_eq!(progs.len(), 2, "chunk_size={chunk_size}");
            assert_eq!(progs[0].title, "Tom & Jerry \u{2013} Café & Co");
            assert_eq!(progs[1].title, "Untitled");
        }
    }

    #[test]
    fn finalizes_equal_start_missing_stops_in_linear_time() {
        let mut programmes = Vec::with_capacity(5_002);
        for i in 0..5_000 {
            programmes.push(EpgProgramme {
                start: 1_000,
                stop: 1_000,
                title: format!("Slot {i}"),
            });
        }
        programmes.push(EpgProgramme {
            start: 2_000,
            stop: 2_000,
            title: "Next".into(),
        });
        programmes.push(EpgProgramme {
            start: 2_000,
            stop: 2_000,
            title: "Next Dup".into(),
        });

        let mut channel = ChannelProgrammes {
            items: programmes,
            max_duration: 0,
        };
        EpgIndex::finalize_programmes(&mut channel);

        assert_eq!(channel.items[0].stop, 2_000);
        assert_eq!(channel.items[4_999].stop, 2_000);
        assert_eq!(channel.items[5_000].stop, 2_000 + EPG_MISSING_STOP_FALLBACK);
        assert_eq!(channel.items[5_001].stop, 2_000 + EPG_MISSING_STOP_FALLBACK);
        assert_eq!(channel.max_duration, EPG_MISSING_STOP_FALLBACK as u64);
    }

    #[test]
    fn binary_search_queries_respect_boundaries_and_long_programmes() {
        let xml = r#"<tv>
  <programme start="20260828000000" stop="20260829000000" channel="ch1"><title>24h Marathon</title></programme>
  <programme start="20260828100000" stop="20260828110000" channel="ch1"><title>Midday</title></programme>
  <programme start="20260828110000" stop="20260828120000" channel="ch1"><title>Noon</title></programme>
  <programme start="20260828200000" stop="20260828210000" channel="ch1"><title>Evening</title></programme>
</tv>"#;
        let mut index = EpgIndex::default();
        parse_xmltv_into(xml.as_bytes(), &HashSet::new(), &mut index).expect("parse");

        let t0 = parse_xmltv_time("20260828000000").unwrap();
        let t10 = parse_xmltv_time("20260828100000").unwrap();
        let t11 = parse_xmltv_time("20260828110000").unwrap();
        let t12 = parse_xmltv_time("20260828120000").unwrap();
        let t20 = parse_xmltv_time("20260828200000").unwrap();
        let t24 = parse_xmltv_time("20260829000000").unwrap();

        // Exact half-open [from, to) boundaries:
        // stop == from is excluded; start == to is excluded.
        let before = index.programmes_for("ch1", t0 - 3600, t0);
        assert!(before.is_empty());

        let after = index.programmes_for("ch1", t24, t24 + 3600);
        assert!(after.is_empty());

        // Long earlier 24h marathon must still be found at [t20, t20+600)
        // (and overlaps Midday/Noon/Evening per drop_overlaps).
        let evening = index.programmes_for("ch1", t20, t20 + 600);
        assert_eq!(evening.len(), 1);
        assert_eq!(evening[0].title, "24h Marathon");

        // Test separate channel without the 24h overlap for exact boundary slicing.
        let xml2 = r#"<tv>
  <programme start="20260828100000" stop="20260828110000" channel="ch2"><title>Midday</title></programme>
  <programme start="20260828110000" stop="20260828120000" channel="ch2"><title>Noon</title></programme>
  <programme start="20260828200000" stop="20260828210000" channel="ch2"><title>Evening</title></programme>
</tv>"#;
        let mut index2 = EpgIndex::default();
        parse_xmltv_into(xml2.as_bytes(), &HashSet::new(), &mut index2).expect("parse");
        let exact_noon = index2.programmes_for("ch2", t11, t12);
        assert_eq!(exact_noon.len(), 1);
        assert_eq!(exact_noon[0].title, "Noon");

        let midday_and_noon = index2.programmes_for("ch2", t10 + 1, t11 + 1);
        assert_eq!(midday_and_noon.len(), 2);
        assert_eq!(midday_and_noon[0].title, "Midday");
        assert_eq!(midday_and_noon[1].title, "Noon");

        // Merging two finalized indices preserves brand-new sources and merges overlapping ones.
        index.merge(index2);
        assert_eq!(index.channel_count(), 2);
        assert!(index.has_channel("ch1"));
        assert!(index.has_channel("ch2"));
    }

    #[test]
    fn enforces_decompressed_size_cap_while_fast_skipping() {
        let mut xml = String::from("<tv><channel id=\"c\"><display-name>");
        xml.push_str(&"x".repeat(4096));
        xml.push_str("</display-name></channel></tv>");
        let limited = LimitedReader::new(xml.as_bytes(), 512);
        let mut index = EpgIndex::default();
        let error = parse_xmltv_into(limited, &HashSet::new(), &mut index)
            .expect_err("must reject stream exceeding size cap");
        assert!(error.to_string().contains("decompressed size limit"));
    }

    #[test]
    fn rejects_parse_when_cancelled_mid_stream() {
        struct FailAfterBytes<'a> {
            data: &'a [u8],
            pos: usize,
            fail_at: usize,
        }
        impl Read for FailAfterBytes<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.pos >= self.fail_at {
                    return Err(std::io::Error::other("EPG load superseded"));
                }
                let n = buf
                    .len()
                    .min(self.fail_at - self.pos)
                    .min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }

        let xml = format!(
            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"skip\"><desc>{}</desc></programme></tv>",
            "a".repeat(2048)
        );
        let mut index = EpgIndex::default();
        let error = parse_xmltv_into(
            FailAfterBytes {
                data: xml.as_bytes(),
                pos: 0,
                fail_at: 300,
            },
            &HashSet::from(["wanted".to_string()]),
            &mut index,
        )
        .expect_err("cancelled stream must fail");
        assert!(error.to_string().contains("superseded"));
    }

    #[test]
    fn rejects_mismatched_and_unclosed_nested_tags_while_skipping() {
        let wanted = HashSet::from(["ch1".to_string()]);
        let cases = [
            // Unclosed <desc> after <title> inside wanted <programme>
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>OK</title><desc>unclosed</programme></tv>"#,
            // Mismatched nested tags inside skipped unwanted <programme>
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="skip"><desc><a></b></desc></programme></tv>"#,
            // Unclosed child tag inside skipped <channel>
            r#"<tv><channel id="1"><display-name>unclosed</channel></tv>"#,
            // Trailing non-whitespace junk inside skipped closing tag
            r#"<tv><channel id="1"><display-name>Ch 1</display-name junk></channel></tv>"#,
            // Trailing non-whitespace junk inside root closing tag of skipped element
            r#"<tv><channel id="1"><display-name>Ch 1</display-name></channel junk></tv>"#,
            // Trailing non-whitespace junk inside kept closing tags
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>OK</title junk></programme></tv>"#,
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>OK</title></programme junk></tv>"#,
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>OK</title></programme></tv junk>"#,
            // Unclosed nested tag inside <title>
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>A<b>B</title></programme></tv>"#,
        ];
        for (i, xml) in cases.iter().enumerate() {
            let mut index = EpgIndex::default();
            parse_xmltv_into(xml.as_bytes(), &wanted, &mut index)
                .expect_err(&format!("case {i} must reject malformed nested tags"));
        }
    }

    #[test]
    fn rejects_invalid_utf8_in_skipped_subtrees_and_handles_split_multibyte_utf8() {
        let wanted = HashSet::from(["ch1".to_string()]);

        // Invalid UTF-8 inside skipped <desc> of unwanted programme.
        let mut bad_desc = Vec::new();
        bad_desc.extend_from_slice(
            br#"<tv><programme start="20260828200000" stop="20260828210000" channel="skip"><desc>bad"#,
        );
        bad_desc.push(0xFF);
        bad_desc.extend_from_slice(b"</desc></programme></tv>");
        let mut index = EpgIndex::default();
        parse_xmltv_into(bad_desc.as_slice(), &wanted, &mut index)
            .expect_err("invalid UTF-8 in skipped <desc> must fail");

        // Invalid UTF-8 inside skipped <channel>.
        let mut bad_channel = Vec::new();
        bad_channel.extend_from_slice(br#"<tv><channel id="1"><display-name>"#);
        bad_channel.push(0xFE);
        bad_channel.extend_from_slice(b"</display-name></channel></tv>");
        let mut index = EpgIndex::default();
        parse_xmltv_into(bad_channel.as_slice(), &wanted, &mut index)
            .expect_err("invalid UTF-8 in skipped <channel> must fail");

        // Truncated trailing UTF-8 sequence at EOF.
        let mut truncated_eof = b"<tv></tv>".to_vec();
        truncated_eof.push(0xC3);
        let mut index = EpgIndex::default();
        parse_xmltv_into(truncated_eof.as_slice(), &wanted, &mut index)
            .expect_err("truncated UTF-8 at EOF must fail");

        // Valid 2-, 3-, and 4-byte UTF-8 characters split 1 byte at a time.
        let valid = concat!(
            "<tv>",
            "<programme start=\"20260828190000\" stop=\"20260828200000\" channel=\"skip\">",
            "<desc>Café €10 🎬</desc></programme>",
            "<programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\">",
            "<title>Café €10 🎬</title><desc>Ignored 📺</desc></programme>",
            "</tv>"
        );
        let mut index = EpgIndex::default();
        parse_xmltv_into(
            ChunkedReader {
                data: valid.as_bytes(),
                pos: 0,
                chunk_size: 1,
            },
            &wanted,
            &mut index,
        )
        .expect("split multi-byte UTF-8 must parse");
        assert_eq!(
            index.programmes_for("ch1", 0, i64::MAX)[0].title,
            "Café €10 🎬"
        );
    }

    #[test]
    fn accepts_doctype_with_apostrophe_and_brackets_in_comments_and_pis() {
        let xml = concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<!DOCTYPE tv [\n",
            "  <!-- don't [ break on comment brackets or quotes -->\n",
            "  <?pi [ ' ?>\n",
            "  <!ELEMENT tv ANY>\n",
            "]>\n",
            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\">",
            "<title>After DOCTYPE</title></programme></tv>"
        );
        let wanted = HashSet::from(["ch1".to_string()]);
        for chunk_size in [1usize, 13, xml.len()] {
            let mut index = EpgIndex::default();
            parse_xmltv_into(
                ChunkedReader {
                    data: xml.as_bytes(),
                    pos: 0,
                    chunk_size,
                },
                &wanted,
                &mut index,
            )
            .unwrap_or_else(|e| panic!("DOCTYPE failed at chunk_size={chunk_size}: {e}"));
            assert_eq!(
                index.programmes_for("ch1", 0, i64::MAX)[0].title,
                "After DOCTYPE"
            );
        }
    }

    #[test]
    fn malformed_channel_attribute_matches_quick_xml_and_avoids_quadratic_stall() {
        let malformed = r#"<tv><programme start="20260828200000" stop="20260828210000" channel="A&B"><title>Bad Attr</title></programme></tv>"#;
        let mut index = EpgIndex::default();
        parse_xmltv_into(
            malformed.as_bytes(),
            &HashSet::from(["A&B".to_string()]),
            &mut index,
        )
        .expect("malformed attribute should parse cleanly");
        assert_eq!(
            index.programme_count(),
            0,
            "quick_xml normalizes malformed attribute to empty string, not literal A&B"
        );

        let mut unfiltered = EpgIndex::default();
        parse_xmltv_into(malformed.as_bytes(), &HashSet::new(), &mut unfiltered)
            .expect("unfiltered parse should match quick_xml fallback");
        assert_eq!(unfiltered.programmes_for("", 0, i64::MAX).len(), 1);

        // Many bare ampersands in an attribute must finish linearly without stalling.
        let many_amps = format!(
            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"{}\"><title>Amp</title></programme></tv>",
            "&".repeat(20_000)
        );
        let mut amp_index = EpgIndex::default();
        parse_xmltv_into(
            many_amps.as_bytes(),
            &HashSet::from(["other".to_string()]),
            &mut amp_index,
        )
        .expect("many bare ampersands should parse linearly");
        assert_eq!(amp_index.programme_count(), 0);
    }

    #[test]
    fn handles_long_chunked_windows_1252_decl_and_rejects_oversized_decl() {
        let mut long_decl = b"<?xml version=\"1.0\"".to_vec();
        long_decl.extend(std::iter::repeat_n(b' ', 340));
        long_decl.extend_from_slice(
            b"encoding=\"windows-1252\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"caf\xe9\"><title>Caf\xe9 Chunked</title></programme></tv>",
        );
        let wanted = HashSet::from(["café".to_string()]);
        let mut index = EpgIndex::default();
        parse_xmltv_into(
            ChunkedReader {
                data: &long_decl,
                pos: 0,
                chunk_size: 1,
            },
            &wanted,
            &mut index,
        )
        .expect("long 1-byte-chunked windows-1252 declaration must parse without panicking");
        assert_eq!(
            index.programmes_for("café", 0, i64::MAX)[0].title,
            "Café Chunked"
        );

        // >4 KiB whitespace-padded UTF-8 declaration (both <128 KiB and >128 KiB) must parse cleanly.
        for pad_len in [5_000usize, EPG_READ_BUF_CAPACITY + 4_096] {
            let mut padded_utf8 = b"<?xml version=\"1.0\"".to_vec();
            padded_utf8.extend(std::iter::repeat_n(b' ', pad_len));
            padded_utf8.extend_from_slice(
                "encoding=\"UTF-8\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"café\"><title>Café Padded</title></programme></tv>"
                    .as_bytes(),
            );
            let mut padded_index = EpgIndex::default();
            parse_xmltv_into(
                ChunkedReader {
                    data: &padded_utf8,
                    pos: 0,
                    chunk_size: 257,
                },
                &wanted,
                &mut padded_index,
            )
            .unwrap_or_else(|e| panic!("padded UTF-8 decl (pad={pad_len}) must parse: {e}"));
            assert_eq!(
                padded_index.programmes_for("café", 0, i64::MAX)[0].title,
                "Café Padded"
            );
        }

        // >128 KiB whitespace-padded windows-1252 declarations (both with encoding before
        // and after the padding) must still decode body bytes 0xC3 0xA9 as "Ã©" (not "é").
        let pad_over_128k = EPG_READ_BUF_CAPACITY + 4_096;
        let win1252_cases = [
            // encoding before >128 KiB trailing padding
            {
                let mut doc = b"<?xml version=\"1.0\" encoding=\"windows-1252\"".to_vec();
                doc.extend(std::iter::repeat_n(b' ', pad_over_128k));
                doc.extend_from_slice(
                    b"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>\xc3\xa9</title></programme></tv>",
                );
                doc
            },
            // encoding after >128 KiB leading padding
            {
                let mut doc = b"<?xml version=\"1.0\"".to_vec();
                doc.extend(std::iter::repeat_n(b' ', pad_over_128k));
                doc.extend_from_slice(
                    b"encoding=\"windows-1252\"?><tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>\xc3\xa9</title></programme></tv>",
                );
                doc
            },
        ];
        let ch1_wanted = HashSet::from(["ch1".to_string()]);
        for (i, doc) in win1252_cases.iter().enumerate() {
            let mut win_idx = EpgIndex::default();
            parse_xmltv_into(
                ChunkedReader {
                    data: doc,
                    pos: 0,
                    chunk_size: 4096,
                },
                &ch1_wanted,
                &mut win_idx,
            )
            .unwrap_or_else(|e| panic!("padded windows-1252 case {i} must parse: {e}"));
            assert_eq!(
                win_idx.programmes_for("ch1", 0, i64::MAX)[0].title,
                "Ã©",
                "case {i}: windows-1252 0xC3 0xA9 must decode as Ã©, not UTF-8 é"
            );
        }

        // Unclosed XML declaration must fail cleanly without panicking.
        let mut unclosed = b"<?xml version=\"1.0\"".to_vec();
        unclosed.extend(std::iter::repeat_n(b' ', 5_000));
        let mut unclosed_index = EpgIndex::default();
        parse_xmltv_into(unclosed.as_slice(), &wanted, &mut unclosed_index)
            .expect_err("unclosed XML declaration must fail cleanly");
    }

    #[test]
    fn streams_large_chunked_ignored_tag_attributes_in_constant_buffer() {
        let large_attr = "a".repeat(2 * 1024 * 1024);
        let xml = format!(
            "<tv generator-info-name=\"{large_attr}\">\
             <channel id=\"{large_attr}\"><display-name>Large Channel</display-name></channel>\
             <custom data=\"{large_attr}\">ignored sibling</custom>\
             <programme start=\"20260828190000\" stop=\"20260828200000\" channel=\"skip\">\
             <icon src=\"https://example.invalid/{large_attr}\"/>\
             <desc data='{large_attr}'>skipped body</desc>\
             </programme>\
             <programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\">\
             <icon src=\"https://example.invalid/{large_attr}\"/>\
             <desc data='{large_attr}'>before title</desc>\
             <title lang=\"{large_attr}\">After Huge <span data=\"{large_attr}\"/>Ignored Attrs</title>\
             <icon src=\"https://example.invalid/{large_attr}\"/>\
             </programme>\
             </tv>"
        );
        let wanted = HashSet::from(["ch1".to_string()]);
        let mut scanner = FastXmltvScanner::new(ChunkedReader {
            data: xml.as_bytes(),
            pos: 0,
            chunk_size: 4096,
        })
        .expect("scanner init");
        let mut index = EpgIndex::default();
        scanner
            .parse(&wanted, "", &mut index)
            .expect("large chunked ignored attributes must parse");
        assert_eq!(
            scanner.buf.len(),
            EPG_READ_BUF_CAPACITY,
            "streaming ignored attributes must not grow the 128 KiB scanner buffer"
        );
        let progs = index.programmes_for("ch1", 0, i64::MAX);
        assert_eq!(progs.len(), 1);
        assert_eq!(progs[0].title, "After Huge Ignored Attrs");
    }

    #[test]
    fn preserves_unsigned_offsets_after_multiple_spaces() {
        let expected_18_utc = parse_xmltv_time("20260828180000 +0000").unwrap();
        let expected_19_utc = parse_xmltv_time("20260828190000 +0000").unwrap();

        assert_eq!(
            parse_xmltv_time("20260828200000  0200"),
            Some(expected_18_utc)
        );
        assert_eq!(
            parse_xmltv_time("20260828200000 \t0200"),
            Some(expected_18_utc)
        );
        let mut cache = XmltvTimeCache::default();
        assert_eq!(
            cache.parse_start(b"20260828200000  0200"),
            Some(expected_18_utc)
        );

        let win1252 = b"<?xml version=\"1.0\" encoding=\"windows-1252\"?><tv><programme start=\"20260828200000  0200\" stop=\"20260828210000  0200\" channel=\"ch1\"><title>Caf\xe9</title></programme></tv>";
        let mut index = EpgIndex::default();
        parse_xmltv_into(
            win1252.as_slice(),
            &HashSet::from(["ch1".to_string()]),
            &mut index,
        )
        .expect("windows-1252 guide should parse");
        let progs = index.programmes_for("ch1", 0, i64::MAX);
        assert_eq!(progs.len(), 1);
        assert_eq!(progs[0].start, expected_18_utc);
        assert_eq!(progs[0].stop, expected_19_utc);
    }

    #[test]
    fn keeps_first_duplicate_programme_attributes_across_all_paths() {
        let utf8_xml = r#"<tv><programme channel="a" channel="b" start="20260828200000 +0000" start="20260828220000 +0000" stop="20260828210000 +0000" stop="20260828230000 +0000"><title>First Wins</title></programme></tv>"#;
        let win1252_xml = b"<?xml version=\"1.0\" encoding=\"windows-1252\"?><tv><programme channel=\"a\" channel=\"b\" start=\"20260828200000 +0000\" start=\"20260828220000 +0000\" stop=\"20260828210000 +0000\" stop=\"20260828230000 +0000\"><title>First Wins</title></programme></tv>";
        let wanted = HashSet::from(["a".to_string()]);
        let expected_start = parse_xmltv_time("20260828200000 +0000").unwrap();
        let expected_stop = parse_xmltv_time("20260828210000 +0000").unwrap();

        // Fast UTF-8 buffer path
        let mut fast_index = EpgIndex::default();
        parse_xmltv_into(utf8_xml.as_bytes(), &wanted, &mut fast_index)
            .expect("fast UTF-8 path should parse");
        let fast_progs = fast_index.programmes_for("a", 0, i64::MAX);
        assert_eq!(fast_progs.len(), 1);
        assert_eq!(fast_progs[0].start, expected_start);
        assert_eq!(fast_progs[0].stop, expected_stop);
        assert_eq!(fast_progs[0].title, "First Wins");

        // Slow UTF-8 chunked path: pad past the initial encoding probe so `<programme>`
        // straddles 5-byte refills and exercises `programme_attrs`.
        let padded_utf8 = format!(
            "<tv><!-- {} --><programme channel=\"a\" channel=\"b\" start=\"20260828200000 +0000\" start=\"20260828220000 +0000\" stop=\"20260828210000 +0000\" stop=\"20260828230000 +0000\"><title>First Wins</title></programme></tv>",
            "p".repeat(ENCODING_PREFIX_PROBE_LEN + 64)
        );
        let mut chunked_index = EpgIndex::default();
        parse_xmltv_into(
            ChunkedReader {
                data: padded_utf8.as_bytes(),
                pos: 0,
                chunk_size: 5,
            },
            &wanted,
            &mut chunked_index,
        )
        .expect("chunked UTF-8 path should parse");
        let chunked_progs = chunked_index.programmes_for("a", 0, i64::MAX);
        assert_eq!(chunked_progs, fast_progs);

        // Non-UTF-8 DecodingReader fallback path
        let mut win_index = EpgIndex::default();
        parse_xmltv_into(win1252_xml.as_slice(), &wanted, &mut win_index)
            .expect("windows-1252 path should parse");
        let win_progs = win_index.programmes_for("a", 0, i64::MAX);
        assert_eq!(win_progs, fast_progs);
    }

    #[test]
    fn valueless_attribute_does_not_consume_title_text() {
        let xml = br#"<tv><programme channel="ch" start="20260828200000" vendor><title>name="A">B</title></programme></tv>"#;
        let mut index = EpgIndex::default();
        parse_xmltv_into(xml.as_slice(), &HashSet::new(), &mut index).unwrap();
        assert_eq!(
            index.programmes_for("ch", 0, i64::MAX)[0].title,
            r#"name="A">B"#
        );
    }

    #[test]
    fn validates_prologue_using_the_selected_encoding() {
        for (open, close) in [("<!--", "-->"), ("<?vendor ", "?>")] {
            for payload in [b"\xff".as_slice(), "é🌍".as_bytes()] {
                for padding in [0, EPG_READ_BUF_CAPACITY] {
                    for encoding in ["", "UTF-8", "windows-1252"] {
                        let mut xml = open.as_bytes().to_vec();
                        xml.extend(std::iter::repeat_n(b'x', padding));
                        xml.extend_from_slice(payload);
                        xml.extend_from_slice(close.as_bytes());
                        if !encoding.is_empty() {
                            xml.extend_from_slice(
                                format!("<?xml version='1.0' encoding='{encoding}'?>").as_bytes(),
                            );
                        }
                        xml.extend_from_slice(b"<tv><programme channel='ch' start='20260828200000'><title>Guide</title></programme></tv>");
                        for chunk_size in [1, 7, xml.len()] {
                            let mut index = EpgIndex::default();
                            let result = parse_xmltv_into(
                                ChunkedReader {
                                    data: &xml,
                                    pos: 0,
                                    chunk_size,
                                },
                                &HashSet::new(),
                                &mut index,
                            );
                            let valid =
                                encoding == "windows-1252" || std::str::from_utf8(payload).is_ok();
                            assert_eq!(
                                result.is_ok(),
                                valid,
                                "{encoding}, {open}, padding {padding}, chunk {chunk_size}: {result:?}"
                            );
                            assert_eq!(index.programme_count(), usize::from(valid));
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn finds_wanted_programmes_inside_unwanted_programmes() {
        for declaration in ["", "<?xml version='1.0' encoding='windows-1252'?>"] {
            for outer in [" channel='other'", "", " channel='wanted' start='invalid'"] {
                let xml = format!(
                    "{declaration}<tv><programme{outer}><desc>Skip <!-- <programme> --> <![CDATA[<programme>]]></desc><vendor><programme channel='wanted' start='20260828200000'><title>Nested</title></programme></vendor></programme><programme channel='wanted' start='20260828210000'><title>Next</title></programme></tv>"
                );
                for chunk_size in [1, 7, xml.len()] {
                    let mut index = EpgIndex::default();
                    parse_xmltv_into(
                        ChunkedReader {
                            data: xml.as_bytes(),
                            pos: 0,
                            chunk_size,
                        },
                        &HashSet::from(["wanted".to_string()]),
                        &mut index,
                    )
                    .unwrap();
                    let titles: Vec<_> = index
                        .programmes_for("wanted", 0, i64::MAX)
                        .into_iter()
                        .map(|p| p.title)
                        .collect();
                    assert_eq!(
                        titles,
                        ["Nested", "Next"],
                        "{declaration}, {outer}, chunk {chunk_size}"
                    );
                    assert_eq!(index.programmes_for("other", 0, i64::MAX).len(), 0);
                }
            }
        }
    }

    #[test]
    fn honors_encoding_after_comments_and_processing_instructions() {
        let mut xml = b" <!-- <?xml encoding='UTF-8'?> ".to_vec();
        xml.extend(std::iter::repeat_n(b'x', EPG_READ_BUF_CAPACITY));
        xml.extend_from_slice(b"--> <?vendor info?>\n<?xml version='1.0' encoding='windows-1252'?>\
            <tv><programme channel='ch' start='20260828200000'><title>Caf\xe9</title></programme></tv>");
        for chunk_size in [7, xml.len()] {
            let mut index = EpgIndex::default();
            parse_xmltv_into(
                ChunkedReader {
                    data: &xml,
                    pos: 0,
                    chunk_size,
                },
                &HashSet::new(),
                &mut index,
            )
            .unwrap();
            assert_eq!(index.programmes_for("ch", 0, i64::MAX)[0].title, "Café");
        }
    }

    #[test]
    fn unquoted_first_attribute_blocks_its_duplicate() {
        let xml = br#"<tv>
            <programme channel=bare channel="ch" start="20260828190000"><title>Skip</title></programme>
            <programme channel="ch" start="20260828200000" stop=bare stop="20260828210000"><title>Keep</title></programme>
        </tv>"#;
        let mut index = EpgIndex::default();
        parse_xmltv_into(xml.as_slice(), &HashSet::new(), &mut index).unwrap();
        let items = index.programmes_for("ch", 0, i64::MAX);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].stop - items[0].start, EPG_MISSING_STOP_FALLBACK);
    }

    #[test]
    fn finds_programmes_and_titles_inside_vendor_elements() {
        for declaration in ["", "<?xml version='1.0' encoding='windows-1252'?>"] {
            let xml = format!(
                "{declaration}<tv><list><programme channel='ch' start='20260828200000'>\
                <meta><text><title>Nested</title></text></meta><title>Second</title>\
                </programme></list></tv>"
            );
            let mut index = EpgIndex::default();
            parse_xmltv_into(xml.as_bytes(), &HashSet::new(), &mut index).unwrap();
            assert_eq!(index.programmes_for("ch", 0, i64::MAX)[0].title, "Nested");
        }
    }

    #[test]
    fn rejects_elements_after_xmltv_root_and_allows_trailing_misc() {
        let wanted = HashSet::from(["ch1".to_string()]);
        let invalid_cases = [
            r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>OK</title></programme></tv><extra><broken"#,
            r#"<tv></tv><extra/>"#,
            r#"<tv/><extra/>"#,
            r#"<tv></tv><tv></tv>"#,
            r#"<tv></tv><extra></extra>"#,
            r#"<tv></tv><?xml version="1.0"?>"#,
            r#"<tv></tv><?XML version="1.0"?>"#,
        ];

        for (i, body) in invalid_cases.iter().enumerate() {
            let mut utf8_index = EpgIndex::default();
            parse_xmltv_into(body.as_bytes(), &wanted, &mut utf8_index)
                .expect_err(&format!("UTF-8 case {i} must reject invalid epilogue"));
            assert_eq!(utf8_index.programme_count(), 0);

            let win1252 = format!("<?xml version=\"1.0\" encoding=\"windows-1252\"?>{body}");
            let mut win_index = EpgIndex::default();
            parse_xmltv_into(win1252.as_bytes(), &wanted, &mut win_index).expect_err(&format!(
                "windows-1252 case {i} must reject invalid epilogue"
            ));
            assert_eq!(win_index.programme_count(), 0);
        }

        let valid_trailing = concat!(
            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\">",
            "<title>With Trailing Misc</title></programme></tv>",
            "  \n <!-- trailing comment --> \n <?pi trailing?> <?xml-stylesheet type=\"text/xsl\" href=\"a.xsl\"?> \n",
            "Guide footer &amp; credits"
        );
        let mut utf8_ok = EpgIndex::default();
        parse_xmltv_into(valid_trailing.as_bytes(), &wanted, &mut utf8_ok)
            .expect("UTF-8 trailing whitespace, comment, and PI should parse");
        assert_eq!(
            utf8_ok.programmes_for("ch1", 0, i64::MAX)[0].title,
            "With Trailing Misc"
        );

        let win1252_ok_doc =
            format!("<?xml version=\"1.0\" encoding=\"windows-1252\"?>{valid_trailing}");
        let mut win_ok = EpgIndex::default();
        parse_xmltv_into(win1252_ok_doc.as_bytes(), &wanted, &mut win_ok)
            .expect("windows-1252 trailing whitespace, comment, and PI should parse");
        assert_eq!(
            win_ok.programmes_for("ch1", 0, i64::MAX)[0].title,
            "With Trailing Misc"
        );
    }

    #[test]
    fn resolves_long_zero_padded_numeric_char_refs_in_titles() {
        let xml = format!(
            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>&#{}65; &#x{}42;</title></programme></tv>",
            "0".repeat(80),
            "0".repeat(80),
        );
        let wanted = HashSet::from(["ch1".to_string()]);
        for chunk_size in [1usize, 17, xml.len()] {
            let mut index = EpgIndex::default();
            parse_xmltv_into(
                ChunkedReader {
                    data: xml.as_bytes(),
                    pos: 0,
                    chunk_size,
                },
                &wanted,
                &mut index,
            )
            .unwrap_or_else(|e| panic!("long char ref failed at chunk_size={chunk_size}: {e}"));
            assert_eq!(index.programmes_for("ch1", 0, i64::MAX)[0].title, "A B");
        }
    }

    #[test]
    fn recovers_valid_programme_attrs_after_unquoted_vendor_value() {
        let wanted = HashSet::from(["a".to_string()]);
        let body = concat!(
            r#"<tv>"#,
            r#"<programme vendor=bare channel="a" channel="b" start="20260828200000 +0000" start="20260828220000 +0000" stop="20260828210000 +0000"><title>Recovered</title></programme>"#,
            r#"</tv>"#,
        );
        let mut utf8_index = EpgIndex::default();
        parse_xmltv_into(body.as_bytes(), &wanted, &mut utf8_index)
            .expect("UTF-8 path should recover attrs after unquoted vendor value");
        let utf8_progs = utf8_index.programmes_for("a", 0, i64::MAX);
        assert_eq!(utf8_progs.len(), 1);
        assert_eq!(utf8_progs[0].title, "Recovered");
        assert_eq!(
            utf8_progs[0].start,
            parse_xmltv_time("20260828200000 +0000").unwrap()
        );
        assert_eq!(
            utf8_progs[0].stop,
            parse_xmltv_time("20260828210000 +0000").unwrap()
        );

        let win1252 = format!("<?xml version=\"1.0\" encoding=\"windows-1252\"?>{body}");
        let mut win_index = EpgIndex::default();
        parse_xmltv_into(win1252.as_bytes(), &wanted, &mut win_index)
            .expect("windows-1252 path should match");
        assert_eq!(win_index.programmes_for("a", 0, i64::MAX), utf8_progs);
    }

    #[test]
    fn infers_omitted_stop_after_merging_existing_channel_programmes() {
        let wanted = HashSet::from(["ch1".to_string()]);
        let first_doc = r#"<tv><programme channel="ch1" start="20260828210000 +0000" stop="20260828220000 +0000"><title>Late Show</title></programme></tv>"#;
        let second_doc = r#"<tv><programme channel="ch1" start="20260828200000 +0000"><title>Early Show</title></programme></tv>"#;
        let t20 = parse_xmltv_time("20260828200000 +0000").unwrap();
        let t21 = parse_xmltv_time("20260828210000 +0000").unwrap();
        let t22 = parse_xmltv_time("20260828220000 +0000").unwrap();

        for win1252 in [false, true] {
            let mut index = EpgIndex::default();
            let prefix = if win1252 {
                "<?xml version=\"1.0\" encoding=\"windows-1252\"?>"
            } else {
                ""
            };
            let doc1 = format!("{prefix}{first_doc}");
            let doc2 = format!("{prefix}{second_doc}");
            parse_xmltv_into_with_source(doc1.as_bytes(), &wanted, "src1", &mut index).unwrap();
            parse_xmltv_into_with_source(doc2.as_bytes(), &wanted, "src1", &mut index).unwrap();

            let progs =
                index.programmes_for_sources(&["src1".to_string()], "ch1", t20 - 60, t22 + 60);
            assert_eq!(progs.len(), 2, "win1252={win1252} should retain both shows");
            assert_eq!(progs[0].title, "Early Show");
            assert_eq!(progs[0].start, t20);
            assert_eq!(progs[0].stop, t21);
            assert_eq!(progs[1].title, "Late Show");
            assert_eq!(progs[1].start, t21);
            assert_eq!(progs[1].stop, t22);
        }
    }
}
