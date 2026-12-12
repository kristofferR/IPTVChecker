use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use flate2::Compression;
use flate2::write::GzEncoder;
use iptv_checker_lib::engine::epg::{EpgIndex, open_guide_file, parse_xmltv_into_with_source};
use serde::Serialize;

const DEFAULT_CHANNELS: usize = 2_500;
const DEFAULT_PROGRAMMES_PER_CHANNEL: usize = 100;
const DEFAULT_RUNS: usize = 5;
const DEFAULT_QUERIES: usize = 1_000;
const SOURCE_ID: &str = "https://epg.example.invalid/guide.xml.gz";
const BASE_EPOCH: i64 = 1_787_875_200; // 2026-08-28 00:00:00 UTC

struct TempBenchDir {
    path: PathBuf,
}

impl TempBenchDir {
    fn new_in(parent: &Path) -> Result<Self, String> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| format!("clock error: {e}"))?
            .as_nanos();
        let path = parent.join(format!("iptv-epg-bench-{}-{nanos}", std::process::id()));
        fs::create_dir(&path).map_err(|e| format!("failed to create temp dir: {e}"))?;
        Ok(Self { path })
    }
}

impl Drop for TempBenchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[derive(Debug, Serialize)]
struct BenchOutput {
    channels: usize,
    programmes_per_channel: usize,
    total_programmes: usize,
    runs: usize,
    xml_bytes: u64,
    gz_bytes: u64,
    matched_channels_10pct: usize,
    matched_programmes_10pct: usize,
    matched_channels_100pct: usize,
    matched_programmes_100pct: usize,
    query_count: usize,
    query_hits: usize,
    xml_parse_10pct_median_ms: f64,
    xml_parse_100pct_median_ms: f64,
    gz_parse_10pct_median_ms: f64,
    gz_parse_100pct_median_ms: f64,
    queries_1000_median_ms: f64,
}

fn parse_arg_usize(args: &[String], key: &str, default: usize) -> usize {
    args.iter()
        .position(|arg| arg == key)
        .and_then(|idx| args.get(idx + 1))
        .and_then(|val| val.parse::<usize>().ok())
        .unwrap_or(default)
}

/// Howard Hinnant's civil-from-days: converts days since 1970-01-01 to `(year, month, day)`.
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

fn format_xmltv_timestamp(epoch_secs: i64) -> String {
    let days = epoch_secs.div_euclid(86_400);
    let secs_of_day = epoch_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}{month:02}{day:02}{hour:02}{minute:02}{second:02} +0000")
}

fn generate_synthetic_xmltv(
    xml_path: &Path,
    gz_path: &Path,
    channels: usize,
    programmes_per_channel: usize,
) -> Result<(), String> {
    let xml_file = File::create_new(xml_path).map_err(|e| format!("create xml: {e}"))?;
    let mut xml_writer = BufWriter::with_capacity(256 * 1024, xml_file);

    let gz_file = File::create_new(gz_path).map_err(|e| format!("create gz: {e}"))?;
    let mut gz_writer = GzEncoder::new(
        BufWriter::with_capacity(256 * 1024, gz_file),
        Compression::default(),
    );

    let write_both = |xml_w: &mut BufWriter<File>,
                      gz_w: &mut GzEncoder<BufWriter<File>>,
                      chunk: &[u8]|
     -> Result<(), String> {
        xml_w
            .write_all(chunk)
            .map_err(|e| format!("write xml: {e}"))?;
        gz_w.write_all(chunk)
            .map_err(|e| format!("write gz: {e}"))?;
        Ok(())
    };

    let header = b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<tv generator-info-name=\"synthetic-bench\">\n";
    write_both(&mut xml_writer, &mut gz_writer, header)?;

    let mut scratch = String::with_capacity(512);
    for ch in 0..channels {
        scratch.clear();
        use std::fmt::Write as _;
        let _ = writeln!(
            scratch,
            "  <channel id=\"ch-{ch:04}.example\"><display-name lang=\"en\">Synthetic Channel {ch:04}</display-name><icon src=\"https://img.example.invalid/logo/{ch:04}.png\"/></channel>"
        );
        write_both(&mut xml_writer, &mut gz_writer, scratch.as_bytes())?;
    }

    let categories = ["News", "Drama", "Sports", "Documentary", "Comedy"];

    for ch in 0..channels {
        for p in 0..programmes_per_channel {
            let start_ts = format_xmltv_timestamp(BASE_EPOCH + (p as i64) * 3600);
            let stop_ts = format_xmltv_timestamp(BASE_EPOCH + ((p + 1) as i64) * 3600);
            let category = categories[(ch + p) % categories.len()];
            scratch.clear();
            use std::fmt::Write as _;
            let _ = write!(
                scratch,
                "  <programme start=\"{start_ts}\" stop=\"{stop_ts}\" channel=\"ch-{ch:04}.example\">"
            );
            match p % 5 {
                0 => {
                    let _ = write!(
                        scratch,
                        "<title lang=\"en\"><![CDATA[News & Weather {ch:04}-{p:03}]]></title>"
                    );
                }
                1 => {
                    let _ = write!(
                        scratch,
                        "<title lang=\"en\">Show {ch:04} &amp; Ep &#8211; {p:03}</title>"
                    );
                }
                _ => {
                    let _ = write!(
                        scratch,
                        "<title lang=\"en\">Synthetic Programme {ch:04}-{p:03}</title>"
                    );
                }
            }
            let _ = writeln!(
                scratch,
                "<desc lang=\"en\">Synthetic broadcast summary for channel {ch:04} slot {p:03}.</desc><category>{category}</category><icon src=\"https://img.example.invalid/p/{p:03}.jpg\"/></programme>"
            );
            write_both(&mut xml_writer, &mut gz_writer, scratch.as_bytes())?;
        }
    }

    write_both(&mut xml_writer, &mut gz_writer, b"</tv>\n")?;
    xml_writer.flush().map_err(|e| format!("flush xml: {e}"))?;
    let mut gz_inner = gz_writer.finish().map_err(|e| format!("finish gz: {e}"))?;
    gz_inner.flush().map_err(|e| format!("flush gz: {e}"))?;

    Ok(())
}

fn median_ms(samples: &mut [f64]) -> f64 {
    samples.sort_by(|a, b| a.total_cmp(b));
    let mid = samples.len() / 2;
    if samples.len().is_multiple_of(2) {
        (samples[mid - 1] + samples[mid]) / 2.0
    } else {
        samples[mid]
    }
}

fn bench_parse(
    path: &Path,
    wanted: &HashSet<String>,
    runs: usize,
) -> Result<(f64, EpgIndex), String> {
    // 1 warmup run
    let mut warmup_index = EpgIndex::default();
    let reader = open_guide_file(path).map_err(|e| format!("open warmup: {e}"))?;
    parse_xmltv_into_with_source(reader, wanted, SOURCE_ID, &mut warmup_index)
        .map_err(|e| format!("parse warmup: {e}"))?;

    let mut samples = Vec::with_capacity(runs);
    let mut last_index = warmup_index;
    for _ in 0..runs {
        let mut index = EpgIndex::default();
        let started = Instant::now();
        let reader = open_guide_file(path).map_err(|e| format!("open: {e}"))?;
        parse_xmltv_into_with_source(reader, wanted, SOURCE_ID, &mut index)
            .map_err(|e| format!("parse: {e}"))?;
        samples.push(started.elapsed().as_secs_f64() * 1000.0);
        last_index = index;
    }

    Ok((median_ms(&mut samples), last_index))
}

fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!(
            "Usage: cargo run --release --example epg_bench -- [--channels N] [--programmes-per-channel N] [--runs N] [--queries N] [--fixture-dir DIR]\n\
             Use the same --fixture-dir across revisions to generate once and reuse identical XML and gzip bytes."
        );
        return Ok(());
    }

    let channels = parse_arg_usize(&args, "--channels", DEFAULT_CHANNELS).max(10);
    let programmes_per_channel = parse_arg_usize(
        &args,
        "--programmes-per-channel",
        DEFAULT_PROGRAMMES_PER_CHANNEL,
    )
    .max(1);
    let runs = parse_arg_usize(&args, "--runs", DEFAULT_RUNS).max(1);
    let queries = parse_arg_usize(&args, "--queries", DEFAULT_QUERIES).max(1);

    let temp_dir;
    let dir = if let Some(i) = args.iter().position(|arg| arg == "--fixture-dir") {
        let dir = Path::new(args.get(i + 1).ok_or("missing --fixture-dir path")?);
        fs::create_dir_all(dir).map_err(|e| format!("create fixture directory: {e}"))?;
        dir
    } else {
        temp_dir = TempBenchDir::new_in(&std::env::temp_dir())?;
        &temp_dir.path
    };
    let name = format!("synthetic-{channels}x{programmes_per_channel}.xml");
    let xml_path = dir.join(&name);
    let gz_path = dir.join(format!("{name}.gz"));
    if !xml_path.is_file() || !gz_path.is_file() {
        let staging = TempBenchDir::new_in(dir)?;
        let xml = staging.path.join("guide.xml");
        let gz = staging.path.join("guide.xml.gz");
        generate_synthetic_xmltv(&xml, &gz, channels, programmes_per_channel)?;

        // Replace a leftover file first so an interruption still leaves a missing file.
        let mut files = [(xml, &xml_path), (gz, &gz_path)];
        if gz_path.is_file() {
            files.reverse();
        }
        for (from, to) in files {
            fs::rename(from, to).map_err(|e| format!("publish {}: {e}", to.display()))?;
        }
    }
    let xml_bytes = fs::metadata(&xml_path)
        .map_err(|e| format!("stat xml: {e}"))?
        .len();
    let gz_bytes = fs::metadata(&gz_path)
        .map_err(|e| format!("stat gz: {e}"))?
        .len();

    let wanted_10pct: HashSet<String> = (0..channels)
        .step_by(10)
        .map(|ch| format!("ch-{ch:04}.example"))
        .collect();
    let wanted_100pct: HashSet<String> = (0..channels)
        .map(|ch| format!("ch-{ch:04}.example"))
        .collect();

    let (xml_parse_10pct_median_ms, xml_idx_10) = bench_parse(&xml_path, &wanted_10pct, runs)?;
    let (xml_parse_100pct_median_ms, xml_idx_100) = bench_parse(&xml_path, &wanted_100pct, runs)?;
    let (gz_parse_10pct_median_ms, gz_idx_10) = bench_parse(&gz_path, &wanted_10pct, runs)?;
    let (gz_parse_100pct_median_ms, gz_idx_100) = bench_parse(&gz_path, &wanted_100pct, runs)?;

    let expected_10pct_channels = wanted_10pct.len();
    let expected_10pct_programmes = expected_10pct_channels * programmes_per_channel;
    let expected_100pct_programmes = channels * programmes_per_channel;

    assert_eq!(xml_idx_10.channel_count(), expected_10pct_channels);
    assert_eq!(xml_idx_10.programme_count(), expected_10pct_programmes);
    assert_eq!(xml_idx_100.channel_count(), channels);
    assert_eq!(xml_idx_100.programme_count(), expected_100pct_programmes);
    assert_eq!(gz_idx_10.channel_count(), expected_10pct_channels);
    assert_eq!(gz_idx_10.programme_count(), expected_10pct_programmes);
    assert_eq!(gz_idx_100.channel_count(), channels);
    assert_eq!(gz_idx_100.programme_count(), expected_100pct_programmes);

    let query_sources = vec![SOURCE_ID.to_string()];
    let query_channels: Vec<String> = (0..queries)
        .map(|i| format!("ch-{:04}.example", i % channels))
        .collect();
    let window_hours = 6usize.min(programmes_per_channel);
    let window_start_hour =
        ((programmes_per_channel / 5) * 2).min(programmes_per_channel - window_hours);
    let window_from: i64 = BASE_EPOCH + (window_start_hour as i64) * 3600;
    let window_to: i64 = window_from + (window_hours as i64) * 3600;

    // Warmup queries
    let mut query_hits = 0usize;
    for ch in &query_channels {
        query_hits += xml_idx_100
            .programmes_for_sources(&query_sources, ch, window_from, window_to)
            .len();
    }
    assert_eq!(query_hits, queries * window_hours);

    let mut query_samples = Vec::with_capacity(runs);
    for _ in 0..runs {
        let started = Instant::now();
        let mut hits = 0usize;
        for ch in &query_channels {
            hits += xml_idx_100
                .programmes_for_sources(&query_sources, ch, window_from, window_to)
                .len();
        }
        query_samples.push(started.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(hits, query_hits);
    }

    let output = BenchOutput {
        channels,
        programmes_per_channel,
        total_programmes: channels * programmes_per_channel,
        runs,
        xml_bytes,
        gz_bytes,
        matched_channels_10pct: xml_idx_10.channel_count(),
        matched_programmes_10pct: xml_idx_10.programme_count(),
        matched_channels_100pct: xml_idx_100.channel_count(),
        matched_programmes_100pct: xml_idx_100.programme_count(),
        query_count: queries,
        query_hits,
        xml_parse_10pct_median_ms,
        xml_parse_100pct_median_ms,
        gz_parse_10pct_median_ms,
        gz_parse_100pct_median_ms,
        queries_1000_median_ms: median_ms(&mut query_samples),
    };

    let json = serde_json::to_string_pretty(&output).map_err(|e| format!("json error: {e}"))?;
    println!("{json}");
    Ok(())
}
