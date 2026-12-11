use std::collections::HashMap;
use std::fmt::Write as _;
use std::hint::black_box;
use std::path::Path;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use iptv_checker_lib::commands::export::{export_csv, export_m3u, export_renamed, export_split};
use iptv_checker_lib::commands::history::append_scan_history;
use iptv_checker_lib::commands::playlist::is_single_provider_check;
use iptv_checker_lib::engine::dispatcharr::{
    DispatcharrChannel, DispatcharrM3uAccount, DispatcharrM3uProfile, DispatcharrStream,
    account_label, build_m3u,
};
use iptv_checker_lib::engine::host::HeadlessHost;
use iptv_checker_lib::engine::parser::{filter_playlist_preview, parse_playlist};
use iptv_checker_lib::engine::xtream::{
    apply_xtream_archive_flags, parse_xtream_archive_flags_json,
};
use iptv_checker_lib::models::channel::{Channel, ChannelResult, ChannelStatus, ContentType};
use iptv_checker_lib::models::scan::{RetryBackoff, ScanConfig, ScanSummary};
use iptv_checker_lib::urlnorm::canonicalize_stream_url;
use serde::Serialize;
use url::Url;

const M3U_CHANNELS: usize = 100_000;
const EXPORT_RESULTS: usize = 50_000;
const HISTORY_RESULTS: usize = 50_000;
const URLNORM_URLS: usize = 100_000;
const XTREAM_STREAMS: usize = 50_000;
const DISPATCHARR_CHANNELS: usize = 10_000;
const DISPATCHARR_STREAMS_PER_CHANNEL: usize = 2;

#[derive(Debug, Serialize)]
struct IngestBenchReport {
    iterations: usize,
    history_iterations: usize,
    m3u_parse_100k_unfiltered_ms: f64,
    m3u_parse_100k_group_filtered_ms: f64,
    m3u_parse_100k_regex_filtered_ms: f64,
    filter_preview_100k_ms: f64,
    host_counts_100k_ms: f64,
    content_type_detect_100k_ms: f64,
    urlnorm_100k_ms: f64,
    export_m3u_50k_ms: f64,
    export_split_50k_ms: f64,
    export_renamed_50k_ms: f64,
    export_csv_50k_ms: f64,
    history_write_first_50k_ms: f64,
    history_write_and_diff_50k_ms: f64,
    xtream_json_parse_flags_50k_ms: f64,
    xtream_apply_archive_50k_ms: f64,
    dispatcharr_build_m3u_20k_ms: f64,
    dispatcharr_account_label_100k_ms: f64,
}

fn bench_median_ms(iters: usize, mut f: impl FnMut()) -> f64 {
    // Warmup
    f();
    let mut samples = Vec::with_capacity(iters);
    for _ in 0..iters {
        let start = Instant::now();
        f();
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn bench_median_with_setup_ms<S>(
    iters: usize,
    mut setup: impl FnMut(usize) -> S,
    mut run: impl FnMut(S),
) -> f64 {
    let warmup = setup(0);
    run(warmup);
    let mut samples = Vec::with_capacity(iters);
    for idx in 1..=iters {
        let state = setup(idx);
        let start = Instant::now();
        run(state);
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

async fn bench_median_async_with_setup_ms<S, F, Fut>(
    iters: usize,
    mut setup: impl FnMut(usize) -> S,
    mut run: F,
) -> f64
where
    F: FnMut(S) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let warmup = setup(0);
    run(warmup).await;
    let mut samples = Vec::with_capacity(iters);
    for idx in 1..=iters {
        let state = setup(idx);
        let start = Instant::now();
        run(state).await;
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn generate_synthetic_m3u(count: usize) -> String {
    let mut out = String::with_capacity(count * 260);
    out.push('\u{feff}');
    out.push_str("#EXTM3U x-tvg-url=\"https://epg.example.invalid/guide.xml.gz\"\n");

    let langs = ["EN", "DE", "FR", "ES", "IT", "NL", "NO", "SE", "PL", "PT"];
    for i in 0..count {
        let group_idx = i % 250;
        let lang = langs[group_idx % langs.len()];
        let escaped_title = if i % 100 == 0 {
            format!("Synthetic \\\"Quote\\\" Channel {i}")
        } else {
            format!("Synthetic Channel {i}")
        };
        let catchup = if i % 100 < 15 {
            " catchup=\"xc\" catchup-days=\"7\""
        } else {
            ""
        };
        let _ = writeln!(
            out,
            "#EXTINF:-1 tvg-id=\"syn-{i}.tv\" tvg-name=\"{escaped_title}\" tvg-logo=\"https://img.example.invalid/logo/{i}.png\" tvg-chno=\"{chno}\" group-title=\"{lang} | Group {group_idx:03}\"{catchup},{lang} | Synthetic Channel {i}",
            chno = (i % 9999) + 1
        );
        let bucket = i % 20;
        if bucket < 12 {
            if bucket % 2 == 0 {
                let _ = writeln!(
                    out,
                    "http://stream.example.invalid:8080/live/demo_user/demo_pass/{i}.ts"
                );
            } else {
                let _ = writeln!(
                    out,
                    "https://cdn.example.invalid/live/demo_user/demo_pass/{i}"
                );
            }
        } else if bucket < 17 {
            let _ = writeln!(
                out,
                "http://stream.example.invalid:8080/movie/demo_user/demo_pass/{i}.mp4"
            );
        } else {
            let _ = writeln!(
                out,
                "http://stream.example.invalid:8080/series/demo_user/demo_pass/{i}.mkv"
            );
        }
    }
    out
}

fn generate_synthetic_urls(count: usize) -> Vec<String> {
    let mut urls = Vec::with_capacity(count);
    for i in 0..count {
        let r = i % 20;
        let url = if r < 17 {
            // 85% already-canonical ASCII HTTP/HTTPS URLs
            if i % 2 == 0 {
                format!("http://stream.example.invalid:8080/live/user/pass/{i}.ts")
            } else {
                format!("https://cdn.example.invalid/hls/ch{i}/index.m3u8?token=abc{i}")
            }
        } else if r < 19 {
            // 10% require normalization (uppercase host, default port, fragment)
            if i % 2 == 0 {
                format!("http://STREAM.Example.Invalid:80/live/user/pass/{i}.ts#frag")
            } else {
                format!("https://CDN.Example.Invalid:443/movie/user/pass/{i}.mp4?a=1#top")
            }
        } else {
            // 5% tricky or non-URL
            if i % 2 == 0 {
                format!("http://stream.example.invalid/series/../live/{i}.ts")
            } else {
                format!("not-a-valid-url-{i}")
            }
        };
        urls.push(url);
    }
    urls
}

fn generate_synthetic_results(count: usize, seed_offset: usize) -> Vec<ChannelResult> {
    let mut results = Vec::with_capacity(count);
    for i in 0..count {
        let bucket = (i + seed_offset) % 20;
        let status = if bucket < 14 {
            ChannelStatus::Alive
        } else if bucket < 18 {
            ChannelStatus::Dead
        } else if bucket == 18 {
            ChannelStatus::Geoblocked
        } else {
            ChannelStatus::Drm
        };
        let is_alive = status == ChannelStatus::Alive;
        let low_bitrate = is_alive && i % 25 == 0;
        let name = if i % 10 == 0 {
            format!("=SUM(1,2) Synthetic Channel {i}")
        } else {
            format!("Synthetic Channel {i}")
        };
        let has_catchup_source = i % 10 == 0;
        let catchup_source = has_catchup_source.then(|| {
            format!(
                "http://archive.example.invalid/timeshift/user/pass/60/2026-01-01:00-00/{i}.ts?token=secret{i}"
            )
        });
        let extinf_line = if let Some(ref src) = catchup_source {
            format!(
                "#EXTINF:-1 tvg-id=\"syn-{i}.tv\" group-title=\"Group {:03}\" catchup=\"default\" catchup-source=\"{src}\",{name}",
                i % 200
            )
        } else {
            format!(
                "#EXTINF:-1 tvg-id=\"syn-{i}.tv\" group-title=\"Group {:03}\",{name}",
                i % 200
            )
        };
        results.push(ChannelResult {
            index: i,
            playlist: "synthetic.m3u8".to_string(),
            name,
            group: format!("Group {:03}", i % 200),
            language: Some("EN".to_string()),
            tvg_id: Some(format!("syn-{i}.tv")),
            tvg_name: Some(format!("Synthetic Channel {i}")),
            tvg_logo: Some(format!("https://img.example.invalid/logo/{i}.png")),
            tvg_chno: Some(((i % 9999) + 1).to_string()),
            catchup: has_catchup_source.then(|| "default".to_string()),
            catchup_days: has_catchup_source.then_some(7),
            catchup_source,
            url: format!("http://stream.example.invalid:8080/live/demo_user/demo_pass/{i}.ts"),
            content_type: ContentType::Live,
            status,
            codec: is_alive.then(|| "H264".to_string()),
            resolution: is_alive.then(|| "1080p".to_string()),
            width: is_alive.then_some(1920),
            height: is_alive.then_some(1080),
            fps: is_alive.then_some(50),
            latency_ms: is_alive.then_some(180 + (i % 1500) as u64),
            hdr_format: (is_alive && i % 5 == 0).then(|| "HDR10".to_string()),
            video_bitrate: is_alive.then(|| "5200 kbps".to_string()),
            audio_bitrate: is_alive.then(|| "192".to_string()),
            audio_codec: is_alive.then(|| "AAC".to_string()),
            audio_channel_layout: is_alive.then(|| "stereo".to_string()),
            audio_only: false,
            screenshot_path: None,
            screenshot_error_reason: None,
            probe_error_reason: None,
            sample_clip_path: None,
            sample_clip_format: None,
            label_mismatches: Vec::new(),
            low_framerate: false,
            frozen_video: false,
            low_bitrate,
            error_message: (!is_alive).then(|| "HTTP 404".to_string()),
            channel_id: format!("{i}"),
            extinf_line,
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: Some(0),
            error_reason: (!is_alive).then(|| "Timeout".to_string()),
            drm_system: (status == ChannelStatus::Drm).then(|| "Widevine".to_string()),
        });
    }
    results
}

fn generate_synthetic_xtream_json(count: usize) -> Vec<u8> {
    let mut json = String::with_capacity(count * 380);
    json.push('[');
    for i in 0..count {
        if i > 0 {
            json.push(',');
        }
        let tv_archive = if i % 4 == 0 { 1 } else { 0 };
        let tv_archive_duration = if tv_archive == 1 { 7 } else { 0 };
        let _ = write!(
            json,
            r#"{{"num":{num},"name":"Synthetic Live {i}","stream_type":"live","stream_id":{i},"stream_icon":"https://img.example.invalid/{i}.png","epg_channel_id":"syn-{i}.tv","added":"1700000000","is_adult":"0","category_id":"{cat}","category_ids":[{cat}],"custom_sid":"","tv_archive":{tv_archive},"direct_source":"","tv_archive_duration":{tv_archive_duration}}}"#,
            num = i + 1,
            cat = (i % 120) + 1
        );
    }
    json.push(']');
    json.into_bytes()
}

fn generate_synthetic_xtream_channels(count: usize) -> Vec<Channel> {
    let mut channels = Vec::with_capacity(count);
    for i in 0..count {
        channels.push(Channel {
            index: i,
            playlist: "xtream.m3u8".to_string(),
            name: format!("Synthetic Live {i}"),
            group: format!("Group {:03}", i % 120),
            language: None,
            tvg_id: Some(format!("syn-{i}.tv")),
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: format!("http://stream.example.invalid:8080/live/user/pass/{i}.ts"),
            content_type: ContentType::Live,
            extinf_line: format!(
                "#EXTINF:-1 tvg-id=\"syn-{i}.tv\" group-title=\"Group {:03}\",Synthetic Live {i}",
                i % 120
            ),
            metadata_lines: Vec::new(),
        });
    }
    channels
}

struct SyntheticDispatcharrFixture {
    base: Url,
    channels: Vec<DispatcharrChannel>,
    streams: HashMap<i64, DispatcharrStream>,
    groups: HashMap<i64, String>,
    accounts: HashMap<i64, DispatcharrM3uAccount>,
}

fn generate_synthetic_dispatcharr(
    channel_count: usize,
    streams_per_channel: usize,
) -> SyntheticDispatcharrFixture {
    let base = Url::parse("http://dispatcharr.example.invalid:9191/").expect("valid URL");
    let mut groups = HashMap::new();
    for g in 1..=80i64 {
        groups.insert(g, format!("Dispatcharr Group {g:02}"));
    }
    let mut accounts = HashMap::new();
    for a in 1..=6i64 {
        accounts.insert(
            a,
            DispatcharrM3uAccount {
                id: a,
                name: format!("Synthetic Provider {a}"),
                max_streams: 2,
                profiles: vec![
                    DispatcharrM3uProfile {
                        id: a * 10 + 1,
                        max_streams: 2,
                        is_active: true,
                        is_default: true,
                        custom_properties: Some(serde_json::json!({
                            "server_info": { "timezone": "UTC" }
                        })),
                    },
                    DispatcharrM3uProfile {
                        id: a * 10 + 2,
                        max_streams: 1,
                        is_active: false,
                        is_default: false,
                        custom_properties: None,
                    },
                ],
            },
        );
    }

    let mut channels = Vec::with_capacity(channel_count);
    let mut streams = HashMap::with_capacity(channel_count * streams_per_channel);
    let mut next_stream_id = 1i64;
    for c in 0..channel_count {
        let mut stream_ids = Vec::with_capacity(streams_per_channel);
        for s in 0..streams_per_channel {
            let sid = next_stream_id;
            next_stream_id += 1;
            stream_ids.push(sid);
            streams.insert(
                sid,
                DispatcharrStream {
                    id: sid,
                    name: format!("Provider Stream {sid} HD"),
                    tvg_id: Some(format!("syn-{c}.tv")),
                    url: Some(format!(
                        "http://stream.example.invalid:8080/live/user/pass/{sid}.ts"
                    )),
                    m3u_account: Some((sid % 6) + 1),
                    is_custom: false,
                    is_stale: false,
                    stream_stats: None,
                    is_catchup: s == 0 && c % 4 == 0,
                    catchup_days: if s == 0 && c % 4 == 0 { 7 } else { 0 },
                },
            );
        }
        channels.push(DispatcharrChannel {
            id: (c + 1) as i64,
            uuid: Some(format!("00000000-0000-4000-8000-{c:012}")),
            name: format!("Synthetic Dispatcharr Channel {c}"),
            channel_number: Some((c + 1) as f64),
            channel_group_id: Some(((c % 80) + 1) as i64),
            tvg_id: Some(format!("syn-{c}.tv")),
            logo_id: Some((c + 100) as i64),
            streams: stream_ids,
            ..DispatcharrChannel::default()
        });
    }
    SyntheticDispatcharrFixture {
        base,
        channels,
        streams,
        groups,
        accounts,
    }
}

fn sample_scan_config(file_path: String) -> ScanConfig {
    ScanConfig {
        file_path,
        source_identity: Some("url:http://playlist.example.invalid/list.m3u8".to_string()),
        playlist_display_name: Some("synthetic.m3u8".to_string()),
        group_filter: None,
        channel_search: None,
        selected_indices: None,
        hide_vod_content: false,
        timeout: 5.0,
        extended_timeout: Some(10.0),
        concurrency: 1,
        retries: 0,
        retry_backoff: RetryBackoff::None,
        user_agent: "IPTVCheckerBench/1.0".to_string(),
        skip_screenshots: true,
        profile_bitrate: false,
        ffprobe_timeout_secs: 30.0,
        ffmpeg_bitrate_timeout_secs: 60.0,
        accept_invalid_certs: false,
        proxy_file: None,
        test_geoblock: false,
        screenshots_dir: None,
        auto_capture_sample_clips: false,
        sample_clip_duration_secs: 5,
        client_capabilities: None,
    }
}

fn sample_scan_summary(total: usize) -> ScanSummary {
    ScanSummary {
        total,
        alive: (total * 7) / 10,
        dead: (total * 2) / 10,
        placeholder: 0,
        geoblocked: total / 20,
        drm: total / 20,
        low_framerate: 0,
        mislabeled: 0,
        playlist_score: None,
    }
}

fn parse_iters(args: &[String]) -> usize {
    args.iter()
        .position(|a| a == "--iters")
        .and_then(|i| args.get(i + 1))
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(5)
        .max(1)
}

#[tokio::main]
async fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().collect();
    let iters = parse_iters(&args);

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp_root = std::env::temp_dir().join(format!("iptv-ingest-bench-{unique}"));
    std::fs::create_dir_all(&temp_root).map_err(|e| e.to_string())?;

    let result = run_benchmarks(&temp_root, iters).await;
    let _ = std::fs::remove_dir_all(&temp_root);
    let report = result?;

    let rendered = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    println!("{rendered}");
    Ok(())
}

async fn run_benchmarks(temp_root: &Path, iters: usize) -> Result<IngestBenchReport, String> {
    // 1. M3U Parsing & ContentType & Host Counts
    let m3u_path = temp_root.join("synthetic_100k.m3u8");
    let m3u_content = generate_synthetic_m3u(M3U_CHANNELS);
    std::fs::write(&m3u_path, &m3u_content).map_err(|e| e.to_string())?;
    let m3u_path_str = m3u_path.to_string_lossy().to_string();

    let mut parsed_preview = None;
    let m3u_parse_100k_unfiltered_ms = bench_median_ms(iters, || {
        let preview =
            parse_playlist(&m3u_path_str, &None, &None).expect("unfiltered parse should succeed");
        assert_eq!(preview.total_channels, M3U_CHANNELS);
        parsed_preview = Some(black_box(preview));
    });
    let full_preview = parsed_preview.take().expect("preview populated");

    let group_filter = Some("FR | Group 042".to_string());
    let m3u_parse_100k_group_filtered_ms = bench_median_ms(iters, || {
        let preview = parse_playlist(&m3u_path_str, &group_filter, &None)
            .expect("group filtered parse should succeed");
        black_box(preview.total_channels);
    });

    let regex_filter = Some("Channel 4[0-9]{2}$".to_string());
    let m3u_parse_100k_regex_filtered_ms = bench_median_ms(iters, || {
        let preview = parse_playlist(&m3u_path_str, &None, &regex_filter)
            .expect("regex filtered parse should succeed");
        black_box(preview.total_channels);
    });

    let filter_preview_100k_ms = bench_median_ms(iters, || {
        let filtered = filter_playlist_preview(&full_preview, &group_filter, &None)
            .expect("filter preview should succeed");
        black_box(filtered.total_channels);
    });

    let host_counts_100k_ms = bench_median_ms(iters, || {
        let single = is_single_provider_check(&full_preview.channels);
        black_box(single);
    });

    let urls_100k = generate_synthetic_urls(URLNORM_URLS);
    let content_type_detect_100k_ms = bench_median_ms(iters, || {
        let mut live = 0usize;
        for u in &urls_100k {
            if ContentType::detect_from_url(u) == ContentType::Live {
                live += 1;
            }
        }
        black_box(live);
    });

    // 2. URL Canonicalization
    let urlnorm_100k_ms = bench_median_ms(iters, || {
        let mut total_len = 0usize;
        for u in &urls_100k {
            total_len += canonicalize_stream_url(u).len();
        }
        black_box(total_len);
    });

    // 3. Exports (50k)
    let export_results = generate_synthetic_results(EXPORT_RESULTS, 0);
    let export_dir = temp_root.join("exports");
    std::fs::create_dir_all(&export_dir).map_err(|e| e.to_string())?;

    let m3u_out = export_dir.join("out.m3u8").to_string_lossy().to_string();
    let export_m3u_50k_ms = bench_median_async_with_setup_ms(
        iters,
        |_| (export_results.clone(), m3u_out.clone()),
        |(results, path)| async move {
            export_m3u(results, path).await.expect("export_m3u");
        },
    )
    .await;

    let split_base = export_dir.join("split.m3u8").to_string_lossy().to_string();
    let export_split_50k_ms = bench_median_async_with_setup_ms(
        iters,
        |_| (export_results.clone(), split_base.clone()),
        |(results, base)| async move {
            export_split(results, base).await.expect("export_split");
        },
    )
    .await;

    let renamed_base = export_dir
        .join("renamed.m3u8")
        .to_string_lossy()
        .to_string();
    let export_renamed_50k_ms = bench_median_async_with_setup_ms(
        iters,
        |_| (export_results.clone(), renamed_base.clone()),
        |(results, base)| async move {
            export_renamed(results, base).await.expect("export_renamed");
        },
    )
    .await;

    let csv_out = export_dir.join("out.csv").to_string_lossy().to_string();
    let export_csv_50k_ms = bench_median_async_with_setup_ms(
        iters,
        |_| (export_results.clone(), csv_out.clone()),
        |(results, path)| async move {
            export_csv(results, path, "synthetic.m3u8".to_string(), true)
                .await
                .expect("export_csv");
        },
    )
    .await;

    // 4. Scan History (50k write + diff)
    let run1_results = generate_synthetic_results(HISTORY_RESULTS, 0);
    let run2_results = generate_synthetic_results(HISTORY_RESULTS, 2);
    let config = sample_scan_config(m3u_path_str.clone());
    let summary = sample_scan_summary(HISTORY_RESULTS);

    let hist_iters = iters.min(3);
    let history_write_first_50k_ms = {
        let mut samples = Vec::with_capacity(hist_iters);
        for idx in 0..=hist_iters {
            let dir = temp_root.join(format!("hist-first-{idx}"));
            let host = HeadlessHost::new(dir.clone(), serde_json::Map::new(), |_, _| {});
            let start = Instant::now();
            append_scan_history(&host, "run-1", &config, &summary, &run1_results, 20)
                .expect("first history write");
            let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
            if idx > 0 {
                samples.push(elapsed_ms);
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
        samples.sort_by(f64::total_cmp);
        samples[samples.len() / 2]
    };

    let history_write_and_diff_50k_ms = {
        let mut samples = Vec::with_capacity(hist_iters);
        for idx in 0..=hist_iters {
            let dir = temp_root.join(format!("hist-diff-clean-{idx}"));
            let host = HeadlessHost::new(dir.clone(), serde_json::Map::new(), |_, _| {});
            append_scan_history(&host, "run-1", &config, &summary, &run1_results, 20)
                .expect("seed history write");
            let start = Instant::now();
            append_scan_history(&host, "run-2", &config, &summary, &run2_results, 20)
                .expect("diff history write");
            let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
            if idx > 0 {
                samples.push(elapsed_ms);
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
        samples.sort_by(f64::total_cmp);
        samples[samples.len() / 2]
    };

    // 5. Xtream JSON parse + archive enrichment (50k)
    let xtream_json = generate_synthetic_xtream_json(XTREAM_STREAMS);
    let mut cached_flags = HashMap::new();
    let xtream_json_parse_flags_50k_ms = bench_median_ms(iters, || {
        let flags =
            parse_xtream_archive_flags_json(&xtream_json).expect("xtream json parse should work");
        assert!(!flags.is_empty());
        cached_flags = black_box(flags);
    });

    let template_xtream_channels = generate_synthetic_xtream_channels(XTREAM_STREAMS);
    let xtream_apply_archive_50k_ms = bench_median_with_setup_ms(
        iters,
        |_| template_xtream_channels.clone(),
        |mut channels| {
            apply_xtream_archive_flags(&mut channels, &cached_flags);
            black_box(channels.len());
        },
    );

    // 6. Dispatcharr build_m3u (20k) + account_label (100k non-Dispatcharr)
    let dispatcharr =
        generate_synthetic_dispatcharr(DISPATCHARR_CHANNELS, DISPATCHARR_STREAMS_PER_CHANNEL);
    let dispatcharr_build_m3u_20k_ms = bench_median_ms(iters, || {
        let m3u = build_m3u(
            &dispatcharr.base,
            &dispatcharr.channels,
            &dispatcharr.streams,
            &dispatcharr.groups,
            &dispatcharr.accounts,
        );
        black_box(m3u.len());
    });

    let dispatcharr_account_label_100k_ms = bench_median_ms(iters, || {
        let mut total_len = 0usize;
        for ch in &full_preview.channels {
            total_len += account_label(&ch.extinf_line).len();
        }
        black_box(total_len);
    });

    Ok(IngestBenchReport {
        iterations: iters,
        history_iterations: hist_iters,
        m3u_parse_100k_unfiltered_ms,
        m3u_parse_100k_group_filtered_ms,
        m3u_parse_100k_regex_filtered_ms,
        filter_preview_100k_ms,
        host_counts_100k_ms,
        content_type_detect_100k_ms,
        urlnorm_100k_ms,
        export_m3u_50k_ms,
        export_split_50k_ms,
        export_renamed_50k_ms,
        export_csv_50k_ms,
        history_write_first_50k_ms,
        history_write_and_diff_50k_ms,
        xtream_json_parse_flags_50k_ms,
        xtream_apply_archive_50k_ms,
        dispatcharr_build_m3u_20k_ms,
        dispatcharr_account_label_100k_ms,
    })
}
