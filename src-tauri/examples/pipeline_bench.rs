use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use iptv_checker_lib::commands::media::{ScanClipIndex, remove_other_channel_clips};
use iptv_checker_lib::engine::cast_proxy::{
    bench_check_initial_read_burst, bench_probe_codecs, bench_serve_remux_file,
    bench_wait_for_manifest,
};
use iptv_checker_lib::engine::host::HeadlessHost;
use iptv_checker_lib::engine::playlist_score::compute_playlist_score;
use iptv_checker_lib::engine::resume::{
    CheckpointWriteEntryWithLog, load_checkpoint_entries, write_entries_with_channel_logs_owned,
};
use iptv_checker_lib::engine::stream_proxy::{
    build_streaming_proxy_url, ensure_streaming_proxy_port,
};
use iptv_checker_lib::models::channel::{ChannelResult, ChannelStatus, ContentType};
use iptv_checker_lib::models::scan_log::{ChannelAttemptDebugLog, ChannelDebugLog};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Serialize)]
struct CheckpointBenchResult {
    entries: usize,
    batch_size: usize,
    write_ms: u64,
    load_ms: u64,
    file_bytes: u64,
    loaded_count: usize,
    rss_before_load_kb: Option<u64>,
    rss_after_load_kb: Option<u64>,
}

#[derive(Debug, Serialize)]
struct StreamProxyBenchResult {
    requests: usize,
    payload_bytes: usize,
    ensure_port_500x_ms: f64,
    proxy_total_ms: u64,
    avg_ttfb_ms: f64,
    throughput_mb_per_sec: f64,
    total_bytes: u64,
}

#[derive(Debug, Serialize)]
struct CastStartupBenchResult {
    initial_read_burst_20x_ms: u64,
    initial_read_burst_supported: bool,
    probe_codecs_10x_ms: u64,
    probed_video: Option<String>,
    probed_audio: Option<String>,
    wait_for_manifest_10x_ms: u64,
    serve_remux_range_200x_ms: u64,
}

#[derive(Debug, Serialize)]
struct PlaylistScoreBenchResult {
    channels: usize,
    iterations: usize,
    median_ms: f64,
    total_ms: f64,
    overall: f64,
    ping: f64,
    content: f64,
    quality: f64,
}

#[derive(Debug, Serialize)]
struct ClipPruneBenchResult {
    files_in_dir: usize,
    prune_calls: usize,
    dir_walk_total_ms: f64,
    dir_walk_pruned_files: usize,
    indexed_scan_ms: f64,
    indexed_prune_total_ms: f64,
    indexed_pruned_files: usize,
}

#[derive(Debug, Serialize)]
struct PipelineBenchReport {
    checkpoint: Option<CheckpointBenchResult>,
    stream_proxy: Option<StreamProxyBenchResult>,
    cast_startup: Option<CastStartupBenchResult>,
    playlist_score: Option<PlaylistScoreBenchResult>,
    clip_prune: Option<ClipPruneBenchResult>,
}

fn read_proc_kb(field: &str) -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix(field) {
            return rest.split_whitespace().next()?.parse::<u64>().ok();
        }
    }
    None
}

fn unique_temp_dir(prefix: &str) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("{prefix}-{}-{unique}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn synthetic_channel_result(index: usize) -> ChannelResult {
    let alive = (index % 10) < 7;
    let status = if alive {
        ChannelStatus::Alive
    } else {
        ChannelStatus::Dead
    };
    let codecs = ["h264", "hevc", "AV1", "mpeg2video", "vp9"];
    let widths = [1920u32, 3840, 1280, 720, 1920];
    let heights = [1080u32, 2160, 720, 576, 1080];
    let res_labels = ["1080p", "4K", "720p", "SD", "1080p"];
    let fps_vals = [50u32, 30, 25, 24, 60];
    let slot = index % 5;

    ChannelResult {
        index,
        playlist: "synthetic.m3u8".to_string(),
        name: format!("Synthetic Channel {index}"),
        group: format!("Group {:02}", index % 40),
        language: Some("en".to_string()),
        tvg_id: (!index.is_multiple_of(5)).then(|| format!("epg-{index}")),
        tvg_name: Some(format!("Synthetic Channel {index}")),
        tvg_logo: Some(format!("https://cdn.example.invalid/logos/{index}.png")),
        tvg_chno: Some((index + 1).to_string()),
        catchup: None,
        catchup_days: None,
        catchup_source: None,
        url: format!("https://stream.example.invalid/live/user1/pass1/{index}.ts?token=tok{index}"),
        content_type: ContentType::Live,
        status,
        codec: alive.then(|| codecs[slot].to_string()),
        resolution: alive.then(|| res_labels[slot].to_string()),
        width: alive.then_some(widths[slot]),
        height: alive.then_some(heights[slot]),
        fps: alive.then_some(fps_vals[slot]),
        latency_ms: alive.then_some(60 + ((index * 37) % 900) as u64),
        hdr_format: None,
        video_bitrate: alive.then(|| "4500 kbps".to_string()),
        audio_bitrate: alive.then(|| "128".to_string()),
        audio_codec: alive.then(|| "AAC".to_string()),
        audio_channel_layout: alive.then(|| "Stereo".to_string()),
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
        channel_id: format!("ch-{index}"),
        extinf_line: format!(
            "#EXTINF:-1 tvg-id=\"epg-{index}\" group-title=\"Group {:02}\",Synthetic Channel {index}",
            index % 40
        ),
        metadata_lines: Vec::new(),
        stream_url: alive.then(|| {
            format!("https://stream.example.invalid/live/user1/pass1/{index}.ts?token=tok{index}")
        }),
        retry_count: None,
        error_reason: (!alive).then(|| "HTTP 404".to_string()),
        drm_system: None,
    }
}

fn bench_checkpoint() -> CheckpointBenchResult {
    let entries_count = 20_000usize;
    let batch_size = 128usize;
    let dir = unique_temp_dir("iptv-pipeline-ckpt");
    let log_file = dir.join("checklog.txt").to_string_lossy().to_string();
    let ckpt_file = dir.join("checkpoint.jsonl").to_string_lossy().to_string();

    // Realistic ~4 KB synthetic ffprobe/ffmpeg diagnostics output (no private data).
    let diag_template = {
        let mut s = String::with_capacity(4096);
        s.push_str(
            "{\n  \"streams\": [\n    {\"codec_type\": \"video\", \"codec_name\": \"h264\", \"width\": 1920, \"height\": 1080, \"r_frame_rate\": \"50/1\"},\n    {\"codec_type\": \"audio\", \"codec_name\": \"aac\", \"bit_rate\": \"128000\", \"channel_layout\": \"stereo\"}\n  ],\n  \"format\": {\"bit_rate\": \"4500000\", \"tags\": {",
        );
        for k in 0..70 {
            s.push_str(&format!(
                "\"meta_{k:02}\": \"synthetic_diagnostic_payload_value_{k:02}_abcdefghij\","
            ));
        }
        s.push_str("\"end\": \"ok\"}}\n}");
        s
    };

    let entries: Vec<CheckpointWriteEntryWithLog> = (0..entries_count)
        .map(|i| {
            let result = synthetic_channel_result(i);
            let url = result.url.clone();
            let channel_log = ChannelDebugLog {
                channel_index: i,
                channel_name: result.name.clone(),
                channel_url: url.clone(),
                check_started_at_epoch_ms: 1_700_000_000_000 + i as u64,
                check_ended_at_epoch_ms: 1_700_000_000_100 + i as u64,
                retry_attempts: 0,
                successful_attempt: Some(1),
                http_status_codes: vec![200],
                redirect_chain: vec![url.clone()],
                bytes_transferred: 512_000,
                ttfb_ms: Some(120),
                final_verdict: result.status.to_string(),
                final_reason: result.error_reason.clone(),
                screenshot_error_reason: None,
                probe_error_reason: None,
                diagnostics_output: Some(diag_template.clone()),
                attempts: vec![ChannelAttemptDebugLog {
                    attempt: 1,
                    timeout_secs: 5.0,
                    started_at_epoch_ms: 1_700_000_000_000 + i as u64,
                    ended_at_epoch_ms: 1_700_000_000_100 + i as u64,
                    verdict: result.status.to_string(),
                    reason: None,
                    http_status_codes: vec![200],
                    redirect_chain: vec![url.clone()],
                    bytes_transferred: 512_000,
                    ttfb_ms: Some(120),
                }],
            };
            CheckpointWriteEntryWithLog {
                log_entry: format!("{} - {} {}", i + 1, result.name, url),
                result,
                channel_log,
            }
        })
        .collect();

    let write_started = Instant::now();
    let mut iter = entries.into_iter();
    loop {
        let batch: Vec<_> = iter.by_ref().take(batch_size).collect();
        if batch.is_empty() {
            break;
        }
        write_entries_with_channel_logs_owned(&log_file, &ckpt_file, batch)
            .expect("checkpoint write should succeed");
    }
    let write_ms = write_started.elapsed().as_millis() as u64;
    let file_bytes = std::fs::metadata(&ckpt_file).map(|m| m.len()).unwrap_or(0);
    drop(iter);

    let rss_before_load_kb = read_proc_kb("VmRSS:");
    let load_started = Instant::now();
    let loaded = load_checkpoint_entries(&ckpt_file);
    let load_ms = load_started.elapsed().as_millis() as u64;
    let rss_after_load_kb = read_proc_kb("VmRSS:");
    let loaded_count = loaded.len();
    drop(loaded);

    let _ = std::fs::remove_dir_all(&dir);

    CheckpointBenchResult {
        entries: entries_count,
        batch_size,
        write_ms,
        load_ms,
        file_bytes,
        loaded_count,
        rss_before_load_kb,
        rss_after_load_kb,
    }
}

fn synthetic_ts_payload(target_bytes: usize) -> Vec<u8> {
    let packets = target_bytes / 188;
    let mut out = vec![0u8; packets * 188];
    for i in 0..packets {
        let base = i * 188;
        out[base] = 0x47;
        out[base + 1] = 0x01;
        out[base + 2] = 0x00; // PID 0x100
        if i.is_multiple_of(20) {
            // Adaptation field with PCR
            out[base + 3] = 0x30;
            out[base + 4] = 7;
            out[base + 5] = 0x10;
            let pcr_base = (i as u64) * 900;
            out[base + 6] = ((pcr_base >> 25) & 0xff) as u8;
            out[base + 7] = ((pcr_base >> 17) & 0xff) as u8;
            out[base + 8] = ((pcr_base >> 9) & 0xff) as u8;
            out[base + 9] = ((pcr_base >> 1) & 0xff) as u8;
            out[base + 10] = (((pcr_base & 1) as u8) << 7) | 0x7e;
            out[base + 11] = 0;
        } else {
            out[base + 3] = 0x10;
        }
    }
    out
}

async fn bench_stream_proxy() -> StreamProxyBenchResult {
    let requests = 500usize;
    let payload_bytes = 1024 * 1024usize;
    let ts_body = synthetic_ts_payload(payload_bytes);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        ts_body.len()
    );
    let mut raw_response = Vec::with_capacity(head.len() + ts_body.len());
    raw_response.extend_from_slice(head.as_bytes());
    raw_response.extend_from_slice(&ts_body);
    let raw_response = Arc::new(raw_response);

    let upstream_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind upstream");
    let upstream_addr = upstream_listener.local_addr().expect("upstream addr");
    let upstream_handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = upstream_listener.accept().await {
            let resp = Arc::clone(&raw_response);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(&resp).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    let dir = unique_temp_dir("iptv-pipeline-proxy");
    let host = HeadlessHost::new(dir.clone(), serde_json::Map::new(), |_, _| {});
    // Warm up listener once.
    let port = ensure_streaming_proxy_port(&host).await;
    assert_ne!(port, 0);

    let ensure_started = Instant::now();
    for _ in 0..requests {
        let p = ensure_streaming_proxy_port(&host).await;
        assert_eq!(p, port);
    }
    let ensure_port_500x_ms = ensure_started.elapsed().as_secs_f64() * 1000.0;

    let upstream_url = format!("http://{upstream_addr}/live/bench.ts");
    let proxy_url = build_streaming_proxy_url(port, &upstream_url);
    let parsed = url::Url::parse(&proxy_url).expect("parse proxy url");
    let path_and_query = format!("{}?{}", parsed.path(), parsed.query().unwrap_or_default());
    let request_bytes = format!(
        "GET {path_and_query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    .into_bytes();

    let expected_body_len = ts_body.len();
    let started = Instant::now();
    let mut total_ttfb_ms = 0.0f64;
    let mut total_bytes = 0u64;
    let mut read_buf = vec![0u8; 64 * 1024];
    let mut response_buf = Vec::with_capacity(expected_body_len + 4096);

    for req_idx in 0..requests {
        response_buf.clear();
        let req_started = Instant::now();
        let mut sock = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect stream proxy");
        sock.write_all(&request_bytes).await.expect("write request");
        let mut ttfb_ms = 0.0f64;
        let mut first = true;
        loop {
            let n = sock.read(&mut read_buf).await.expect("read proxy resp");
            if n == 0 {
                break;
            }
            if first {
                ttfb_ms = req_started.elapsed().as_secs_f64() * 1000.0;
                first = false;
            }
            response_buf.extend_from_slice(&read_buf[..n]);
        }
        let decoded_len = validate_http_200_body_len(&response_buf).unwrap_or_else(|err| {
            panic!("stream proxy bench request {req_idx} failed validation: {err}")
        });
        assert_eq!(
            decoded_len, expected_body_len,
            "stream proxy bench request {req_idx} decoded payload length mismatch"
        );
        total_ttfb_ms += ttfb_ms;
        total_bytes += decoded_len as u64;
    }

    let elapsed = started.elapsed();
    let throughput_mb_per_sec = if elapsed.as_secs_f64() > 0.0 {
        (total_bytes as f64 / (1024.0 * 1024.0)) / elapsed.as_secs_f64()
    } else {
        0.0
    };

    upstream_handle.abort();
    let _ = std::fs::remove_dir_all(&dir);

    StreamProxyBenchResult {
        requests,
        payload_bytes: expected_body_len,
        ensure_port_500x_ms,
        proxy_total_ms: elapsed.as_millis() as u64,
        avg_ttfb_ms: total_ttfb_ms / requests as f64,
        throughput_mb_per_sec,
        total_bytes,
    }
}

fn validate_http_200_body_len(raw: &[u8]) -> Result<usize, String> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "missing HTTP header terminator".to_string())?;
    let head = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| "non-UTF-8 HTTP response header".to_string())?;
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "empty HTTP response header".to_string())?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| format!("malformed status line: {status_line}"))?;
    if status_code != "200" {
        return Err(format!("expected HTTP 200, got: {status_line}"));
    }
    let is_chunked = lines.any(|line| {
        line.split_once(':').is_some_and(|(k, v)| {
            k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        })
    });
    let body = &raw[header_end + 4..];
    if !is_chunked {
        return Ok(body.len());
    }
    let mut pos = 0usize;
    let mut decoded = 0usize;
    loop {
        let crlf = body[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "truncated chunk size line".to_string())?;
        let size_str = std::str::from_utf8(&body[pos..pos + crlf])
            .map_err(|_| "invalid UTF-8 chunk size".to_string())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_len = usize::from_str_radix(size_str, 16)
            .map_err(|_| format!("invalid chunk size: {size_str}"))?;
        pos += crlf + 2;
        if chunk_len == 0 {
            if body.get(pos..pos + 2) != Some(b"\r\n") {
                return Err("missing terminal CRLF after 0-byte chunk".to_string());
            }
            return Ok(decoded);
        }
        if pos + chunk_len + 2 > body.len()
            || &body[pos + chunk_len..pos + chunk_len + 2] != b"\r\n"
        {
            return Err("truncated chunk payload".to_string());
        }
        decoded += chunk_len;
        pos += chunk_len + 2;
    }
}

fn find_sidecar(name: &str) -> String {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let native_sidecar = manifest_dir
        .join("binaries")
        .join(iptv_checker_lib::engine::ffmpeg::sidecar_binary_name(name));
    if native_sidecar.is_file() {
        return native_sidecar.to_string_lossy().to_string();
    }
    name.to_string()
}

fn generate_real_mpegts(ffmpeg_bin: &str) -> Vec<u8> {
    let output = std::process::Command::new(ffmpeg_bin)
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
        .expect("ffmpeg should generate sample TS");
    assert!(
        output.status.success() && !output.stdout.is_empty(),
        "ffmpeg sample TS failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

async fn bench_cast_startup() -> CastStartupBenchResult {
    let ffmpeg_bin = find_sidecar("ffmpeg");
    let ffprobe_bin = find_sidecar("ffprobe");

    // 1. check_initial_read_burst (-h full vs -h long)
    let burst_started = Instant::now();
    let mut supported = false;
    for _ in 0..20 {
        supported = bench_check_initial_read_burst(&ffmpeg_bin).await;
    }
    let initial_read_burst_20x_ms = burst_started.elapsed().as_millis() as u64;

    // 2. probe_codecs (2 parallel ffprobe vs 1 combined ffprobe)
    let ts_data = generate_real_mpegts(&ffmpeg_bin);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        ts_data.len()
    );
    let mut resp_bytes = Vec::with_capacity(head.len() + ts_data.len());
    resp_bytes.extend_from_slice(head.as_bytes());
    resp_bytes.extend_from_slice(&ts_data);
    let resp_bytes = Arc::new(resp_bytes);

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let body = Arc::clone(&resp_bytes);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    let ts_url = format!("http://{addr}/sample.ts");

    let probe_started = Instant::now();
    let mut last_video = None;
    let mut last_audio = None;
    for _ in 0..10 {
        let (v, a) = bench_probe_codecs(&ffprobe_bin, &ts_url, "IPTVCheckerBench/1.0", false).await;
        last_video = v;
        last_audio = a;
    }
    let probe_codecs_10x_ms = probe_started.elapsed().as_millis() as u64;
    server.abort();

    // 3. wait_for_manifest (manifest appears 15ms after start)
    let dir = unique_temp_dir("iptv-pipeline-cast");
    let wait_started = Instant::now();
    let cancel = CancellationToken::new();
    for i in 0..10 {
        let manifest_path = dir.join(format!("playlist_{i}.m3u8"));
        let writer_path = manifest_path.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            let _ = tokio::fs::write(
                &writer_path,
                "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n",
            )
            .await;
        });
        bench_wait_for_manifest(&manifest_path, false, Duration::from_secs(5), &cancel)
            .await
            .expect("manifest should become ready");
    }
    let wait_for_manifest_10x_ms = wait_started.elapsed().as_millis() as u64;

    // 4. serve_remux_file (200 Range/HEAD requests against a 4 MB segment file)
    let seg_path = dir.join("seg_00001.ts");
    let seg_bytes = vec![0x47u8; 4 * 1024 * 1024];
    std::fs::write(&seg_path, &seg_bytes).expect("write 4MB segment");

    let remux_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let remux_addr = remux_listener.local_addr().expect("addr");
    let dir_clone = dir.clone();
    let remux_server = tokio::spawn(async move {
        for i in 0..200usize {
            let (mut socket, _) = remux_listener.accept().await.expect("accept");
            let method = if i.is_multiple_of(2) { "HEAD" } else { "GET" };
            let range = if i.is_multiple_of(2) {
                None
            } else {
                Some("bytes=0-1023")
            };
            bench_serve_remux_file(
                &mut socket,
                &dir_clone,
                "seg_00001.ts",
                method,
                range,
                false,
            )
            .await
            .expect("serve remux");
        }
    });

    let serve_started = Instant::now();
    let mut drain_buf = [0u8; 4096];
    for _ in 0..200 {
        let mut client = TcpStream::connect(remux_addr).await.expect("connect");
        loop {
            let n = client.read(&mut drain_buf).await.expect("read");
            if n == 0 {
                break;
            }
        }
    }
    let serve_remux_range_200x_ms = serve_started.elapsed().as_millis() as u64;
    let _ = remux_server.await;
    let _ = std::fs::remove_dir_all(&dir);

    CastStartupBenchResult {
        initial_read_burst_20x_ms,
        initial_read_burst_supported: supported,
        probe_codecs_10x_ms,
        probed_video: last_video,
        probed_audio: last_audio,
        wait_for_manifest_10x_ms,
        serve_remux_range_200x_ms,
    }
}

fn bench_playlist_score() -> PlaylistScoreBenchResult {
    let channels = 50_000usize;
    let iterations = 20usize;
    let results: Vec<ChannelResult> = (0..channels).map(synthetic_channel_result).collect();

    let mut samples_ms = Vec::with_capacity(iterations);
    let mut last_score = None;
    let total_started = Instant::now();
    for _ in 0..iterations {
        let iter_started = Instant::now();
        last_score = compute_playlist_score(&results, channels);
        samples_ms.push(iter_started.elapsed().as_secs_f64() * 1000.0);
    }
    let total_ms = total_started.elapsed().as_secs_f64() * 1000.0;
    samples_ms.sort_by(|a, b| a.total_cmp(b));
    let median_ms = samples_ms[samples_ms.len() / 2];
    let score = last_score.expect("score should be present");

    PlaylistScoreBenchResult {
        channels,
        iterations,
        median_ms,
        total_ms,
        overall: score.overall,
        ping: score.ping,
        content: score.content,
        quality: score.quality,
    }
}

fn seed_clip_prune_dir(
    prefix: &str,
    webp_count: usize,
    clip_count: usize,
    prune_calls: usize,
) -> PathBuf {
    let dir = unique_temp_dir(prefix);
    for i in 0..webp_count {
        std::fs::write(dir.join(format!("{i}-Synthetic-Channel-{i}.webp")), b"w")
            .expect("write webp");
    }
    for i in 0..clip_count {
        std::fs::write(dir.join(format!("{i}-Synthetic-Channel-{i}.ts")), b"t")
            .expect("write stale ts");
        if i < prune_calls {
            std::fs::write(dir.join(format!("{i}-Synthetic-Channel-{i}-2.mp4")), b"m")
                .expect("write keep mp4");
        }
    }
    dir
}

fn bench_clip_prune() -> ClipPruneBenchResult {
    let webp_count = 1_500usize;
    let clip_count = 500usize;
    let prune_calls = 200usize;

    // Seed both directories identically so dir-walk and ScanClipIndex delete
    // the exact same 200 stale `.ts` files while keeping the 200 `-2.mp4` clips.
    let dir = seed_clip_prune_dir("iptv-pipeline-clips", webp_count, clip_count, prune_calls);
    let started = Instant::now();
    for i in 0..prune_calls {
        let stem = format!("{i}-Synthetic-Channel-{i}");
        let keep = dir.join(format!("{stem}-2.mp4"));
        remove_other_channel_clips(&dir, &stem, &keep);
    }
    let dir_walk_total_ms = started.elapsed().as_secs_f64() * 1000.0;
    let dir_walk_pruned_files = (0..prune_calls)
        .filter(|i| !dir.join(format!("{i}-Synthetic-Channel-{i}.ts")).exists())
        .count();
    let _ = std::fs::remove_dir_all(&dir);

    let idx_dir = seed_clip_prune_dir(
        "iptv-pipeline-clips-indexed",
        webp_count,
        clip_count,
        prune_calls,
    );
    let scan_started = Instant::now();
    let index = ScanClipIndex::scan_dir(&idx_dir).expect("scan_dir should read fixture dir");
    let indexed_scan_ms = scan_started.elapsed().as_secs_f64() * 1000.0;

    let mut indexed_pruned_files = 0usize;
    let prune_started = Instant::now();
    for i in 0..prune_calls {
        let stem = format!("{i}-Synthetic-Channel-{i}");
        let keep = idx_dir.join(format!("{stem}-2.mp4"));
        let stale = index.take_superseded_clips(&stem, &keep);
        for path in stale {
            if std::fs::remove_file(&path).is_ok() {
                indexed_pruned_files += 1;
            }
        }
    }
    let indexed_prune_total_ms = prune_started.elapsed().as_secs_f64() * 1000.0;
    let _ = std::fs::remove_dir_all(&idx_dir);

    assert_eq!(
        dir_walk_pruned_files, prune_calls,
        "dir-walk should delete every stale clip"
    );
    assert_eq!(
        dir_walk_pruned_files, indexed_pruned_files,
        "dir-walk and ScanClipIndex must delete identical counts"
    );

    ClipPruneBenchResult {
        files_in_dir: webp_count + clip_count + prune_calls,
        prune_calls,
        dir_walk_total_ms,
        dir_walk_pruned_files,
        indexed_scan_ms,
        indexed_prune_total_ms,
        indexed_pruned_files,
    }
}

const SUPPORTED_BENCHMARKS: &[&str] = &[
    "checkpoint",
    "stream-proxy",
    "cast-startup",
    "playlist-score",
    "clip-prune",
];

#[tokio::main]
async fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().collect();
    let selected = if let Some(idx) = args.iter().position(|a| a == "--bench") {
        let name = args.get(idx + 1).map(String::as_str).ok_or_else(|| {
            format!(
                "missing value for --bench; expected one of: {}",
                SUPPORTED_BENCHMARKS.join(", ")
            )
        })?;
        if !SUPPORTED_BENCHMARKS.contains(&name) {
            return Err(format!(
                "unknown benchmark {name:?}; expected one of: {}",
                SUPPORTED_BENCHMARKS.join(", ")
            ));
        }
        Some(name)
    } else {
        None
    };

    let want = |name: &str| selected.is_none() || selected == Some(name);

    let report = PipelineBenchReport {
        checkpoint: want("checkpoint").then(bench_checkpoint),
        stream_proxy: if want("stream-proxy") {
            Some(bench_stream_proxy().await)
        } else {
            None
        },
        cast_startup: if want("cast-startup") {
            Some(bench_cast_startup().await)
        } else {
            None
        },
        playlist_score: want("playlist-score").then(bench_playlist_score),
        clip_prune: want("clip-prune").then(bench_clip_prune),
    };

    let json = serde_json::to_string_pretty(&report)
        .map_err(|e| format!("failed to serialize benchmark report: {e}"))?;
    println!("{json}");

    // Ensure Path is used cleanly even if clippy inspects unused imports.
    let _ = Path::new(".");
    Ok(())
}
