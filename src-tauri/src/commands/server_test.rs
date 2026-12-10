//! Xtream server tester command.
//!
//! Given a set of candidate Xtream servers sharing one account, tests API
//! reachability, discovers a few working live channels, probes them per
//! server (TTFB, codec/resolution via ffprobe, screenshots), and ranks the
//! servers by quality and latency.

use crate::engine::ffmpeg;
use crate::engine::remote_cache::{
    PLAYLIST_DOWNLOAD_CONNECT_TIMEOUT, PLAYLIST_DOWNLOAD_USER_AGENT,
};
use crate::engine::stream_proxy::{
    SafeFetchError, SystemProxyRules, build_validated_reqwest_proxy,
    fetch_with_hop_validation_routed,
};
use crate::engine::xtream::{
    XTREAM_JSON_API_TIMEOUT, XTREAM_PLAYER_API_TIMEOUT, build_xtream_player_api_action_url,
    build_xtream_player_api_url, build_xtream_stream_url, extract_xtream_account_info,
    normalize_xtream_server, unix_now_secs, xtream_account_error,
};
use crate::error::AppError;
use crate::models::playlist::XtreamAccountInfo;
use crate::state::AppState;
use futures::stream::{self, StreamExt};
use rand::seq::SliceRandom;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio_util::sync::CancellationToken;
use url::Url;

const SERVER_TEST_FFPROBE_TIMEOUT: Duration = Duration::from_secs(8);
const SERVER_TEST_STREAM_TIMEOUT: Duration = Duration::from_secs(10);
const SERVER_TEST_DISCOVERY_HTTP_TIMEOUT: Duration = Duration::from_secs(4);
const SERVER_TEST_MAX_CHANNEL_CANDIDATES: usize = 15;
const SERVER_TEST_TARGET_WORKING_CHANNELS: usize = 3;
const SERVER_TEST_MAX_SCREENSHOTS: usize = 2;
const SERVER_TEST_PROBE_CHANNELS: usize = 2;
const SERVER_TEST_MAX_CONCURRENT_SERVERS: usize = 4;

const SERVER_TEST_MAX_CACHED_PROXY_CLIENTS: usize = 8;

#[derive(Clone)]
struct ServerTestClients {
    accept_invalid_certs: bool,
    direct: reqwest::Client,
    explicit_proxies: Arc<std::sync::Mutex<Vec<(String, reqwest::Client)>>>,
}

impl ServerTestClients {
    fn build(accept_invalid_certs: bool) -> Result<Self, AppError> {
        let direct = build_shared_server_test_client(accept_invalid_certs, None).map_err(|e| {
            AppError::Other(format!("Failed to build HTTP client: {}", e.into_message()))
        })?;
        Ok(Self {
            accept_invalid_certs,
            direct,
            explicit_proxies: Arc::new(std::sync::Mutex::new(Vec::new())),
        })
    }

    fn client_for_hop(&self, proxy_url: Option<&str>) -> Result<reqwest::Client, SafeFetchError> {
        let Some(proxy_url) = proxy_url else {
            return Ok(self.direct.clone());
        };
        let mut guard = self
            .explicit_proxies
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, client)) = guard.iter().find(|(cached, _)| cached == proxy_url) {
            return Ok(client.clone());
        }
        let client = build_shared_server_test_client(self.accept_invalid_certs, Some(proxy_url))?;
        if guard.len() >= SERVER_TEST_MAX_CACHED_PROXY_CLIENTS {
            guard.remove(0);
        }
        guard.push((proxy_url.to_string(), client.clone()));
        Ok(client)
    }
}

fn build_shared_server_test_client(
    accept_invalid_certs: bool,
    explicit_proxy_url: Option<&str>,
) -> Result<reqwest::Client, SafeFetchError> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(PLAYLIST_DOWNLOAD_CONNECT_TIMEOUT)
        .danger_accept_invalid_certs(accept_invalid_certs)
        .user_agent(PLAYLIST_DOWNLOAD_USER_AGENT);
    if let Some(proxy_url) = explicit_proxy_url {
        builder = builder.proxy(build_validated_reqwest_proxy(proxy_url)?);
    } else {
        builder = builder.dns_resolver(std::sync::Arc::new(
            crate::engine::stream_proxy::PublicOnlyDnsResolver,
        ));
    }
    builder.build().map_err(SafeFetchError::Request)
}

async fn server_test_get_with_rules(
    clients: &ServerTestClients,
    url: &str,
    timeout: Duration,
    proxy_rules: &SystemProxyRules,
) -> Result<reqwest::Response, SafeFetchError> {
    fetch_with_hop_validation_routed(url, false, proxy_rules, false, |target, proxy_url| {
        let client = clients.client_for_hop(proxy_url)?;
        Ok(client.get(target).timeout(timeout))
    })
    .await
}

#[cfg(test)]
async fn server_test_get(
    clients: &ServerTestClients,
    url: &str,
    proxy_rules: &SystemProxyRules,
) -> Result<reqwest::Response, SafeFetchError> {
    server_test_get_with_rules(clients, url, SERVER_TEST_STREAM_TIMEOUT, proxy_rules).await
}

async fn server_test_get_with_timeout(
    clients: &ServerTestClients,
    url: &str,
    timeout: Duration,
) -> Result<reqwest::Response, SafeFetchError> {
    let proxy_rules = SystemProxyRules::from_system();
    server_test_get_with_rules(clients, url, timeout, &proxy_rules).await
}

fn deserialize_stream_id<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct StreamIdVisitor;
    impl<'de> serde::de::Visitor<'de> for StreamIdVisitor {
        type Value = Option<String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a stream_id string or number")
        }

        fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(v.to_string()))
        }

        fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
            Ok(Some(v.to_string()))
        }

        fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
            Ok(serde_json::Number::from_f64(v).map(|n| n.to_string()))
        }

        fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
            Ok(Some(v.to_string()))
        }

        fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
            Ok(Some(v))
        }

        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
        where
            A: serde::de::SeqAccess<'de>,
        {
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
            Ok(None)
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: serde::de::MapAccess<'de>,
        {
            while map
                .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                .is_some()
            {}
            Ok(None)
        }
    }

    deserializer.deserialize_any(StreamIdVisitor)
}

fn deserialize_has_non_empty_icon<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct HasIconVisitor;
    impl<'de> serde::de::Visitor<'de> for HasIconVisitor {
        type Value = bool;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("an optional stream_icon string")
        }

        fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
            Ok(!v.is_empty())
        }

        fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
            Ok(!v.is_empty())
        }

        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
        where
            A: serde::de::SeqAccess<'de>,
        {
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
            Ok(false)
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: serde::de::MapAccess<'de>,
        {
            while map
                .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                .is_some()
            {}
            Ok(false)
        }
    }

    deserializer.deserialize_any(HasIconVisitor)
}

struct StreamIdField(Option<String>);

impl<'de> serde::Deserialize<'de> for StreamIdField {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        deserialize_stream_id(deserializer).map(Self)
    }
}

struct HasIconField(bool);

impl<'de> serde::Deserialize<'de> for HasIconField {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        deserialize_has_non_empty_icon(deserializer).map(Self)
    }
}

#[derive(Default)]
struct XtreamLiveStreamSummary {
    stream_id: Option<String>,
    has_icon: bool,
}

impl<'de> serde::Deserialize<'de> for XtreamLiveStreamSummary {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(serde::Deserialize)]
        #[serde(field_identifier, rename_all = "snake_case")]
        enum Field {
            StreamId,
            StreamIcon,
            #[serde(other)]
            Ignore,
        }

        struct RowVisitor;
        impl<'de> serde::de::Visitor<'de> for RowVisitor {
            type Value = XtreamLiveStreamSummary;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("an Xtream live stream JSON entry")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut row = XtreamLiveStreamSummary::default();
                while let Some(key) = map.next_key::<Field>()? {
                    match key {
                        Field::StreamId => {
                            row.stream_id = map.next_value::<StreamIdField>()?.0;
                        }
                        Field::StreamIcon => {
                            row.has_icon = map.next_value::<HasIconField>()?.0;
                        }
                        Field::Ignore => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(row)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_string<E>(self, _: String) -> Result<Self::Value, E> {
                Ok(XtreamLiveStreamSummary::default())
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(XtreamLiveStreamSummary::default())
            }
        }

        deserializer.deserialize_any(RowVisitor)
    }
}

fn parse_xtream_stream_ids(bytes: &[u8]) -> Result<(Vec<String>, Vec<String>), AppError> {
    let streams: Vec<XtreamLiveStreamSummary> = serde_json::from_slice(bytes)
        .map_err(|e| AppError::Parse(format!("Failed to parse live streams JSON: {}", e)))?;

    let mut with_icon = Vec::new();
    let mut without_icon = Vec::new();
    for entry in streams {
        let Some(id) = entry.stream_id else {
            continue;
        };
        if entry.has_icon {
            with_icon.push(id);
        } else {
            without_icon.push(id);
        }
    }
    Ok((with_icon, without_icon))
}

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct XtreamChannelProbe {
    pub stream_id: String,
    pub latency_ms: Option<u64>,
    pub resolved_url: Option<String>,
    pub codec: Option<String>,
    pub resolution: Option<String>,
    pub fps: Option<u32>,
    pub screenshot: Option<String>,
}

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct XtreamServerTestResult {
    pub server: String,
    pub success: bool,
    pub api_latency_ms: Option<u64>,
    pub avg_stream_latency_ms: Option<u64>,
    pub resolved_host: Option<String>,
    pub channel_probes: Vec<XtreamChannelProbe>,
    pub error: Option<String>,
    pub max_connections: Option<u32>,
}

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct XtreamServerTestReport {
    pub results: Vec<XtreamServerTestResult>,
    pub same_cdn: bool,
    pub channels_probed: u32,
    /// The shared account, as the first server that described it reported.
    pub account: Option<XtreamAccountInfo>,
}

fn stream_probe_succeeded(probe: &XtreamChannelProbe) -> bool {
    probe.latency_ms.is_some()
        || probe.resolved_url.is_some()
        || probe.codec.is_some()
        || probe.resolution.is_some()
        || probe.fps.is_some()
        || probe.screenshot.is_some()
}

/// Servers to probe at once. The servers share one account and every probe
/// holds one of its connections, so stay within the fewest any server
/// reported; more would fail on the provider's limit, not the server.
fn probe_concurrency(max_connections: impl IntoIterator<Item = Option<u32>>) -> usize {
    max_connections
        .into_iter()
        .flatten()
        .filter(|&limit| limit > 0)
        .min()
        .map_or(SERVER_TEST_MAX_CONCURRENT_SERVERS, |limit| {
            (limit as usize).min(SERVER_TEST_MAX_CONCURRENT_SERVERS)
        })
}

fn emit_server_test_progress(app: &tauri::AppHandle, message: &str) {
    let _ = app.emit("scan://server-test-progress", message.to_string());
}

async fn fetch_xtream_stream_ids(
    client: &ServerTestClients,
    server: &Url,
    username: &str,
    password: &str,
) -> Result<Vec<String>, AppError> {
    let streams_url =
        build_xtream_player_api_action_url(server, username, password, "get_live_streams");

    // Retry once on body-read failures (chunked transfer can drop mid-stream)
    let mut last_error = None;
    for attempt in 0..2 {
        if attempt > 0 {
            log::info!("Retrying live streams fetch (attempt {})", attempt + 1);
            tokio::time::sleep(Duration::from_secs(1)).await;
        }

        let response = match server_test_get_with_timeout(
            client,
            streams_url.as_str(),
            XTREAM_JSON_API_TIMEOUT,
        )
        .await
        {
            Ok(resp) => resp,
            Err(error) => {
                last_error = Some(format!(
                    "Failed to fetch live streams: {}",
                    error.into_message()
                ));
                continue;
            }
        };

        if !response.status().is_success() {
            return Err(AppError::Other(format!(
                "Live streams API returned HTTP {}",
                response.status()
            )));
        }

        let bytes = match crate::engine::proxy_common::read_capped(
            response,
            crate::engine::proxy_common::MAX_JSON_API_BYTES,
        )
        .await
        {
            Ok(b) => b,
            Err(e) => {
                let detail = match e {
                    crate::engine::proxy_common::ReadCappedError::TooLarge => {
                        "response exceeded the size limit".to_string()
                    }
                    crate::engine::proxy_common::ReadCappedError::Read(error) => {
                        error.without_url().to_string()
                    }
                };
                last_error = Some(format!("Failed to read live streams response: {detail}"));
                continue;
            }
        };

        // Partition into channels with icons (more likely real video) vs without
        let (mut with_icon, mut without_icon) = parse_xtream_stream_ids(&bytes)?;
        // Shuffle each group, then prioritize channels with icons
        with_icon.shuffle(&mut rand::rng());
        without_icon.shuffle(&mut rand::rng());
        let mut ids = with_icon;
        ids.extend(without_icon);

        return Ok(ids);
    }

    Err(AppError::Other(last_error.unwrap_or_else(|| {
        "Failed to fetch live streams".to_string()
    })))
}

async fn discover_working_channels(
    app: &tauri::AppHandle,
    client: &ServerTestClients,
    server: &Url,
    username: &str,
    password: &str,
) -> Result<Vec<String>, AppError> {
    use crate::engine::checker::is_placeholder_url;

    emit_server_test_progress(app, "Fetching channel list...");
    let ids = fetch_xtream_stream_ids(client, server, username, password).await?;
    if ids.is_empty() {
        return Err(AppError::Other(
            "Server returned no live streams".to_string(),
        ));
    }

    // ids are pre-shuffled with icon-having channels first (more likely real video)

    let mut working = Vec::new();
    let limit = ids.len().min(SERVER_TEST_MAX_CHANNEL_CANDIDATES);

    for (i, stream_id) in ids.iter().take(limit).enumerate() {
        emit_server_test_progress(
            app,
            &format!(
                "Discovering channels ({}/{})... found {}",
                i + 1,
                limit,
                working.len()
            ),
        );

        let stream_url = build_xtream_stream_url(server, username, password, stream_id);

        // HTTP-only check: verify the stream responds with 200 and isn't a placeholder.
        // No ffprobe here — quality probing happens per-server in Phase 3.
        match server_test_get_with_timeout(client, &stream_url, SERVER_TEST_DISCOVERY_HTTP_TIMEOUT)
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                let final_url = resp.url().to_string();
                if is_placeholder_url(&final_url) {
                    log::debug!("Skipping placeholder channel {}: {}", stream_id, final_url);
                    continue;
                }
                working.push(stream_id.clone());
                if working.len() >= SERVER_TEST_TARGET_WORKING_CHANNELS {
                    break;
                }
            }
            _ => continue,
        }
    }

    if working.is_empty() {
        return Err(AppError::Other(
            "Could not find any working channels to probe".to_string(),
        ));
    }

    Ok(working)
}

async fn read_file_as_base64_data_uri(path: &std::path::Path) -> Option<String> {
    use base64::Engine;
    let bytes = tokio::fs::read(path).await.ok()?;
    let mime = match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("webp") => "image/webp",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        _ => "image/png",
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:{};base64,{}", mime, b64))
}

async fn probe_server_channels(
    app: &tauri::AppHandle,
    client: &ServerTestClients,
    server: &Url,
    username: &str,
    password: &str,
    stream_ids: &[String],
    screenshot_dir: &std::path::Path,
) -> Vec<XtreamChannelProbe> {
    let cancel = CancellationToken::new();

    let server_host = server.host_str().unwrap_or("unknown");
    let screenshot_dir_str = screenshot_dir.to_string_lossy().to_string();
    let mut probes = Vec::new();
    let mut screenshots_taken: usize = 0;

    for stream_id in stream_ids {
        let stream_url = build_xtream_stream_url(server, username, password, stream_id);

        // Measure TTFB + get resolved URL
        let started = Instant::now();
        let http_result =
            server_test_get_with_timeout(client, &stream_url, SERVER_TEST_STREAM_TIMEOUT).await;

        let (latency_ms, resolved_url) = match http_result {
            Ok(resp) if resp.status().is_success() => {
                let ttfb = started.elapsed().as_millis() as u64;
                let final_url = resp.url().to_string();
                (Some(ttfb), Some(final_url))
            }
            Ok(_) | Err(_) => (None, None),
        };

        // Probe the already validated final hop so ffmpeg cannot independently
        // follow the original URL into a private redirect target.
        let probe_url = resolved_url.as_deref();
        let (codec, resolution, fps) = if let Some(probe_url) = probe_url {
            match ffmpeg::collect_probe_snapshot_with_timeout(
                app,
                probe_url,
                None,
                &cancel,
                Some(SERVER_TEST_FFPROBE_TIMEOUT),
            )
            .await
            {
                Ok(snapshot) => {
                    if let Some(video) = snapshot.video_info {
                        (Some(video.codec), Some(video.resolution), video.fps)
                    } else {
                        (None, None, None)
                    }
                }
                Err(_) => (None, None, None),
            }
        } else {
            (None, None, None)
        };

        // Capture screenshot (limited to avoid excessive time) with full 15s
        // screenshot timeout and WebP->PNG fallback.
        let screenshot = if let Some(probe_url) =
            probe_url.filter(|_| screenshots_taken < SERVER_TEST_MAX_SCREENSHOTS)
        {
            let file_name = format!("{}-{}", server_host, stream_id);
            match ffmpeg::capture_screenshot(
                app,
                probe_url,
                None,
                &screenshot_dir_str,
                &file_name,
                PLAYLIST_DOWNLOAD_USER_AGENT,
                crate::models::settings::ScreenshotFormat::Webp,
                &cancel,
            )
            .await
            {
                Ok(path) => {
                    screenshots_taken += 1;
                    read_file_as_base64_data_uri(std::path::Path::new(&path)).await
                }
                Err(e) => {
                    log::debug!(
                        "Screenshot failed for {} on {}: {}",
                        stream_id,
                        server_host,
                        e
                    );
                    None
                }
            }
        } else {
            None
        };

        probes.push(XtreamChannelProbe {
            stream_id: stream_id.clone(),
            latency_ms,
            resolved_url,
            codec,
            resolution,
            fps,
            screenshot,
        });
    }

    probes
}

async fn test_single_server_api(
    client: &ServerTestClients,
    server: &Url,
    username: &str,
    password: &str,
) -> (Option<u64>, Option<XtreamAccountInfo>, Option<String>) {
    let api_url = build_xtream_player_api_url(server, username, password);

    let started = Instant::now();
    let response =
        server_test_get_with_timeout(client, api_url.as_str(), XTREAM_PLAYER_API_TIMEOUT).await;

    match response {
        Ok(resp) => {
            let latency = started.elapsed().as_millis() as u64;
            if !resp.status().is_success() {
                return (Some(latency), None, Some(format!("HTTP {}", resp.status())));
            }
            let bytes = crate::engine::proxy_common::read_capped(
                resp,
                crate::engine::proxy_common::MAX_JSON_API_BYTES,
            )
            .await
            .ok();
            let account = bytes
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
                .and_then(|payload| extract_xtream_account_info(&payload, unix_now_secs()));
            (Some(latency), account, None)
        }
        Err(error) => (None, None, Some(error.into_message())),
    }
}

fn extract_host_from_url(url_str: &str) -> Option<String> {
    Url::parse(url_str)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
}

fn most_common_resolved_host(probes: &[XtreamChannelProbe]) -> Option<String> {
    let mut counts = HashMap::<String, usize>::new();
    for probe in probes {
        if let Some(ref resolved) = probe.resolved_url
            && let Some(host) = extract_host_from_url(resolved)
        {
            *counts.entry(host).or_insert(0) += 1;
        }
    }
    counts
        .into_iter()
        .max_by_key(|(_, count)| *count)
        .map(|(host, _)| host)
}

fn detect_same_cdn(results: &[XtreamServerTestResult]) -> bool {
    let mut all_hosts = HashSet::new();
    for result in results {
        for probe in &result.channel_probes {
            if let Some(ref resolved) = probe.resolved_url
                && let Some(host) = extract_host_from_url(resolved)
            {
                all_hosts.insert(host);
            }
        }
    }
    all_hosts.len() <= 1
}

#[tauri::command]
pub async fn test_xtream_servers(
    app: tauri::AppHandle,
    servers: Vec<String>,
    username: String,
    password: String,
) -> Result<XtreamServerTestReport, AppError> {
    let username = username.trim().to_string();
    if username.is_empty() {
        return Err(AppError::Parse("Username cannot be empty".to_string()));
    }
    let password = password.trim().to_string();
    if password.is_empty() {
        return Err(AppError::Parse("Password cannot be empty".to_string()));
    }
    if servers.is_empty() {
        return Err(AppError::Parse("No servers provided".to_string()));
    }

    let accept_invalid_certs = app
        .state::<Arc<AppState>>()
        .settings
        .lock()
        .await
        .accept_invalid_certs;
    test_xtream_servers_inner(&app, servers, username, password, accept_invalid_certs).await
}

async fn test_xtream_servers_inner(
    app: &tauri::AppHandle,
    servers: Vec<String>,
    username: String,
    password: String,
    accept_invalid_certs: bool,
) -> Result<XtreamServerTestReport, AppError> {
    // Normalize all servers
    let normalized: Vec<(String, Url)> = servers
        .iter()
        .map(|s| {
            let url = normalize_xtream_server(s)?;
            Ok((s.clone(), url))
        })
        .collect::<Result<Vec<_>, AppError>>()?;

    // Build shared HTTP clients across Phases 1–3 (direct `.no_proxy()` +
    // `PublicOnlyDnsResolver` for direct hops, plus optional system-proxy
    // client for proxy-matched hops); per-request timeouts are applied on each
    // RequestBuilder.
    let shared_client = ServerTestClients::build(accept_invalid_certs)?;

    // Phase 1: API test (parallel)
    emit_server_test_progress(
        app,
        &format!("Testing API on {} servers...", normalized.len()),
    );

    let api_results = stream::iter(normalized.into_iter().map(|(raw, url)| {
        let client = shared_client.clone();
        let u = username.clone();
        let p = password.clone();
        async move {
            let (api_latency, account, error) = test_single_server_api(&client, &url, &u, &p).await;
            (raw, url, api_latency, account, error)
        }
    }))
    .buffered(SERVER_TEST_MAX_CONCURRENT_SERVERS)
    .collect::<Vec<_>>()
    .await;

    let account = api_results
        .iter()
        .find_map(|(_, _, _, account, _)| account.clone());
    let successful_count = api_results
        .iter()
        .filter(|(_, _, _, _, error)| error.is_none())
        .count();

    emit_server_test_progress(
        app,
        &format!(
            "{} of {} servers responded",
            successful_count,
            api_results.len()
        ),
    );

    // Phase 2: Discover working channels — try each successful server until one works.
    // Some servers pass the basic API check but fail on the larger get_live_streams request.
    let successful_servers: Vec<Url> = api_results
        .iter()
        .filter(|(_, _, _, _, error)| error.is_none())
        .map(|(_, url, ..)| url.clone())
        .collect();

    if successful_servers.is_empty() {
        let results: Vec<XtreamServerTestResult> = api_results
            .into_iter()
            .map(
                |(raw, _, api_latency, account, error)| XtreamServerTestResult {
                    server: raw,
                    success: false,
                    api_latency_ms: api_latency,
                    avg_stream_latency_ms: None,
                    resolved_host: None,
                    channel_probes: Vec::new(),
                    error,
                    max_connections: account.and_then(|account| account.max_connections),
                },
            )
            .collect();

        return Ok(XtreamServerTestReport {
            results,
            same_cdn: false,
            channels_probed: 0,
            account,
        });
    }

    let mut working_channels = None;
    for server in &successful_servers {
        match discover_working_channels(app, &shared_client, server, &username, &password).await {
            Ok(channels) => {
                working_channels = Some(channels);
                break;
            }
            Err(e) => {
                log::warn!(
                    "Channel discovery failed on {}: {}, trying next server",
                    server,
                    e
                );
            }
        }
    }

    let working_channels = match working_channels {
        Some(channels) => channels,
        None => {
            // An expired or disabled account answers the API but serves no
            // streams; say so rather than blaming the servers.
            let discovery_error =
                AppError::Other("Could not discover working channels from any server".to_string());
            return Err(account
                .as_ref()
                .and_then(xtream_account_error)
                .unwrap_or(discovery_error));
        }
    };
    let channels_probed = working_channels.len() as u32;

    // Create temp dir for screenshots
    let screenshot_dir = std::env::temp_dir().join(format!(
        "iptv-server-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    ));
    let _ = std::fs::create_dir_all(&screenshot_dir);

    // Phase 3: Probe all servers (parallel across servers, sequential per server)
    emit_server_test_progress(
        app,
        &format!(
            "Probing {} channels across {} servers...",
            channels_probed, successful_count
        ),
    );

    let probe_concurrency = probe_concurrency(
        api_results
            .iter()
            .map(|(_, _, _, account, _)| account.as_ref().and_then(|a| a.max_connections)),
    );
    let mut results = stream::iter(api_results.into_iter().map(
        |(raw, url, api_latency, account, api_error)| {
            let app = app.clone();
            let client = shared_client.clone();
            let u = username.clone();
            let p = password.clone();
            let channels: Vec<String> = working_channels
                .iter()
                .take(SERVER_TEST_PROBE_CHANNELS)
                .cloned()
                .collect();
            let ss_dir = screenshot_dir.clone();
            async move {
                if api_error.is_some() {
                    return XtreamServerTestResult {
                        server: raw,
                        success: false,
                        api_latency_ms: api_latency,
                        avg_stream_latency_ms: None,
                        resolved_host: None,
                        channel_probes: Vec::new(),
                        error: api_error,
                        max_connections: account.and_then(|account| account.max_connections),
                    };
                }

                let probes =
                    probe_server_channels(&app, &client, &url, &u, &p, &channels, &ss_dir).await;
                let latencies: Vec<u64> = probes.iter().filter_map(|p| p.latency_ms).collect();
                let avg_latency = if latencies.is_empty() {
                    None
                } else {
                    Some(latencies.iter().sum::<u64>() / latencies.len() as u64)
                };
                let resolved_host = most_common_resolved_host(&probes);
                let stream_probe_succeeded = probes.iter().any(stream_probe_succeeded);

                XtreamServerTestResult {
                    server: raw,
                    success: stream_probe_succeeded,
                    api_latency_ms: api_latency,
                    avg_stream_latency_ms: avg_latency,
                    resolved_host,
                    channel_probes: probes,
                    error: (!stream_probe_succeeded).then(|| {
                        "The API responded, but none of the sampled streams could be reached"
                            .to_string()
                    }),
                    max_connections: account.and_then(|account| account.max_connections),
                }
            }
        },
    ))
    .buffered(probe_concurrency)
    .collect::<Vec<_>>()
    .await;

    // Phase 4: Analyze
    let same_cdn = detect_same_cdn(&results);

    // Sort: successful first, then by best resolution (quality), then by latency as tiebreaker.
    // Quality is determined by the max resolution height across probes.
    fn max_probe_height(result: &XtreamServerTestResult) -> u32 {
        result
            .channel_probes
            .iter()
            .filter_map(|p| {
                p.resolution.as_ref().and_then(|r| {
                    // Parse "1080p" -> 1080, "720p" -> 720, "WxH" -> H
                    r.trim_end_matches('p')
                        .parse::<u32>()
                        .ok()
                        .or_else(|| r.split('x').next_back()?.parse::<u32>().ok())
                })
            })
            .max()
            .unwrap_or(0)
    }

    results.sort_by(|a, b| {
        b.success.cmp(&a.success).then_with(|| {
            let a_quality = max_probe_height(a);
            let b_quality = max_probe_height(b);
            b_quality.cmp(&a_quality).then_with(|| {
                let a_stream = a.avg_stream_latency_ms.unwrap_or(u64::MAX);
                let b_stream = b.avg_stream_latency_ms.unwrap_or(u64::MAX);
                a_stream.cmp(&b_stream).then_with(|| {
                    let a_api = a.api_latency_ms.unwrap_or(u64::MAX);
                    let b_api = b.api_latency_ms.unwrap_or(u64::MAX);
                    a_api.cmp(&b_api)
                })
            })
        })
    });

    // Cleanup temp screenshot dir
    let _ = std::fs::remove_dir_all(&screenshot_dir);

    Ok(XtreamServerTestReport {
        results,
        same_cdn,
        channels_probed,
        account,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        SERVER_TEST_MAX_CONCURRENT_SERVERS, ServerTestClients, XtreamChannelProbe,
        probe_concurrency, server_test_get, stream_probe_succeeded,
    };

    fn empty_probe() -> XtreamChannelProbe {
        XtreamChannelProbe {
            stream_id: "1".to_string(),
            latency_ms: None,
            resolved_url: None,
            codec: None,
            resolution: None,
            fps: None,
            screenshot: None,
        }
    }

    #[test]
    fn empty_stream_probe_is_not_successful() {
        assert!(!stream_probe_succeeded(&empty_probe()));
    }

    #[test]
    fn any_stream_probe_evidence_is_successful() {
        let mut probe = empty_probe();
        probe.codec = Some("h264".to_string());
        assert!(stream_probe_succeeded(&probe));
    }

    #[test]
    fn probes_stay_within_the_account_connection_limit() {
        assert_eq!(probe_concurrency([Some(2), None, Some(1)]), 1);
        assert_eq!(
            probe_concurrency([Some(10)]),
            SERVER_TEST_MAX_CONCURRENT_SERVERS
        );
        // Unknown or "0" limits leave the default.
        assert_eq!(
            probe_concurrency([None, Some(0)]),
            SERVER_TEST_MAX_CONCURRENT_SERVERS
        );
    }

    #[tokio::test]
    async fn server_test_rejects_private_network_targets() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let clients = ServerTestClients::build(false).expect("shared clients should build");
        let direct_rules = crate::engine::stream_proxy::SystemProxyRules::default();
        let url =
            url::Url::parse("http://169.254.169.254/latest/meta-data/").expect("URL should parse");

        let error = server_test_get(&clients, url.as_str(), &direct_rules)
            .await
            .expect_err("metadata endpoint should be blocked");
        assert!(error.into_message().contains("private or local"));

        let direct_err =
            server_test_get(&clients, "http://localhost:9/player_api.php", &direct_rules)
                .await
                .expect_err("direct shared client must block localhost");
        assert!(direct_err.into_message().contains("private or local"));

        // Spin up two mock HTTP proxies on loopback to verify live proxy
        // reconfiguration on the SAME ServerTestClients instance without stale
        // proxy caching, while NO_PROXY and HTTPS hops stay direct & DNS-guarded.
        let spawn_mock_proxy = |body: &'static str| async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let _ = socket.read(&mut buf).await;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    });
                }
            });
            (addr, handle)
        };
        let (proxy_a, server_a) = spawn_mock_proxy("proxy-a").await;
        let (proxy_b, server_b) = spawn_mock_proxy("proxy-b").await;

        let rules_a = crate::engine::stream_proxy::SystemProxyRules::from_parts(
            Some(&format!("http://{proxy_a}")),
            None,
            None,
            Some("direct.invalid"),
        );
        let resp_a = server_test_get(&clients, "http://8.8.8.8/player_api.php", &rules_a)
            .await
            .expect("request via proxy A should succeed");
        assert_eq!(resp_a.text().await.unwrap(), "proxy-a");

        // Switch proxy to proxy B on the same ServerTestClients instance.
        let rules_b = crate::engine::stream_proxy::SystemProxyRules::from_parts(
            Some(&format!("http://{proxy_b}")),
            None,
            None,
            Some("direct.invalid"),
        );
        let resp_b = server_test_get(&clients, "http://8.8.8.8/player_api.php", &rules_b)
            .await
            .expect("request via updated proxy B should succeed immediately");
        assert_eq!(resp_b.text().await.unwrap(), "proxy-b");

        // NO_PROXY and scheme-mismatch hops still hit direct PublicOnlyDnsResolver.
        let no_proxy_err =
            server_test_get(&clients, "http://direct.invalid/player_api.php", &rules_b)
                .await
                .expect_err("NO_PROXY hop must resolve directly and fail closed");
        assert!(matches!(
            no_proxy_err,
            crate::engine::stream_proxy::SafeFetchError::Unresolved
        ));
        let https_err =
            server_test_get(&clients, "https://missing.invalid/player_api.php", &rules_b)
                .await
                .expect_err("HTTPS hop without HTTPS_PROXY must resolve directly and fail closed");
        assert!(matches!(
            https_err,
            crate::engine::stream_proxy::SafeFetchError::Unresolved
        ));

        // Removing proxy falls back to direct PublicOnlyDnsResolver immediately.
        let removed_err = server_test_get(
            &clients,
            "http://missing.invalid/player_api.php",
            &direct_rules,
        )
        .await
        .expect_err("removing proxy must fall back to direct client");
        assert!(matches!(
            removed_err,
            crate::engine::stream_proxy::SafeFetchError::Unresolved
        ));

        // Invalid proxy URLs that reqwest::Proxy::all would otherwise silently
        // discard must fail closed (never build an unguarded direct client).
        for bad_proxy in [
            "ftp://127.0.0.1:21",
            "ws://127.0.0.1:8080",
            "socks5://bad^host:1080",
            "socks5:///no-host",
        ] {
            let bad_err = clients
                .client_for_hop(Some(bad_proxy))
                .expect_err("discarded proxy URL must fail closed");
            assert!(matches!(
                bad_err,
                crate::engine::stream_proxy::SafeFetchError::InvalidProxy
            ));
        }

        server_a.abort();
        server_b.abort();
    }

    #[test]
    fn parse_xtream_stream_ids_handles_numbers_strings_icons_and_extra_fields() {
        let json = br#"[
            null,
            123,
            "non-object",
            [],
            {"stream_id": 101, "stream_icon": "https://cdn.example.invalid/101.png", "extra": {"nested": [1, 2, 3]}},
            {"stream_id": 42.0, "stream_icon": ""},
            {"stream_id": "202", "stream_icon": ""},
            {"stream_id": 303, "stream_icon": null},
            {"stream_id": 1, "stream_id": 304, "stream_icon": "https://cdn.example.invalid/304.png"},
            {"stream_id": null, "stream_icon": "https://cdn.example.invalid/skip.png"},
            {"name": "missing id", "stream_icon": "https://cdn.example.invalid/skip2.png"},
            {"stream_id": "404", "stream_icon": "https://cdn.example.invalid/404.png"}
        ]"#;
        let (with_icon, without_icon) =
            super::parse_xtream_stream_ids(json).expect("valid xtream payload");
        assert_eq!(
            with_icon,
            vec!["101".to_string(), "304".to_string(), "404".to_string()]
        );
        assert_eq!(
            without_icon,
            vec!["42.0".to_string(), "202".to_string(), "303".to_string()]
        );
    }
}
