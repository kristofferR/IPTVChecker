use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::sync::LazyLock;

use crate::error::AppError;
use crate::models::channel::ChannelResult;
use crate::models::scan_log::{ChannelAttemptDebugLog, ChannelDebugLog};

const CHECKPOINT_IO_BUFFER_BYTES: usize = 64 * 1024;
const PARALLEL_LOAD_THRESHOLD_BYTES: u64 = 512 * 1024;
const PARALLEL_LOAD_CHUNK_BYTES: usize = 1024 * 1024;
const MAX_PARALLEL_LOAD_WORKERS: usize = 3;
const REDACTED_QUERY_VALUE: &str = "REDACTED";
const REDACTED_PATH_SEGMENT: &str = "REDACTED";
static URL_IN_TEXT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r#"https?://[^\s"'<>]+"#).expect("valid URL regex"));
static CATCHUP_SOURCE_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?i)(catchup-source\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s,]+))"#)
        .expect("valid catch-up source regex")
});

fn contains_ascii_ignore_case(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    if h.len() < n.len() {
        return false;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

pub(crate) fn sanitize_url_for_persistence(url: &str) -> String {
    let trimmed = url.trim();
    let Ok(mut parsed) = url::Url::parse(trimmed) else {
        let without_fragment = trimmed.split_once('#').map_or(trimmed, |(value, _)| value);
        let (base, query) = without_fragment
            .split_once('?')
            .map_or((without_fragment, None), |(base, query)| {
                (base, Some(query))
            });
        let base = strip_url_authority_userinfo(base);
        let sanitized_base = redact_provider_path_credentials(&base).unwrap_or(base);
        let Some(query) = query else {
            return sanitized_base;
        };
        if query.is_empty() {
            return sanitized_base;
        }

        let mut serializer = url::form_urlencoded::Serializer::new(String::new());
        for (key, _) in url::form_urlencoded::parse(query.as_bytes()) {
            serializer.append_pair(&key, REDACTED_QUERY_VALUE);
        }
        return format!("{}?{}", sanitized_base, serializer.finish());
    };

    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_fragment(None);
    if let Some(path) = redact_provider_path_credentials(parsed.path()) {
        parsed.set_path(&path);
    }

    if let Some(raw_query) = parsed.query() {
        let mut serializer =
            url::form_urlencoded::Serializer::new(String::with_capacity(raw_query.len()));
        let mut has_pairs = false;
        for (key, _) in url::form_urlencoded::parse(raw_query.as_bytes()) {
            serializer.append_pair(&key, REDACTED_QUERY_VALUE);
            has_pairs = true;
        }
        if has_pairs {
            let redacted = serializer.finish();
            parsed.set_query(Some(&redacted));
        } else {
            parsed.set_query(None);
        }
    }

    parsed.into()
}

fn strip_url_authority_userinfo(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let authority_start = scheme_end + 3;
    let authority_end = url[authority_start..]
        .find('/')
        .map_or(url.len(), |offset| authority_start + offset);
    let authority = &url[authority_start..authority_end];
    let Some(userinfo_end) = authority.rfind('@') else {
        return url.to_string();
    };

    format!(
        "{}{}{}",
        &url[..authority_start],
        &authority[userinfo_end + 1..],
        &url[authority_end..]
    )
}

fn redact_provider_path_credentials(path: &str) -> Option<String> {
    if !contains_ascii_ignore_case(path, "timeshift") {
        return None;
    }
    let mut segments: Vec<&str> = path.split('/').collect();
    let credential_positions = segments.iter().enumerate().find_map(|(index, segment)| {
        if !segment.eq_ignore_ascii_case("timeshift") || segments.len() < index + 6 {
            return None;
        }

        let duration = segments[index + 3];
        let start = segments[index + 4];
        let stream_id = segments[index + 5].split('.').next().unwrap_or_default();
        let valid_duration = duration == "${duration}"
            || duration.eq_ignore_ascii_case("$%7Bduration%7D")
            || duration.eq_ignore_ascii_case("%24%7Bduration%7D")
            || (!duration.is_empty()
                && duration.chars().all(|character| character.is_ascii_digit()));
        let valid_start = start == "${start}"
            || start.eq_ignore_ascii_case("$%7Bstart%7D")
            || start.eq_ignore_ascii_case("%24%7Bstart%7D")
            || start == "${offset}"
            || start.eq_ignore_ascii_case("$%7Boffset%7D")
            || start.eq_ignore_ascii_case("%24%7Boffset%7D")
            || (!start.is_empty() && start.chars().all(|character| character.is_ascii_digit()));
        let valid_stream_id = !stream_id.is_empty()
            && stream_id
                .chars()
                .all(|character| character.is_ascii_digit());

        (valid_duration && valid_start && valid_stream_id).then_some((index + 1, index + 2))
    });

    let (username, password) = credential_positions?;
    segments[username] = REDACTED_PATH_SEGMENT;
    segments[password] = REDACTED_PATH_SEGMENT;
    Some(segments.join("/"))
}

pub(crate) fn sanitize_extinf_for_persistence(extinf_line: &str) -> String {
    if extinf_line.is_ascii() && !contains_ascii_ignore_case(extinf_line, "catchup-source") {
        return extinf_line.to_string();
    }
    CATCHUP_SOURCE_RE
        .replace_all(extinf_line, |captures: &regex::Captures<'_>| {
            let value = captures
                .get(2)
                .or_else(|| captures.get(3))
                .or_else(|| captures.get(4))
                .map_or("", |capture| capture.as_str());
            let quote = if captures.get(2).is_some() {
                "\""
            } else if captures.get(3).is_some() {
                "'"
            } else {
                ""
            };
            format!(
                "{}{}{}{}",
                &captures[1],
                quote,
                sanitize_url_for_persistence(value),
                quote
            )
        })
        .into_owned()
}

fn sanitize_extinf_in_place(extinf_line: &mut String) {
    if !extinf_line.is_ascii() || contains_ascii_ignore_case(extinf_line, "catchup-source") {
        *extinf_line = sanitize_extinf_for_persistence(extinf_line);
    }
}

fn write_sanitized_log_entry<W: Write>(
    writer: &mut W,
    entry: &str,
    cached_url: Option<(&str, &str)>,
) -> std::io::Result<()> {
    let mut first = true;
    for token in entry.split_whitespace() {
        if !first {
            writer.write_all(b" ")?;
        }
        first = false;
        if token.starts_with("http://") || token.starts_with("https://") {
            if let Some((raw, sanitized)) = cached_url
                && token == raw
            {
                writer.write_all(sanitized.as_bytes())?;
            } else {
                let sanitized = sanitize_url_for_persistence(token);
                writer.write_all(sanitized.as_bytes())?;
            }
        } else {
            writer.write_all(token.as_bytes())?;
        }
    }
    writer.write_all(b"\n")
}

fn sanitize_log_entry(entry: &str) -> String {
    let mut out = Vec::with_capacity(entry.len() + 1);
    let _ = write_sanitized_log_entry(&mut out, entry, None);
    if out.last() == Some(&b'\n') {
        out.pop();
    }
    String::from_utf8(out).unwrap_or_default()
}

#[derive(Debug, Clone)]
pub struct CheckpointWriteEntry {
    pub log_entry: String,
    pub result: ChannelResult,
}

#[derive(Debug, Clone)]
pub struct CheckpointWriteEntryWithLog {
    pub log_entry: String,
    pub result: ChannelResult,
    pub channel_log: ChannelDebugLog,
}

#[derive(Debug, Clone)]
pub struct CheckpointResumeEntry {
    pub result: ChannelResult,
    pub channel_log: Option<ChannelDebugLog>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct PersistedCheckpointEntry {
    result: ChannelResult,
    #[serde(default)]
    channel_log: Option<ChannelDebugLog>,
}

fn sanitize_url_cached(url: &str, primary_raw: &str, primary_sanitized: &str) -> String {
    if url == primary_raw {
        primary_sanitized.to_string()
    } else {
        sanitize_url_for_persistence(url)
    }
}

fn sanitize_embedded_urls_in_place(value: &mut Option<String>) {
    let Some(text) = value.as_mut() else {
        return;
    };
    if !text.contains("://") {
        return;
    }
    if let std::borrow::Cow::Owned(replaced) = URL_IN_TEXT_RE
        .replace_all(text, |captures: &regex::Captures<'_>| {
            sanitize_url_for_persistence(&captures[0])
        })
    {
        *text = replaced;
    }
}

fn sanitize_attempt_log_in_place(
    attempt: &mut ChannelAttemptDebugLog,
    primary_raw: &str,
    primary_sanitized: &str,
) {
    for url in &mut attempt.redirect_chain {
        *url = sanitize_url_cached(url, primary_raw, primary_sanitized);
    }
    sanitize_embedded_urls_in_place(&mut attempt.reason);
}

fn sanitize_channel_log_in_place(
    channel_log: &mut ChannelDebugLog,
    primary_raw: &str,
    primary_sanitized: &str,
) {
    channel_log.channel_url =
        sanitize_url_cached(&channel_log.channel_url, primary_raw, primary_sanitized);
    for url in &mut channel_log.redirect_chain {
        *url = sanitize_url_cached(url, primary_raw, primary_sanitized);
    }
    sanitize_embedded_urls_in_place(&mut channel_log.final_reason);
    sanitize_embedded_urls_in_place(&mut channel_log.screenshot_error_reason);
    sanitize_embedded_urls_in_place(&mut channel_log.probe_error_reason);
    sanitize_embedded_urls_in_place(&mut channel_log.diagnostics_output);
    for attempt in &mut channel_log.attempts {
        sanitize_attempt_log_in_place(attempt, primary_raw, primary_sanitized);
    }
}

fn sanitize_result_in_place(result: &mut ChannelResult) -> (String, String) {
    let primary_raw = std::mem::take(&mut result.url);
    let primary_sanitized = sanitize_url_for_persistence(&primary_raw);
    result.url = primary_sanitized.clone();
    if let Some(stream_url) = result.stream_url.as_mut() {
        *stream_url = sanitize_url_cached(stream_url, &primary_raw, &primary_sanitized);
    }
    if let Some(catchup_source) = result.catchup_source.as_mut() {
        *catchup_source = sanitize_url_cached(catchup_source, &primary_raw, &primary_sanitized);
    }
    sanitize_extinf_in_place(&mut result.extinf_line);
    (primary_raw, primary_sanitized)
}

fn sanitize_result_for_persistence(result: &ChannelResult) -> ChannelResult {
    let mut sanitized = result.clone();
    let _ = sanitize_result_in_place(&mut sanitized);
    sanitized
}

/// Load processed channels from a checkpoint log file.
/// Returns (set of channel URLs, last_index).
pub fn load_processed_channels(log_file: &str) -> (HashSet<String>, usize) {
    let path = Path::new(log_file);
    let Ok(file) = std::fs::File::open(path) else {
        return (HashSet::new(), 0);
    };

    let mut reader = BufReader::with_capacity(CHECKPOINT_IO_BUFFER_BYTES, file);
    let mut line = String::new();
    let mut processed = HashSet::new();
    let mut last_index: usize = 0;

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return (HashSet::new(), 0),
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Extract URL: last whitespace-separated token starting with http:// or https://
        if let Some(url) = trimmed
            .split_whitespace()
            .rev()
            .find(|t| t.starts_with("http://") || t.starts_with("https://"))
        {
            processed.insert(url.to_string());
        }
        // Extract index for last_index tracking
        if let Some((index_part, _)) = trimmed.split_once(" - ") {
            let index_str = index_part.split_whitespace().next().unwrap_or("");
            if let Ok(idx) = index_str.parse::<usize>() {
                last_index = last_index.max(idx);
            }
        }
    }

    (processed, last_index)
}

/// Write a single log entry to the checkpoint file.
pub fn write_log_entry(log_file: &str, entry: &str) -> Result<(), AppError> {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_file)
        .map_err(AppError::Io)?;

    let sanitized = sanitize_log_entry(entry);
    writeln!(file, "{}", sanitized).map_err(AppError::Io)?;
    Ok(())
}

fn build_resumed_channel_log(result: &ChannelResult) -> ChannelDebugLog {
    ChannelDebugLog {
        channel_index: result.index,
        channel_name: result.name.clone(),
        channel_url: result.url.clone(),
        final_verdict: result.status.to_string(),
        final_reason: result.error_reason.clone(),
        screenshot_error_reason: result.screenshot_error_reason.clone(),
        probe_error_reason: result.probe_error_reason.clone(),
        ..ChannelDebugLog::default()
    }
}

fn parse_checkpoint_line(line: &[u8]) -> Option<CheckpointResumeEntry> {
    let start = line.iter().position(|b| !b.is_ascii_whitespace())?;
    let end = line
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(start, |idx| idx + 1);
    let trimmed = &line[start..end];
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with(b"{\"result\":") {
        if let Ok(entry) = serde_json::from_slice::<PersistedCheckpointEntry>(trimmed) {
            let channel_log = entry
                .channel_log
                .or_else(|| Some(build_resumed_channel_log(&entry.result)));
            return Some(CheckpointResumeEntry {
                result: entry.result,
                channel_log,
            });
        }
        if let Ok(result) = serde_json::from_slice::<ChannelResult>(trimmed) {
            return Some(CheckpointResumeEntry {
                channel_log: Some(build_resumed_channel_log(&result)),
                result,
            });
        }
    } else {
        if let Ok(result) = serde_json::from_slice::<ChannelResult>(trimmed) {
            return Some(CheckpointResumeEntry {
                channel_log: Some(build_resumed_channel_log(&result)),
                result,
            });
        }
        if let Ok(entry) = serde_json::from_slice::<PersistedCheckpointEntry>(trimmed) {
            let channel_log = entry
                .channel_log
                .or_else(|| Some(build_resumed_channel_log(&entry.result)));
            return Some(CheckpointResumeEntry {
                result: entry.result,
                channel_log,
            });
        }
    }
    None
}

fn is_blank_ascii(line: &[u8]) -> bool {
    line.iter().all(|b| b.is_ascii_whitespace())
}

fn load_checkpoint_entries_sequential(
    file: std::fs::File,
    checkpoint_file: &str,
) -> Vec<CheckpointResumeEntry> {
    let mut reader = BufReader::with_capacity(CHECKPOINT_IO_BUFFER_BYTES, file);
    let mut line = Vec::with_capacity(8192);
    let mut entries = Vec::<CheckpointResumeEntry>::new();
    let mut slot_by_index = HashMap::<usize, usize>::new();
    let mut is_sorted = true;
    let mut prev_index: Option<usize> = None;
    let mut malformed = 0u32;

    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(err) => {
                log::warn!("Failed to read checkpoint file {checkpoint_file}: {err}");
                break;
            }
        }
        if is_blank_ascii(&line) {
            continue;
        }
        if let Some(entry) = parse_checkpoint_line(&line) {
            let idx = entry.result.index;
            if let Some(&slot) = slot_by_index.get(&idx) {
                entries[slot] = entry;
            } else {
                if let Some(prev) = prev_index
                    && idx < prev
                {
                    is_sorted = false;
                }
                prev_index = Some(idx);
                let slot = entries.len();
                slot_by_index.insert(idx, slot);
                entries.push(entry);
            }
        } else {
            malformed += 1;
        }
    }
    if malformed > 0 {
        log::warn!("Checkpoint {checkpoint_file}: skipped {malformed} malformed JSON line(s)");
    }

    if !is_sorted {
        entries.sort_unstable_by_key(|entry| entry.result.index);
    }
    entries
}

fn load_checkpoint_entries_parallel(
    mut file: std::fs::File,
    checkpoint_file: &str,
    workers: usize,
) -> Vec<CheckpointResumeEntry> {
    struct RawChunk {
        chunk_id: usize,
        bytes: Vec<u8>,
    }
    struct ParsedChunk {
        chunk_id: usize,
        entries: Vec<(usize, CheckpointResumeEntry)>,
        malformed: u32,
    }

    let (chunk_tx, chunk_rx) = std::sync::mpsc::sync_channel::<RawChunk>(2);
    let (parsed_tx, parsed_rx) = std::sync::mpsc::sync_channel::<ParsedChunk>(2);
    let chunk_rx = std::sync::Mutex::new(chunk_rx);

    let mut entries = Vec::<CheckpointResumeEntry>::new();
    let mut slot_by_index = HashMap::<usize, (usize, (usize, usize))>::new();
    let mut is_sorted = true;
    let mut prev_index: Option<usize> = None;
    let mut malformed = 0u32;

    std::thread::scope(|scope| {
        // Reader thread streams bounded 2 MiB line-aligned chunks so peak raw
        // buffer stays small (~8 MiB) even for 100+ MB checkpoint files.
        scope.spawn(move || {
            let mut carry = Vec::<u8>::new();
            let mut chunk_id = 0usize;
            loop {
                let mut buf = Vec::with_capacity(PARALLEL_LOAD_CHUNK_BYTES + carry.len());
                buf.extend_from_slice(&carry);
                carry.clear();

                let target = PARALLEL_LOAD_CHUNK_BYTES;
                let mut read_total = 0usize;
                let mut hit_eof = false;
                while read_total < target {
                    let old_len = buf.len();
                    let to_read = (target - read_total).min(256 * 1024);
                    buf.resize(old_len + to_read, 0);
                    match file.read(&mut buf[old_len..]) {
                        Ok(0) => {
                            buf.truncate(old_len);
                            hit_eof = true;
                            break;
                        }
                        Ok(n) => {
                            buf.truncate(old_len + n);
                            read_total += n;
                        }
                        Err(err) => {
                            buf.truncate(old_len);
                            log::warn!("Failed to read checkpoint file {checkpoint_file}: {err}");
                            hit_eof = true;
                            break;
                        }
                    }
                }

                if buf.is_empty() {
                    break;
                }

                if !hit_eof {
                    if let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') {
                        carry.extend_from_slice(&buf[last_nl + 1..]);
                        buf.truncate(last_nl + 1);
                    } else {
                        // Single line larger than chunk size: keep accumulating.
                        carry = buf;
                        continue;
                    }
                }

                if !buf.is_empty() {
                    if chunk_tx
                        .send(RawChunk {
                            chunk_id,
                            bytes: buf,
                        })
                        .is_err()
                    {
                        break;
                    }
                    chunk_id += 1;
                }
                if hit_eof {
                    break;
                }
            }
            drop(chunk_tx);
        });

        for _ in 0..workers {
            let rx_ref = &chunk_rx;
            let tx = parsed_tx.clone();
            scope.spawn(move || {
                loop {
                    let chunk = {
                        let Ok(guard) = rx_ref.lock() else {
                            break;
                        };
                        match guard.recv() {
                            Ok(chunk) => chunk,
                            Err(_) => break,
                        }
                    };
                    let mut parsed_entries = Vec::new();
                    let mut local_malformed = 0u32;
                    for (line_idx, raw_line) in chunk.bytes.split(|&b| b == b'\n').enumerate() {
                        if is_blank_ascii(raw_line) {
                            continue;
                        }
                        if let Some(entry) = parse_checkpoint_line(raw_line) {
                            parsed_entries.push((line_idx, entry));
                        } else {
                            local_malformed += 1;
                        }
                    }
                    if tx
                        .send(ParsedChunk {
                            chunk_id: chunk.chunk_id,
                            entries: parsed_entries,
                            malformed: local_malformed,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            });
        }
        drop(parsed_tx);

        for chunk in parsed_rx {
            malformed = malformed.saturating_add(chunk.malformed);
            for (line_idx, entry) in chunk.entries {
                let idx = entry.result.index;
                let order = (chunk.chunk_id, line_idx);
                if let Some((slot, existing_order)) = slot_by_index.get_mut(&idx) {
                    if order > *existing_order {
                        entries[*slot] = entry;
                        *existing_order = order;
                    }
                } else {
                    if let Some(prev) = prev_index
                        && idx < prev
                    {
                        is_sorted = false;
                    }
                    prev_index = Some(idx);
                    let slot = entries.len();
                    slot_by_index.insert(idx, (slot, order));
                    entries.push(entry);
                }
            }
        }
    });

    if malformed > 0 {
        log::warn!("Checkpoint {checkpoint_file}: skipped {malformed} malformed JSON line(s)");
    }
    if !is_sorted {
        entries.sort_unstable_by_key(|entry| entry.result.index);
    }
    entries
}

/// Load checkpointed resume entries and keep the latest entry per index.
pub fn load_checkpoint_entries(checkpoint_file: &str) -> Vec<CheckpointResumeEntry> {
    let path = Path::new(checkpoint_file);
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(err) => {
            log::warn!("Failed to read checkpoint file {checkpoint_file}: {err}");
            return Vec::new();
        }
    };

    let file_len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let workers = std::thread::available_parallelism()
        .map(|n| n.get().min(MAX_PARALLEL_LOAD_WORKERS))
        .unwrap_or(1);

    if file_len >= PARALLEL_LOAD_THRESHOLD_BYTES && workers >= 2 {
        load_checkpoint_entries_parallel(file, checkpoint_file, workers)
    } else {
        load_checkpoint_entries_sequential(file, checkpoint_file)
    }
}

/// Load checkpointed channel results (JSON lines) and keep the latest result per index.
pub fn load_checkpoint_results(checkpoint_file: &str) -> Vec<ChannelResult> {
    load_checkpoint_entries(checkpoint_file)
        .into_iter()
        .map(|entry| entry.result)
        .collect()
}

/// Append a single channel result to a checkpoint file as JSON.
pub fn write_result_entry(checkpoint_file: &str, result: &ChannelResult) -> Result<(), AppError> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(checkpoint_file)
        .map_err(AppError::Io)?;
    let mut writer = BufWriter::new(file);

    let entry = PersistedCheckpointEntry {
        result: sanitize_result_for_persistence(result),
        channel_log: None,
    };
    serde_json::to_writer(&mut writer, &entry).map_err(|error| {
        AppError::Parse(format!("Failed to serialize checkpoint result: {}", error))
    })?;
    writer.write_all(b"\n").map_err(AppError::Io)?;
    writer.flush().map_err(AppError::Io)?;
    Ok(())
}

/// Append a batch of log+result entries, opening each file only once.
pub fn write_entries(
    log_file: &str,
    checkpoint_file: &str,
    entries: &[CheckpointWriteEntry],
) -> Result<(), AppError> {
    if entries.is_empty() {
        return Ok(());
    }

    let mut log_raw = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_file)
        .map_err(AppError::Io)?;
    let mut checkpoint_raw = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(checkpoint_file)
        .map_err(AppError::Io)?;
    let mut log_buf = Vec::<u8>::with_capacity(entries.len().saturating_mul(128).min(64 * 1024));
    let mut ckpt_buf = Vec::<u8>::with_capacity(entries.len().saturating_mul(1024).min(256 * 1024));

    for entry in entries {
        let mut sanitized_result = entry.result.clone();
        let (primary_raw, primary_sanitized) = sanitize_result_in_place(&mut sanitized_result);
        write_sanitized_log_entry(
            &mut log_buf,
            &entry.log_entry,
            Some((&primary_raw, &primary_sanitized)),
        )
        .map_err(AppError::Io)?;
        let persisted = PersistedCheckpointEntry {
            result: sanitized_result,
            channel_log: None,
        };
        serde_json::to_writer(&mut ckpt_buf, &persisted).map_err(|error| {
            AppError::Parse(format!("Failed to serialize checkpoint result: {}", error))
        })?;
        ckpt_buf.push(b'\n');
        if ckpt_buf.len() >= CHECKPOINT_IO_BUFFER_BYTES {
            checkpoint_raw.write_all(&ckpt_buf).map_err(AppError::Io)?;
            ckpt_buf.clear();
        }
        if log_buf.len() >= CHECKPOINT_IO_BUFFER_BYTES {
            log_raw.write_all(&log_buf).map_err(AppError::Io)?;
            log_buf.clear();
        }
    }

    if !log_buf.is_empty() {
        log_raw.write_all(&log_buf).map_err(AppError::Io)?;
    }
    if !ckpt_buf.is_empty() {
        checkpoint_raw.write_all(&ckpt_buf).map_err(AppError::Io)?;
    }
    Ok(())
}

/// Append an owned batch of log+result+channel-log entries in place, avoiding
/// per-entry deep clones and unbuffered write syscalls.
pub fn write_entries_with_channel_logs_owned(
    log_file: &str,
    checkpoint_file: &str,
    entries: Vec<CheckpointWriteEntryWithLog>,
) -> Result<(), AppError> {
    if entries.is_empty() {
        return Ok(());
    }

    let mut log_raw = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_file)
        .map_err(AppError::Io)?;
    let mut checkpoint_raw = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(checkpoint_file)
        .map_err(AppError::Io)?;
    let mut log_buf = Vec::<u8>::with_capacity(entries.len().saturating_mul(128).min(64 * 1024));
    let mut ckpt_buf = Vec::<u8>::with_capacity(entries.len().saturating_mul(4096).min(512 * 1024));

    for mut entry in entries {
        let (primary_raw, primary_sanitized) = sanitize_result_in_place(&mut entry.result);
        write_sanitized_log_entry(
            &mut log_buf,
            &entry.log_entry,
            Some((&primary_raw, &primary_sanitized)),
        )
        .map_err(AppError::Io)?;
        sanitize_channel_log_in_place(&mut entry.channel_log, &primary_raw, &primary_sanitized);
        let persisted = PersistedCheckpointEntry {
            result: entry.result,
            channel_log: Some(entry.channel_log),
        };
        serde_json::to_writer(&mut ckpt_buf, &persisted).map_err(|error| {
            AppError::Parse(format!("Failed to serialize checkpoint result: {}", error))
        })?;
        ckpt_buf.push(b'\n');
        if ckpt_buf.len() >= CHECKPOINT_IO_BUFFER_BYTES {
            checkpoint_raw.write_all(&ckpt_buf).map_err(AppError::Io)?;
            ckpt_buf.clear();
        }
        if log_buf.len() >= CHECKPOINT_IO_BUFFER_BYTES {
            log_raw.write_all(&log_buf).map_err(AppError::Io)?;
            log_buf.clear();
        }
    }

    if !log_buf.is_empty() {
        log_raw.write_all(&log_buf).map_err(AppError::Io)?;
    }
    if !ckpt_buf.is_empty() {
        checkpoint_raw.write_all(&ckpt_buf).map_err(AppError::Io)?;
    }
    Ok(())
}

/// Append a batch of log+result+channel-log entries, opening each file only once.
pub fn write_entries_with_channel_logs(
    log_file: &str,
    checkpoint_file: &str,
    entries: &[CheckpointWriteEntryWithLog],
) -> Result<(), AppError> {
    if entries.is_empty() {
        return Ok(());
    }

    let mut log_raw = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_file)
        .map_err(AppError::Io)?;
    let mut checkpoint_raw = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(checkpoint_file)
        .map_err(AppError::Io)?;
    let mut log_buf = Vec::<u8>::with_capacity(entries.len().saturating_mul(128).min(64 * 1024));
    let mut ckpt_buf = Vec::<u8>::with_capacity(entries.len().saturating_mul(4096).min(512 * 1024));

    for entry in entries {
        let mut sanitized_result = entry.result.clone();
        let (primary_raw, primary_sanitized) = sanitize_result_in_place(&mut sanitized_result);
        write_sanitized_log_entry(
            &mut log_buf,
            &entry.log_entry,
            Some((&primary_raw, &primary_sanitized)),
        )
        .map_err(AppError::Io)?;
        let mut sanitized_log = entry.channel_log.clone();
        sanitize_channel_log_in_place(&mut sanitized_log, &primary_raw, &primary_sanitized);
        let persisted = PersistedCheckpointEntry {
            result: sanitized_result,
            channel_log: Some(sanitized_log),
        };
        serde_json::to_writer(&mut ckpt_buf, &persisted).map_err(|error| {
            AppError::Parse(format!("Failed to serialize checkpoint result: {}", error))
        })?;
        ckpt_buf.push(b'\n');
        if ckpt_buf.len() >= CHECKPOINT_IO_BUFFER_BYTES {
            checkpoint_raw.write_all(&ckpt_buf).map_err(AppError::Io)?;
            ckpt_buf.clear();
        }
        if log_buf.len() >= CHECKPOINT_IO_BUFFER_BYTES {
            log_raw.write_all(&log_buf).map_err(AppError::Io)?;
            log_buf.clear();
        }
    }

    if !log_buf.is_empty() {
        log_raw.write_all(&log_buf).map_err(AppError::Io)?;
    }
    if !ckpt_buf.is_empty() {
        checkpoint_raw.write_all(&ckpt_buf).map_err(AppError::Io)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::channel::ChannelStatus;

    fn make_result(index: usize, name: &str, status: ChannelStatus) -> ChannelResult {
        ChannelResult {
            index,
            playlist: "fixture.m3u8".to_string(),
            name: name.to_string(),
            group: "Group".to_string(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: format!("https://example.com/stream/{}", index),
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
            label_mismatches: Vec::new(),
            low_framerate: false,
            frozen_video: false,
            low_bitrate: false,
            error_message: None,
            channel_id: format!("id-{}", index),
            extinf_line: format!("#EXTINF:-1,{}", name),
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: None,
            error_reason: None,
            drm_system: None,
        }
    }

    fn make_channel_log(index: usize, url: &str) -> ChannelDebugLog {
        ChannelDebugLog {
            channel_index: index,
            channel_name: format!("Channel {index}"),
            channel_url: url.to_string(),
            redirect_chain: vec![format!("{url}?token=redirect")],
            final_verdict: "Alive".to_string(),
            final_reason: Some(format!("Failure for {url}?token=reason")),
            screenshot_error_reason: Some(format!("Capture failed for {url}?token=screenshot")),
            probe_error_reason: Some(format!("Probe failed for {url}?token=probe")),
            diagnostics_output: Some(format!("ffprobe input {url}?token=diag")),
            attempts: vec![ChannelAttemptDebugLog {
                attempt: 1,
                timeout_secs: 5.0,
                started_at_epoch_ms: 10,
                ended_at_epoch_ms: 20,
                verdict: "Alive".to_string(),
                reason: Some(format!("Attempt via {url}?token=attempt")),
                redirect_chain: vec![format!("{url}?token=attempt-chain")],
                bytes_transferred: 512,
                ttfb_ms: Some(42),
                http_status_codes: vec![200],
            }],
            ..ChannelDebugLog::default()
        }
    }

    fn temp_file(name: &str) -> String {
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        std::env::temp_dir()
            .join(format!("iptv-checker-{}-{}-{}", name, pid, nanos))
            .to_string_lossy()
            .to_string()
    }

    #[test]
    fn checkpoint_load_keeps_latest_result_per_index() {
        let checkpoint_file = temp_file("resume-checkpoint");

        let first = make_result(2, "Old Name", ChannelStatus::Dead);
        let second = make_result(2, "New Name", ChannelStatus::Alive);
        let third = make_result(5, "Another", ChannelStatus::Geoblocked);

        write_result_entry(&checkpoint_file, &first).expect("first result write should succeed");
        write_result_entry(&checkpoint_file, &second).expect("second result write should succeed");
        write_result_entry(&checkpoint_file, &third).expect("third result write should succeed");

        let loaded = load_checkpoint_results(&checkpoint_file);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].index, 2);
        assert_eq!(loaded[0].name, "New Name");
        assert_eq!(loaded[0].status, ChannelStatus::Alive);
        assert_eq!(loaded[1].index, 5);

        let _ = std::fs::remove_file(&checkpoint_file);
    }

    #[test]
    fn checkpoint_entries_round_trip_channel_logs_with_redaction() {
        let log_file = temp_file("resume-checkpoint-log");
        let checkpoint_file = temp_file("resume-checkpoint-entries");
        let mut result = make_result(8, "Secret", ChannelStatus::Alive);
        result.url = "https://demo:secret@example.com/live.m3u8?token=abc123".to_string();
        result.stream_url =
            Some("https://stream.example.com/hls.m3u8?auth=xyz987&session=abcd".to_string());
        let channel_log = make_channel_log(result.index, &result.url);

        write_entries_with_channel_logs(
            &log_file,
            &checkpoint_file,
            &[CheckpointWriteEntryWithLog {
                log_entry: format!("8 - Secret {}", result.url),
                result: result.clone(),
                channel_log: channel_log.clone(),
            }],
        )
        .expect("entry write should succeed");

        let persisted =
            std::fs::read_to_string(&checkpoint_file).expect("checkpoint should be readable");
        assert!(!persisted.contains("abc123"));
        assert!(!persisted.contains("xyz987"));
        assert!(persisted.contains("token=REDACTED"));
        assert!(persisted.contains("auth=REDACTED"));

        let loaded = load_checkpoint_entries(&checkpoint_file);
        assert_eq!(loaded.len(), 1);
        let loaded_log = loaded[0]
            .channel_log
            .as_ref()
            .expect("channel log should persist");
        assert_eq!(loaded_log.channel_index, 8);
        assert!(loaded_log.channel_url.contains("token=REDACTED"));
        assert!(
            loaded_log
                .diagnostics_output
                .as_deref()
                .unwrap_or_default()
                .contains("token=REDACTED")
        );
        assert!(
            loaded_log
                .attempts
                .first()
                .and_then(|attempt| attempt.reason.as_deref())
                .unwrap_or_default()
                .contains("token=REDACTED")
        );

        let _ = std::fs::remove_file(&log_file);
        let _ = std::fs::remove_file(&checkpoint_file);
    }

    #[test]
    fn processed_log_load_extracts_urls_and_last_index() {
        let log_file = temp_file("resume-log");

        write_log_entry(&log_file, "1 - First https://example.com/a")
            .expect("first log write should succeed");
        write_log_entry(&log_file, "4 - Fourth https://example.com/b")
            .expect("second log write should succeed");
        write_log_entry(&log_file, "not parseable")
            .expect("non-parseable log write should succeed");

        let (processed, last_index) = load_processed_channels(&log_file);
        assert_eq!(processed.len(), 2);
        assert!(processed.contains("https://example.com/a"));
        assert!(processed.contains("https://example.com/b"));
        assert_eq!(last_index, 4);

        let _ = std::fs::remove_file(&log_file);
    }

    #[test]
    fn sanitize_url_for_persistence_redacts_credentials_and_query_values() {
        let sanitized = sanitize_url_for_persistence(
            "https://demo:secret@example.com/live.m3u8?token=abc123&password=hunter2#frag",
        );
        assert_eq!(
            sanitized,
            "https://example.com/live.m3u8?token=REDACTED&password=REDACTED"
        );
        assert!(!sanitized.contains("demo"));
        assert!(!sanitized.contains("secret"));
        assert!(!sanitized.contains("abc123"));
        assert!(!sanitized.contains("hunter2"));
    }

    #[test]
    fn sanitize_url_for_persistence_redacts_relative_query_values() {
        assert_eq!(
            sanitize_url_for_persistence("?token=abc123&start=${start}#fragment"),
            "?token=REDACTED&start=REDACTED"
        );
        assert_eq!(
            sanitize_url_for_persistence("archive/path?username=demo&password=hunter2"),
            "archive/path?username=REDACTED&password=REDACTED"
        );
    }

    #[test]
    fn sanitize_url_for_persistence_redacts_credentials_when_url_parsing_fails() {
        let sanitized = sanitize_url_for_persistence(
            "https://alice:secret@example.com:invalid-port/live?token=private",
        );

        assert_eq!(
            sanitized,
            "https://example.com:invalid-port/live?token=REDACTED"
        );
        assert!(!sanitized.contains("alice"));
        assert!(!sanitized.contains("secret"));
        assert!(!sanitized.contains("private"));
    }

    #[test]
    fn sanitize_url_for_persistence_redacts_provider_path_credentials() {
        let sanitized = sanitize_url_for_persistence(
            "https://provider.example/timeshift/path-user/path-pass/${duration}/${start}/42.ts",
        );
        assert!(
            sanitized.contains("/timeshift/REDACTED/REDACTED/"),
            "{sanitized}"
        );
        assert!(!sanitized.contains("path-user"));
        assert!(!sanitized.contains("path-pass"));
        assert_eq!(
            sanitize_url_for_persistence(
                "/timeshift/relative-user/relative-pass/${duration}/${start}/42.ts"
            ),
            "/timeshift/REDACTED/REDACTED/${duration}/${start}/42.ts"
        );
        for offset in ["${offset}", "$%7Boffset%7D", "%24%7Boffset%7D"] {
            let url = format!(
                "https://provider.example/timeshift/offset-user/offset-pass/${{duration}}/{offset}/42.ts"
            );
            let sanitized = sanitize_url_for_persistence(&url);
            assert!(!sanitized.contains("offset-user"), "{sanitized}");
            assert!(!sanitized.contains("offset-pass"), "{sanitized}");
        }

        let extinf = sanitize_extinf_for_persistence(
            "#EXTINF:-1 catchup-source=\"https://provider.example/timeshift/extinf-user/extinf-pass/${duration}/${start}/42.ts\",Channel",
        );
        assert!(extinf.contains("/timeshift/REDACTED/REDACTED/"));
        assert!(!extinf.contains("extinf-user"));
        assert!(!extinf.contains("extinf-pass"));
    }

    #[test]
    fn sanitize_url_for_persistence_preserves_ordinary_stream_paths() {
        assert_eq!(
            sanitize_url_for_persistence("https://cdn.example/live/sports/channel/42.ts"),
            "https://cdn.example/live/sports/channel/42.ts"
        );
    }

    #[test]
    fn write_log_entry_redacts_raw_secrets_in_urls() {
        let log_file = temp_file("resume-log-redaction");

        write_log_entry(
            &log_file,
            "7 - Secret Channel https://demo:secret@example.com/live.m3u8?token=abc123",
        )
        .expect("log write should succeed");

        let persisted = std::fs::read_to_string(&log_file).expect("log should be readable");
        assert!(persisted.contains("token=REDACTED"));
        assert!(!persisted.contains("abc123"));
        assert!(!persisted.contains("secret@example.com"));

        let _ = std::fs::remove_file(&log_file);
    }

    #[test]
    fn write_result_entry_redacts_result_urls() {
        let checkpoint_file = temp_file("resume-checkpoint-redaction");

        let mut result = make_result(8, "Secret", ChannelStatus::Alive);
        result.url = "https://demo:secret@example.com/live.m3u8?token=abc123".to_string();
        result.stream_url =
            Some("https://stream.example.com/hls.m3u8?auth=xyz987&session=abcd".to_string());
        result.catchup_source = Some(
            "https://archive:secret@example.com/timeshift?username=demo&password=hunter2"
                .to_string(),
        );
        result.extinf_line =
            "#EXTINF:-1 catchup-source=\"?token=checkpoint-secret&start=${start}\",Secret"
                .to_string();

        write_result_entry(&checkpoint_file, &result).expect("result write should succeed");

        let persisted =
            std::fs::read_to_string(&checkpoint_file).expect("checkpoint should be readable");
        assert!(!persisted.contains("abc123"));
        assert!(!persisted.contains("xyz987"));
        assert!(!persisted.contains("hunter2"));
        assert!(!persisted.contains("checkpoint-secret"));
        assert!(persisted.contains("token=REDACTED"));
        assert!(persisted.contains("auth=REDACTED"));
        assert!(persisted.contains("session=REDACTED"));
        assert!(persisted.contains("username=REDACTED"));
        assert!(persisted.contains("password=REDACTED"));

        let loaded = load_checkpoint_results(&checkpoint_file);
        assert_eq!(loaded.len(), 1);
        assert_eq!(
            loaded[0].url,
            "https://example.com/live.m3u8?token=REDACTED"
        );
        assert_eq!(
            loaded[0].stream_url.as_deref(),
            Some("https://stream.example.com/hls.m3u8?auth=REDACTED&session=REDACTED")
        );
        assert_eq!(
            loaded[0].catchup_source.as_deref(),
            Some("https://example.com/timeshift?username=REDACTED&password=REDACTED")
        );
        assert_eq!(
            loaded[0].extinf_line,
            "#EXTINF:-1 catchup-source=\"?token=REDACTED&start=REDACTED\",Secret"
        );

        let _ = std::fs::remove_file(&checkpoint_file);
    }

    #[test]
    fn owned_write_and_streaming_load_handle_legacy_duplicates_and_parallel_path() {
        let log_file = temp_file("resume-owned-log");
        let checkpoint_file = temp_file("resume-owned-ckpt");

        let mut secret_res = make_result(2, "Two", ChannelStatus::Dead);
        secret_res.url = "https://user:pass@example.invalid/live/2.ts?token=secret2".to_string();
        let secret_log = ChannelDebugLog {
            channel_index: 2,
            channel_name: "Two".to_string(),
            channel_url: secret_res.url.clone(),
            redirect_chain: vec![secret_res.url.clone()],
            final_verdict: "Dead".to_string(),
            ..ChannelDebugLog::default()
        };

        let updated_res = make_result(2, "Two", ChannelStatus::Alive);
        let updated_log = ChannelDebugLog {
            channel_index: 2,
            channel_name: "Two".to_string(),
            channel_url: updated_res.url.clone(),
            final_verdict: "Alive".to_string(),
            ..ChannelDebugLog::default()
        };

        write_entries_with_channel_logs_owned(
            &log_file,
            &checkpoint_file,
            vec![
                CheckpointWriteEntryWithLog {
                    log_entry: format!("3 - Two {}", secret_res.url),
                    result: secret_res,
                    channel_log: secret_log,
                },
                CheckpointWriteEntryWithLog {
                    log_entry: format!("3 - Two {}", updated_res.url),
                    result: updated_res,
                    channel_log: updated_log,
                },
            ],
        )
        .expect("owned batch write should succeed");

        // Append a legacy raw ChannelResult JSON line (index 0) and a malformed line.
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&checkpoint_file)
                .expect("open checkpoint for append");
            let legacy = make_result(0, "Legacy Zero", ChannelStatus::Alive);
            writeln!(f, "{}", serde_json::to_string(&legacy).unwrap()).unwrap();
            writeln!(f, "{{malformed json line").unwrap();
        }

        let persisted = std::fs::read_to_string(&checkpoint_file).unwrap();
        assert!(!persisted.contains("secret2"));
        assert!(!persisted.contains("user:pass@"));

        let seq_loaded = load_checkpoint_entries(&checkpoint_file);
        assert_eq!(seq_loaded.len(), 2);
        assert_eq!(seq_loaded[0].result.index, 0);
        assert_eq!(seq_loaded[0].result.name, "Legacy Zero");
        assert!(seq_loaded[0].channel_log.is_some());
        assert_eq!(seq_loaded[1].result.index, 2);
        assert_eq!(seq_loaded[1].result.status, ChannelStatus::Alive);

        // Verify the parallel reader produces identical ordered results.
        let file = std::fs::File::open(&checkpoint_file).unwrap();
        let par_loaded = load_checkpoint_entries_parallel(file, &checkpoint_file, 2);
        assert_eq!(par_loaded.len(), seq_loaded.len());
        for (a, b) in par_loaded.iter().zip(seq_loaded.iter()) {
            assert_eq!(a.result.index, b.result.index);
            assert_eq!(a.result.status, b.result.status);
            assert_eq!(a.result.name, b.result.name);
        }

        let _ = std::fs::remove_file(&log_file);
        let _ = std::fs::remove_file(&checkpoint_file);
    }
}
