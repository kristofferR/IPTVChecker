use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use iptv_checker_lib::engine::checker::check_channel_status_with_debug;
use iptv_checker_lib::engine::host::HeadlessHost;
use iptv_checker_lib::engine::scan;
use iptv_checker_lib::models::channel::ChannelStatus;
use iptv_checker_lib::models::scan::{RetryBackoff, ScanClientCapabilities, ScanConfig};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, mpsc};
use tokio_util::sync::CancellationToken;

const DEFAULT_CHANNELS: usize = 2_000;
const DEFAULT_KEEPALIVE_CHANNELS: usize = 5_000;
const DEFAULT_FULL_SCAN_CHANNELS: usize = 1_000;
const DEFAULT_CONCURRENCY: usize = 16;
const DEFAULT_TIMEOUT_SECS: f64 = 2.0;
const DEFAULT_PAYLOAD_KB: usize = 600;
const FIRST_RESULT_UNSET: u64 = u64::MAX;

#[derive(Clone)]
struct MockResponse {
    status_code: u16,
    reason: &'static str,
    content_type: &'static str,
    body: Arc<Vec<u8>>,
}

impl MockResponse {
    fn to_bytes(&self) -> Vec<u8> {
        let mut response = format!("HTTP/1.1 {} {}\r\n", self.status_code, self.reason);
        response.push_str(&format!("Content-Type: {}\r\n", self.content_type));
        response.push_str(&format!("Content-Length: {}\r\n", self.body.len()));
        response.push_str("Connection: close\r\n\r\n");
        let mut out = response.into_bytes();
        out.extend_from_slice(self.body.as_slice());
        out
    }
}

#[derive(Debug, Serialize)]
struct BenchResult {
    channels: usize,
    concurrency: usize,
    timeout_secs: f64,
    payload_kb: usize,
    total_elapsed_ms: u64,
    time_to_first_result_ms: u64,
    throughput_channels_per_sec: f64,
    alive: usize,
    drm: usize,
    dead: usize,
    geoblocked: usize,
    errors: usize,
}

#[derive(Debug, Serialize)]
struct KeepaliveMixedBenchResult {
    mode: &'static str,
    channels: usize,
    concurrency: usize,
    total_elapsed_ms: u64,
    time_to_first_result_ms: u64,
    throughput_channels_per_sec: f64,
    tcp_accepts: u64,
    http_requests: u64,
    alive: usize,
    drm: usize,
    dead: usize,
    geoblocked: usize,
    errors: usize,
}

#[derive(Debug, Serialize)]
struct FullScanBenchResult {
    mode: &'static str,
    channels: usize,
    concurrency: usize,
    alive_percent: usize,
    screenshots: bool,
    profile_bitrate: bool,
    total_elapsed_ms: u64,
    throughput_channels_per_sec: f64,
    events_received: usize,
    alive: usize,
    dead: usize,
    with_video_info: usize,
    with_screenshots: usize,
    with_bitrate: usize,
    vm_hwm_kb: Option<u64>,
}

fn parse_arg_usize(args: &[String], key: &str, default: usize) -> usize {
    args.iter()
        .position(|arg| arg == key)
        .and_then(|index| args.get(index + 1))
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(default)
}

fn parse_arg_f64(args: &[String], key: &str, default: f64) -> f64 {
    args.iter()
        .position(|arg| arg == key)
        .and_then(|index| args.get(index + 1))
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or(default)
}

fn parse_arg_string<'a>(args: &'a [String], key: &str) -> Option<&'a str> {
    args.iter()
        .position(|arg| arg == key)
        .and_then(|index| args.get(index + 1))
        .map(String::as_str)
}

fn has_flag(args: &[String], flag: &str) -> bool {
    args.iter().any(|arg| arg == flag)
}

fn read_vm_hwm_kb() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmHWM:") {
            return rest.split_whitespace().next()?.parse::<u64>().ok();
        }
    }
    None
}

async fn spawn_mock_stream_server(
    response: MockResponse,
) -> Result<(String, tokio::task::JoinHandle<()>), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("failed to bind mock server: {}", error))?;
    let addr = listener
        .local_addr()
        .map_err(|error| format!("failed to read server address: {}", error))?;

    let handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let response = response.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(&response.to_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    Ok((format!("http://{}", addr), handle))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

async fn run_default_mode(args: &[String]) -> Result<(), String> {
    let channels = parse_arg_usize(args, "--channels", DEFAULT_CHANNELS);
    let concurrency = parse_arg_usize(args, "--concurrency", DEFAULT_CONCURRENCY).max(1);
    let timeout_secs = parse_arg_f64(args, "--timeout-secs", DEFAULT_TIMEOUT_SECS);
    let payload_kb = parse_arg_usize(args, "--payload-kb", DEFAULT_PAYLOAD_KB).max(500);

    let payload = Arc::new(vec![b'x'; payload_kb * 1024]);
    let (base_url, server_handle) = spawn_mock_stream_server(MockResponse {
        status_code: 200,
        reason: "OK",
        content_type: "video/mp2t",
        body: payload,
    })
    .await?;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("failed to build HTTP client: {}", error))?;
    let cancel = CancellationToken::new();
    let semaphore = Arc::new(Semaphore::new(concurrency));
    let (tx, mut rx) = mpsc::unbounded_channel::<Result<ChannelStatus, String>>();

    let first_result_ms = Arc::new(AtomicU64::new(FIRST_RESULT_UNSET));
    let started_at = Instant::now();

    for index in 0..channels {
        let permit = semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|error| format!("failed to acquire benchmark permit: {}", error))?;
        let tx = tx.clone();
        let client = client.clone();
        let cancel = cancel.clone();
        let first_result_ms = Arc::clone(&first_result_ms);
        let url = format!("{}/stream/{}", base_url, index);

        tokio::spawn(async move {
            let _permit = permit;
            let result = check_channel_status_with_debug(
                &client,
                &url,
                timeout_secs,
                0,
                RetryBackoff::None,
                None,
                "IPTVCheckerBench/1.0",
                &cancel,
            )
            .await
            .map(|outcome| outcome.status)
            .map_err(|error| error.to_string());

            let elapsed_ms = started_at.elapsed().as_millis() as u64;
            let _ = first_result_ms.compare_exchange(
                FIRST_RESULT_UNSET,
                elapsed_ms,
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
            let _ = tx.send(result);
        });
    }
    drop(tx);

    let mut alive = 0usize;
    let mut drm = 0usize;
    let mut dead = 0usize;
    let mut geoblocked = 0usize;
    let mut errors = 0usize;

    while let Some(status_result) = rx.recv().await {
        match status_result {
            Ok(status) => match status {
                ChannelStatus::Alive => alive += 1,
                ChannelStatus::Drm => drm += 1,
                ChannelStatus::Geoblocked
                | ChannelStatus::GeoblockedConfirmed
                | ChannelStatus::GeoblockedUnconfirmed => geoblocked += 1,
                _ => dead += 1,
            },
            Err(_) => errors += 1,
        }
    }

    let total_elapsed = started_at.elapsed();
    let total_elapsed_secs = total_elapsed.as_secs_f64();
    let throughput = if total_elapsed_secs > 0.0 {
        channels as f64 / total_elapsed_secs
    } else {
        0.0
    };
    let time_to_first_result_ms = first_result_ms.load(Ordering::SeqCst);

    let result = BenchResult {
        channels,
        concurrency,
        timeout_secs,
        payload_kb,
        total_elapsed_ms: total_elapsed.as_millis() as u64,
        time_to_first_result_ms: if time_to_first_result_ms == FIRST_RESULT_UNSET {
            0
        } else {
            time_to_first_result_ms
        },
        throughput_channels_per_sec: throughput,
        alive,
        drm,
        dead,
        geoblocked,
        errors,
    };

    server_handle.abort();

    let rendered = serde_json::to_string_pretty(&result)
        .map_err(|error| format!("failed to render benchmark JSON: {}", error))?;
    println!("{rendered}");

    Ok(())
}

fn build_http_keepalive_response(
    status_line: &str,
    content_type: &str,
    extra_headers: &str,
    body: &[u8],
) -> Vec<u8> {
    let head = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\n{extra_headers}Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
        body.len()
    );
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

async fn run_keepalive_mixed_mode(args: &[String]) -> Result<(), String> {
    let channels = parse_arg_usize(args, "--channels", DEFAULT_KEEPALIVE_CHANNELS);
    let concurrency = parse_arg_usize(args, "--concurrency", DEFAULT_CONCURRENCY).max(1);
    let timeout_secs = parse_arg_f64(args, "--timeout-secs", DEFAULT_TIMEOUT_SECS);

    let direct_body = vec![b'x'; 500 * 1024];
    let direct_resp = Arc::new(build_http_keepalive_response(
        "200 OK",
        "video/mp2t",
        "",
        &direct_body,
    ));

    let seg_body = vec![b's'; 128 * 1024];
    let seg_resp = Arc::new(build_http_keepalive_response(
        "200 OK",
        "video/mp2t",
        "",
        &seg_body,
    ));

    let err_404_body = vec![b'e'; 512];
    let err_404_resp = Arc::new(build_http_keepalive_response(
        "404 Not Found",
        "text/html",
        "",
        &err_404_body,
    ));
    let err_403_resp = Arc::new(build_http_keepalive_response(
        "403 Forbidden",
        "text/html",
        "",
        &err_404_body,
    ));

    let redir_body = b"<html><head><title>302 Found</title></head><body>Redirecting to stream endpoint...</body></html>";
    let redir_resp_template = |location: &str| {
        build_http_keepalive_response(
            "302 Found",
            "text/html",
            &format!("Location: {location}\r\n"),
            redir_body,
        )
    };

    let master_playlist = concat!(
        "#EXTM3U\n",
        "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360\n",
        "/hls/variant_low.m3u8\n",
        "#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720\n",
        "/hls/variant_mid.m3u8\n",
        "#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080\n",
        "/hls/variant_high.m3u8\n",
    );
    let master_resp = Arc::new(build_http_keepalive_response(
        "application/vnd.apple.mpegurl",
        "application/vnd.apple.mpegurl",
        "",
        b"",
    ));
    let _ = master_resp;
    let master_resp = Arc::new(build_http_keepalive_response(
        "200 OK",
        "application/vnd.apple.mpegurl",
        "",
        master_playlist.as_bytes(),
    ));

    let mut media_playlist = String::with_capacity(48 * 1024);
    media_playlist.push_str("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n");
    for seg_idx in 0..1_000 {
        media_playlist.push_str("#EXTINF:4.0,\n");
        media_playlist.push_str(&format!("seg_{seg_idx:04}.ts\n"));
    }
    let media_resp = Arc::new(build_http_keepalive_response(
        "200 OK",
        "application/vnd.apple.mpegurl",
        "",
        media_playlist.as_bytes(),
    ));

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("failed to bind keepalive server: {error}"))?;
    let addr = listener
        .local_addr()
        .map_err(|error| format!("failed to read server addr: {error}"))?;
    let base_url = format!("http://{addr}");

    let tcp_accepts = Arc::new(AtomicU64::new(0));
    let http_requests = Arc::new(AtomicU64::new(0));

    let server_accepts = Arc::clone(&tcp_accepts);
    let server_requests = Arc::clone(&http_requests);
    let direct_resp_s = Arc::clone(&direct_resp);
    let seg_resp_s = Arc::clone(&seg_resp);
    let err_404_s = Arc::clone(&err_404_resp);
    let err_403_s = Arc::clone(&err_403_resp);
    let master_resp_s = Arc::clone(&master_resp);
    let media_resp_s = Arc::clone(&media_resp);

    let server_handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let _ = socket.set_nodelay(true);
            server_accepts.fetch_add(1, Ordering::Relaxed);
            let req_counter = Arc::clone(&server_requests);
            let direct_resp = Arc::clone(&direct_resp_s);
            let seg_resp = Arc::clone(&seg_resp_s);
            let err_404 = Arc::clone(&err_404_s);
            let err_403 = Arc::clone(&err_403_s);
            let master_resp = Arc::clone(&master_resp_s);
            let media_resp = Arc::clone(&media_resp_s);

            tokio::spawn(async move {
                let mut read_buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 4096];
                loop {
                    let header_end = loop {
                        if let Some(end) = find_header_end(&read_buf) {
                            break end;
                        }
                        match socket.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => read_buf.extend_from_slice(&tmp[..n]),
                        }
                    };
                    req_counter.fetch_add(1, Ordering::Relaxed);
                    let path = std::str::from_utf8(&read_buf[..header_end])
                        .ok()
                        .and_then(|head| head.lines().next())
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    read_buf.drain(..header_end);

                    let write_result = if let Some(rest) = path.strip_prefix("/redir/") {
                        let target = format!("/direct/{rest}");
                        let bytes = redir_resp_template(&target);
                        socket.write_all(&bytes).await
                    } else if path.starts_with("/direct/") {
                        socket.write_all(&direct_resp).await
                    } else if path.starts_with("/err404/") {
                        socket.write_all(&err_404).await
                    } else if path.starts_with("/err403/") {
                        socket.write_all(&err_403).await
                    } else if path.starts_with("/hls/master/") {
                        socket.write_all(&master_resp).await
                    } else if path.starts_with("/hls/variant") {
                        socket.write_all(&media_resp).await
                    } else if path.starts_with("/hls/seg_") {
                        socket.write_all(&seg_resp).await
                    } else {
                        socket.write_all(&err_404).await
                    };
                    if write_result.is_err() {
                        return;
                    }
                }
            });
        }
    });

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("failed to build HTTP client: {error}"))?;
    let cancel = CancellationToken::new();
    let semaphore = Arc::new(Semaphore::new(concurrency));
    let (tx, mut rx) = mpsc::unbounded_channel::<Result<ChannelStatus, String>>();

    let first_result_ms = Arc::new(AtomicU64::new(FIRST_RESULT_UNSET));
    let started_at = Instant::now();

    for index in 0..channels {
        let permit = semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|error| format!("failed to acquire permit: {error}"))?;
        let tx = tx.clone();
        let client = client.clone();
        let cancel = cancel.clone();
        let first_result_ms = Arc::clone(&first_result_ms);

        let url = match index % 10 {
            0..=3 => format!("{base_url}/direct/{index}.ts"),
            4..=6 => format!("{base_url}/redir/{index}.ts"),
            7 => format!("{base_url}/err404/{index}.ts"),
            8 => format!("{base_url}/err403/{index}.ts"),
            _ => format!("{base_url}/hls/master/{index}.m3u8"),
        };

        tokio::spawn(async move {
            let _permit = permit;
            let result = check_channel_status_with_debug(
                &client,
                &url,
                timeout_secs,
                0,
                RetryBackoff::None,
                None,
                "IPTVCheckerBench/1.0",
                &cancel,
            )
            .await
            .map(|outcome| outcome.status)
            .map_err(|error| error.to_string());

            let elapsed_ms = started_at.elapsed().as_millis() as u64;
            let _ = first_result_ms.compare_exchange(
                FIRST_RESULT_UNSET,
                elapsed_ms,
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
            let _ = tx.send(result);
        });
    }
    drop(tx);

    let mut alive = 0usize;
    let mut drm = 0usize;
    let mut dead = 0usize;
    let mut geoblocked = 0usize;
    let mut errors = 0usize;

    while let Some(status_result) = rx.recv().await {
        match status_result {
            Ok(status) => match status {
                ChannelStatus::Alive => alive += 1,
                ChannelStatus::Drm => drm += 1,
                ChannelStatus::Geoblocked
                | ChannelStatus::GeoblockedConfirmed
                | ChannelStatus::GeoblockedUnconfirmed => geoblocked += 1,
                _ => dead += 1,
            },
            Err(_) => errors += 1,
        }
    }

    let total_elapsed = started_at.elapsed();
    let total_elapsed_secs = total_elapsed.as_secs_f64();
    let throughput = if total_elapsed_secs > 0.0 {
        channels as f64 / total_elapsed_secs
    } else {
        0.0
    };
    let time_to_first_result_ms = first_result_ms.load(Ordering::SeqCst);

    let result = KeepaliveMixedBenchResult {
        mode: "keepalive-mixed",
        channels,
        concurrency,
        total_elapsed_ms: total_elapsed.as_millis() as u64,
        time_to_first_result_ms: if time_to_first_result_ms == FIRST_RESULT_UNSET {
            0
        } else {
            time_to_first_result_ms
        },
        throughput_channels_per_sec: throughput,
        tcp_accepts: tcp_accepts.load(Ordering::Relaxed),
        http_requests: http_requests.load(Ordering::Relaxed),
        alive,
        drm,
        dead,
        geoblocked,
        errors,
    };

    server_handle.abort();

    let rendered = serde_json::to_string_pretty(&result)
        .map_err(|error| format!("failed to render benchmark JSON: {error}"))?;
    println!("{rendered}");

    Ok(())
}

fn generate_valid_mpegts_payload(ffmpeg_bin: &str, min_bytes: usize) -> Result<Vec<u8>, String> {
    let output = std::process::Command::new(ffmpeg_bin)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=4:size=320x240:rate=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=4",
            "-c:v",
            "mpeg2video",
            "-b:v",
            "1200k",
            "-c:a",
            "mp2",
            "-b:a",
            "128k",
            "-f",
            "mpegts",
            "pipe:1",
        ])
        .output()
        .map_err(|error| {
            format!("failed to run ffmpeg ({ffmpeg_bin}) to build synthetic TS: {error}")
        })?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(format!(
            "ffmpeg failed generating synthetic TS: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    let mut data = output.stdout;
    // Align to 188-byte TS packet boundary and repeat until >= min_bytes.
    let aligned_len = (data.len() / 188) * 188;
    data.truncate(aligned_len);
    if data.is_empty() {
        return Err("generated MPEG-TS fixture was empty".to_string());
    }
    let base = data.clone();
    while data.len() < min_bytes {
        data.extend_from_slice(&base);
    }
    Ok(data)
}

async fn spawn_full_scan_server(
    bind_addr: &str,
    ts_response: Arc<Vec<u8>>,
    dead_response: Arc<Vec<u8>>,
) -> Result<(u16, tokio::task::JoinHandle<()>), String> {
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|error| format!("failed to bind {bind_addr}: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("failed to get addr for {bind_addr}: {error}"))?
        .port();

    let handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let _ = socket.set_nodelay(true);
            let ts_response = Arc::clone(&ts_response);
            let dead_response = Arc::clone(&dead_response);
            tokio::spawn(async move {
                let mut read_buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 4096];
                loop {
                    let header_end = loop {
                        if let Some(end) = find_header_end(&read_buf) {
                            break end;
                        }
                        match socket.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => read_buf.extend_from_slice(&tmp[..n]),
                        }
                    };
                    let path = std::str::from_utf8(&read_buf[..header_end])
                        .ok()
                        .and_then(|head| head.lines().next())
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    read_buf.drain(..header_end);

                    let write_res = if path.starts_with("/live/") {
                        socket.write_all(&ts_response).await
                    } else {
                        socket.write_all(&dead_response).await
                    };
                    if write_res.is_err() {
                        return;
                    }
                }
            });
        }
    });

    Ok((port, handle))
}

async fn run_full_scan_mode(args: &[String]) -> Result<(), String> {
    let channels = parse_arg_usize(args, "--channels", DEFAULT_FULL_SCAN_CHANNELS);
    let concurrency = parse_arg_usize(args, "--concurrency", DEFAULT_CONCURRENCY).clamp(1, 20);
    let alive_percent = parse_arg_usize(args, "--alive-percent", 10).min(100);
    let screenshots = has_flag(args, "--screenshots");
    let profile_bitrate = has_flag(args, "--bitrate");

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp_root = std::env::temp_dir().join(format!(
        "iptv-full-scan-bench-{}-{unique}",
        std::process::id()
    ));
    let data_dir = temp_root.join("data");
    let shots_dir = temp_root.join("shots");
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;
    std::fs::create_dir_all(&shots_dir).map_err(|e| format!("create shots dir: {e}"))?;

    let events_received = Arc::new(AtomicUsize::new(0));
    let events_counter = Arc::clone(&events_received);
    let binaries_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
    let host = HeadlessHost::with_resource_dir(
        data_dir,
        binaries_dir,
        serde_json::Map::new(),
        move |_event, _payload| {
            events_counter.fetch_add(1, Ordering::Relaxed);
        },
    );

    let (ffmpeg_ok, ffprobe_ok) = iptv_checker_lib::engine::ffmpeg::check_availability(&host).await;
    if !ffmpeg_ok {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(
            "full-scan benchmark requires ffmpeg, but it is unavailable to the scan resolver"
                .to_string(),
        );
    }
    if alive_percent > 0 && !ffprobe_ok {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(
            "full-scan benchmark requires ffprobe for alive channels, but it is unavailable to the scan resolver"
                .to_string(),
        );
    }

    let ffmpeg_bin = iptv_checker_lib::engine::ffmpeg::resolve_binary(&host, "ffmpeg");
    let ts_bytes = generate_valid_mpegts_payload(&ffmpeg_bin, 520 * 1024)?;
    let ts_response = Arc::new(build_http_keepalive_response(
        "200 OK",
        "video/mp2t",
        "",
        &ts_bytes,
    ));
    let dead_response = Arc::new(build_http_keepalive_response(
        "404 Not Found",
        "text/plain",
        "",
        b"not found",
    ));

    let (port1, h1) = spawn_full_scan_server(
        "127.0.0.1:0",
        Arc::clone(&ts_response),
        Arc::clone(&dead_response),
    )
    .await?;
    let (host2, port2, h2) = match spawn_full_scan_server(
        "127.0.0.2:0",
        Arc::clone(&ts_response),
        Arc::clone(&dead_response),
    )
    .await
    {
        Ok((port2, h2)) => ("127.0.0.2".to_string(), port2, Some(h2)),
        Err(_) => ("localhost".to_string(), port1, None),
    };

    let playlist_path = temp_root.join("synthetic.m3u8");
    let mut playlist = String::with_capacity(channels * 96);
    playlist.push_str("#EXTM3U\n");
    for i in 0..channels {
        let is_alive = (i % 100) < alive_percent;
        let (host, port) = if i % 2 == 0 {
            ("127.0.0.1", port1)
        } else {
            (host2.as_str(), port2)
        };
        let group = format!("Group {:02}", i % 25);
        let path = if is_alive {
            format!("/live/ch_{i}.ts")
        } else {
            format!("/dead/ch_{i}.ts")
        };
        playlist.push_str(&format!(
            "#EXTINF:-1 tvg-id=\"syn-{i}\" group-title=\"{group}\",Synthetic Channel {i}\nhttp://{host}:{port}{path}\n"
        ));
    }
    std::fs::write(&playlist_path, playlist).map_err(|e| format!("write playlist: {e}"))?;

    let config = ScanConfig {
        file_path: playlist_path.to_string_lossy().to_string(),
        source_identity: None,
        playlist_display_name: Some("Synthetic Bench".to_string()),
        group_filter: None,
        channel_search: None,
        selected_indices: None,
        hide_vod_content: false,
        timeout: 4.0,
        extended_timeout: None,
        concurrency: concurrency as u32,
        retries: 0,
        retry_backoff: RetryBackoff::None,
        user_agent: "IPTVCheckerBench/1.0".to_string(),
        skip_screenshots: !screenshots,
        profile_bitrate,
        ffprobe_timeout_secs: 10.0,
        ffmpeg_bitrate_timeout_secs: 18.0,
        accept_invalid_certs: false,
        proxy_file: None,
        test_geoblock: false,
        screenshots_dir: screenshots.then(|| shots_dir.to_string_lossy().to_string()),
        auto_capture_sample_clips: false,
        sample_clip_duration_secs: 5,
        client_capabilities: Some(ScanClientCapabilities {
            event_batch_v1: true,
        }),
    };

    let started_at = Instant::now();
    let pending = scan::begin_scan(
        iptv_checker_lib::engine::host::Host::app_state(&host),
        "bench",
        config,
    )
    .await
    .map_err(|error| format!("begin_scan failed: {error}"))?;
    let outcome = pending
        .run(Arc::new(host))
        .await
        .map_err(|error| format!("scan run failed: {error}"))?;
    let total_elapsed = started_at.elapsed();

    h1.abort();
    if let Some(h2) = h2 {
        h2.abort();
    }
    let _ = std::fs::remove_dir_all(&temp_root);

    let with_video_info = outcome
        .results
        .iter()
        .filter(|r| r.codec.is_some() && r.resolution.is_some())
        .count();
    let with_screenshots = outcome
        .results
        .iter()
        .filter(|r| r.screenshot_path.is_some())
        .count();
    let with_bitrate = outcome
        .results
        .iter()
        .filter(|r| r.video_bitrate.as_deref().is_some_and(|b| b != "N/A"))
        .count();

    let total_elapsed_secs = total_elapsed.as_secs_f64();
    let result = FullScanBenchResult {
        mode: "full-scan",
        channels,
        concurrency,
        alive_percent,
        screenshots,
        profile_bitrate,
        total_elapsed_ms: total_elapsed.as_millis() as u64,
        throughput_channels_per_sec: if total_elapsed_secs > 0.0 {
            channels as f64 / total_elapsed_secs
        } else {
            0.0
        },
        events_received: events_received.load(Ordering::Relaxed),
        alive: outcome.summary.alive,
        dead: outcome.summary.dead,
        with_video_info,
        with_screenshots,
        with_bitrate,
        vm_hwm_kb: read_vm_hwm_kb(),
    };

    let rendered = serde_json::to_string_pretty(&result)
        .map_err(|error| format!("failed to render benchmark JSON: {error}"))?;
    println!("{rendered}");

    // Give detached tasks a moment to clean up cleanly.
    tokio::time::sleep(Duration::from_millis(20)).await;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!(
            "Usage: cargo run --release --example backend_bench -- [--mode default|keepalive-mixed|full-scan] [--channels N] [--concurrency N] [--timeout-secs F] [--payload-kb N] [--alive-percent N] [--screenshots] [--bitrate]"
        );
        return Ok(());
    }

    match parse_arg_string(&args, "--mode") {
        None | Some("default") => run_default_mode(&args).await,
        Some("keepalive-mixed") => run_keepalive_mixed_mode(&args).await,
        Some("full-scan") => run_full_scan_mode(&args).await,
        Some(other) => Err(format!(
            "unknown --mode '{other}' (expected default, keepalive-mixed, or full-scan)"
        )),
    }
}
