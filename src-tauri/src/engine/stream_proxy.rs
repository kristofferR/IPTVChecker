use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::{CONTENT_TYPE, COOKIE, HeaderValue, LOCATION, RANGE, SET_COOKIE, USER_AGENT};
use sha2::Sha256;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock};
use tauri::Manager;
use url::{Host, Url};

use crate::engine::ffmpeg::{
    GRACEFUL_KILL_TIMEOUT, configure_background_process, graceful_kill, resolve_binary,
    sanitize_ffmpeg_stderr_line,
};
use crate::engine::host::Host as EngineHost;
use crate::state::AppState;

/// Fail fast if upstream's TCP/TLS handshake stalls.
const PROXY_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Total timeout for buffered manifest/segment fetches through the Tauri scheme
/// proxy. These responses are finite and should stay bounded.
const PROXY_BUFFERED_RESPONSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Buffered HLS manifests and segments can legitimately remain idle while an
/// upstream finishes producing the next segment. Keep their per-read timeout
/// aligned with the bounded response timeout.
const PROXY_BUFFERED_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Hard byte cap for buffered scheme-handler responses. Generous enough for
/// any real manifest or VOD segment, but stops a misclassified live stream
/// (e.g. an endless MPEG-TS behind an .m3u8-looking URL) from pushing
/// hundreds of MB into memory within the response timeout window.
const PROXY_BUFFERED_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Per-read inactivity timeout — resets on every successful read, so it does NOT
/// cap total stream duration. Only kills truly dead/stalled connections.
const PROXY_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(6);
/// Slow IPTV servers and ffmpeg probing can legitimately take longer to emit
/// their first media bytes. Steady-state reads still use the shorter timeout.
const PROXY_STARTUP_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Short retry delay for a live MPEG-TS source that drops its upstream socket.
/// The downstream connection stays open while the proxy reconnects, so the
/// browser player can keep its MediaSource and buffered video intact.
const STREAM_RECONNECT_BASE_DELAY: std::time::Duration = std::time::Duration::from_millis(500);
const STREAM_RECONNECT_MAX_DELAY: std::time::Duration = std::time::Duration::from_secs(5);
const MPEG_TS_PACKET_SIZE: usize = 188;
const MPEG_TS_PCR_TICKS_PER_SECOND: u64 = 27_000_000;
const MPEG_TS_PCR_WRAP_TICKS: u64 = (1u64 << 33) * 300;
const STREAM_PACER_MAX_LEAD: std::time::Duration = std::time::Duration::from_secs(90);
/// A reqwest body chunk is small enough that it cannot legitimately span more
/// than a few seconds of broadcast time. Larger PCR steps usually mean the
/// provider switched clocks/PIDs or sent a corrupt timestamp.
const STREAM_PACER_MAX_PCR_STEP: std::time::Duration = std::time::Duration::from_secs(5);
/// Never let a suspect transport clock put the proxy to sleep long enough for
/// the browser's starvation watchdog to fire. Normal pacing delays stay well
/// below this because the proxy sleeps after every body chunk.
const STREAM_PACER_MAX_DELAY: std::time::Duration = std::time::Duration::from_secs(5);
/// Read live providers eagerly into a bounded queue so downstream pacing does
/// not apply TCP backpressure to bursty servers and make them skip TS packets.
const STREAM_PROXY_READ_AHEAD_BYTES: usize = 64 * 1024 * 1024;
const STREAM_PROXY_READ_AHEAD_CHUNKS: usize = 4_096;
const REMUX_PACER_MAX_LEAD: std::time::Duration = std::time::Duration::from_secs(12);
/// ffmpeg reconnects dropped upstream connections itself, and bursty providers
/// can pause for 7-9 seconds, longer once video is re-encoded. Ending the pipe at
/// the direct-stream timeout would kill a healthy remux while the player is still
/// draining up to `REMUX_PACER_MAX_LEAD` of buffered media.
const REMUX_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// Rebuild a monotonic packet clock from each encoded stream's packet
/// durations while preserving known composition offsets (PTS-DTS) for B-frames.
/// Never do arithmetic on AV_NOPTS_VALUE. When an offset is unknown, use the
/// rebuilt decode clock; the TS muxer requires a PTS even on the first packet.
const CONTIGUOUS_VIDEO_TIMESTAMPS: &str = concat!(
    "setts=dts=if(eq(N\\,0)\\,0\\,PREV_OUTDTS+if(gt(PREV_OUTDURATION\\,0)\\,PREV_OUTDURATION\\,if(gt(DURATION\\,0)\\,DURATION\\,1))):pts=if(eq(N\\,0)\\,0\\,PREV_OUTDTS+if(gt(PREV_OUTDURATION\\,0)\\,PREV_OUTDURATION\\,if(gt(DURATION\\,0)\\,DURATION\\,1)))+if(eq(PTS\\,NOPTS)+eq(DTS\\,NOPTS)\\,0\\,PTS-DTS)",
    // Infer missing durations from adjacent source DTS only within the same
    // 0.5-second discontinuity bound used by the demuxer. Keep the last good
    // duration across missing timestamps, backwards jumps, and stream end.
    ":duration=if(gt(DURATION\\,0)\\,DURATION\\,if(eq(DTS\\,NOPTS)+eq(NEXT_DTS\\,NOPTS)\\,PREV_OUTDURATION\\,if(gt(NEXT_DTS-DTS\\,0)*lte((NEXT_DTS-DTS)*TB\\,0.5)\\,NEXT_DTS-DTS\\,PREV_OUTDURATION)))",
);
const CONTIGUOUS_AUDIO_TIMESTAMPS: &str = "setts=ts=if(eq(N\\,0)\\,0\\,PREV_OUTDTS+if(gt(PREV_OUTDURATION\\,0)\\,PREV_OUTDURATION\\,if(gt(DURATION\\,0)\\,DURATION\\,1)))";

/// Base64url-encode an original stream URL for the proxy scheme.
pub fn encode_proxy_url(original: &str) -> String {
    URL_SAFE_NO_PAD.encode(original.as_bytes())
}

/// Decode a proxy path back to the original stream URL.
pub fn decode_proxy_url(encoded: &str) -> Option<String> {
    let bytes = URL_SAFE_NO_PAD.decode(encoded).ok()?;
    String::from_utf8(bytes).ok()
}

/// Per-launch secret for `/stream` URLs the app builds itself. Any local
/// process can reach the proxy port, so only requests carrying it may target
/// a private or local host, such as an IPTV server on the user's LAN.
static STREAM_KEY: LazyLock<String> = LazyLock::new(crate::engine::cast_proxy::generate_token);

// Private manifests may authorize classified private hosts, but cannot mint
// the proxy-origin grants reserved for URLs explicitly selected by the app.
static PRIVATE_MANIFEST_KEY: LazyLock<String> =
    LazyLock::new(crate::engine::cast_proxy::generate_token);

/// A proxied provider explicitly selected by the app may resolve only at the
/// proxy. Its manifests receive access to that origin on that exact route,
/// never the app key that can authorize unrelated private hosts.
struct ProxyOriginGrant {
    origin: url::Origin,
    proxy: String,
    local_private: bool,
}

impl ProxyOriginGrant {
    fn for_request(
        url: &str,
        key: Option<&str>,
        rules: &SystemProxyRules,
    ) -> Result<Option<Self>, SafeFetchError> {
        let Some(key) = key else { return Ok(None) };
        let parsed = validate_url_scheme_and_literal(url, true)?;
        let Some(proxy) = rules.proxy_for(&parsed)? else {
            return Ok(None);
        };
        let mut grant = Self {
            origin: parsed.origin(),
            proxy: proxy.to_string(),
            local_private: false,
        };
        let valid = key == STREAM_KEY.as_str()
            || key.strip_prefix("proxy-").is_some_and(|encoded| {
                let Some((permission, tag)) = encoded.split_once('-') else {
                    return false;
                };
                grant.local_private = match permission {
                    "0" => false,
                    "1" => true,
                    _ => return false,
                };
                URL_SAFE_NO_PAD
                    .decode(tag)
                    .is_ok_and(|tag| grant.mac().verify_slice(&tag).is_ok())
            });
        Ok(valid.then_some(grant))
    }

    fn mac(&self) -> Hmac<Sha256> {
        let mut mac = Hmac::<Sha256>::new_from_slice(STREAM_KEY.as_bytes())
            .expect("HMAC accepts any key length");
        let origin = self.origin.ascii_serialization();
        mac.update(b"stream-proxy-origin-v2");
        mac.update(&[u8::from(self.local_private)]);
        mac.update(&(origin.len() as u64).to_be_bytes());
        mac.update(origin.as_bytes());
        mac.update(self.proxy.as_bytes());
        mac
    }

    fn key(&self) -> String {
        format!(
            "proxy-{}-{}",
            u8::from(self.local_private),
            URL_SAFE_NO_PAD.encode(self.mac().finalize().into_bytes())
        )
    }

    fn resolves_destination(&self) -> bool {
        !uses_local_socks_dns(&self.proxy)
    }

    fn permits(&self, url: &Url, proxy: Option<&str>) -> bool {
        url.origin() == self.origin && proxy == Some(self.proxy.as_str())
    }
}

/// The streaming proxy's port and key, for building `/stream` URLs.
#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub struct StreamingProxy {
    pub port: u16,
    pub key: &'static str,
}

pub fn streaming_proxy(port: u16) -> StreamingProxy {
    StreamingProxy {
        port,
        key: streaming_proxy_key(),
    }
}

/// Prefix for `streamproxy://localhost/<key>/<url>` and `/stream?key=` URLs.
pub fn streaming_proxy_key() -> &'static str {
    STREAM_KEY.as_str()
}

pub fn build_streaming_proxy_url(port: u16, original: &str) -> String {
    let encoded: String = url::form_urlencoded::byte_serialize(original.as_bytes()).collect();
    format!(
        "http://127.0.0.1:{port}/stream?key={}&url={encoded}",
        *STREAM_KEY
    )
}

/// A screenshot owns its proxy connection. Joining it closes the upstream even
/// when the provider has stopped sending bytes and ffmpeg has already exited.
pub struct CaptureProxy {
    pub url: String,
    task: tokio::task::JoinHandle<()>,
}

impl CaptureProxy {
    pub async fn close(mut self) {
        self.task.abort();
        let _ = (&mut self.task).await;
    }
}

impl Drop for CaptureProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn start_capture_proxy(
    host: &dyn EngineHost,
    upstream: &str,
) -> std::io::Result<CaptureProxy> {
    use futures::StreamExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = build_streaming_proxy_url(listener.local_addr()?.port(), upstream);
    let upstream = upstream.to_owned();
    let (user_agent, accept_invalid_certs) = {
        let settings = host.app_state().settings.lock().await;
        (settings.user_agent.clone(), settings.accept_invalid_certs)
    };
    let task = tokio::spawn(async move {
        // No detached reader or per-connection tasks: dropping this task drops
        // every request/body it owns.
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let Ok(Some(head)) =
                crate::engine::proxy_common::read_http_request_head(&mut socket, 8192).await
            else {
                continue;
            };
            let request = parse_stream_request(&String::from_utf8_lossy(&head), &STREAM_KEY);
            if !request.is_some_and(|request| request.trusted && request.url == upstream) {
                let _ = socket
                    .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    .await;
                continue;
            }
            let (mut incoming, mut outgoing) = socket.split();
            let forward = async {
                let response = async {
                    let rules = SystemProxyRules::from_system();
                    let (allow_private, grant) =
                        classify_proxy_request(&upstream, Some(STREAM_KEY.as_str()), &rules, false)
                            .await?;
                    let mut clients =
                        SessionProxyClients::new(accept_invalid_certs, allow_private)?;
                    fetch_with_hop_validation_scoped(
                        &upstream,
                        allow_private,
                        &rules,
                        grant.as_ref(),
                        true,
                        |target, proxy, destination| {
                            Ok(clients
                                .client_for(proxy, destination)?
                                .get(target)
                                .header(USER_AGENT, &user_agent))
                        },
                    )
                    .await
                }
                .await;
                let Ok(response) = response else {
                    let _ = outgoing
                        .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                        .await;
                    return;
                };
                let content_type = response
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("application/octet-stream");
                let header = format!(
                    "HTTP/1.1 {}\r\nContent-Type: {content_type}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                    response.status()
                );
                if outgoing.write_all(header.as_bytes()).await.is_err() {
                    return;
                }
                let mut body = response.bytes_stream();
                while let Some(Ok(chunk)) = body.next().await {
                    if chunk.is_empty() {
                        continue;
                    }
                    if outgoing
                        .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                        .await
                        .is_err()
                        || outgoing.write_all(&chunk).await.is_err()
                        || outgoing.write_all(b"\r\n").await.is_err()
                    {
                        return;
                    }
                }
                let _ = finish_chunked_stream(&mut outgoing).await;
            };
            // A probe/retry may close this socket before the upstream emits
            // anything else. Free that connection before accepting its retry.
            let mut byte = [0u8; 1];
            tokio::select! {
                _ = incoming.read(&mut byte) => {},
                _ = forward => {},
            }
        }
    });
    Ok(CaptureProxy { url, task })
}

struct StreamingProxyAliveGuard {
    state: Arc<AppState>,
    port: u16,
}

impl Drop for StreamingProxyAliveGuard {
    fn drop(&mut self) {
        // Only clear the published port when this listener still owns it,
        // so a restarted listener's port can never be clobbered on old task drop.
        let _ = self.state.streaming_proxy_port.compare_exchange(
            self.port,
            0,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }
}

fn streaming_proxy_port_if_alive(state: &AppState) -> Option<u16> {
    let port = state.streaming_proxy_port.load(Ordering::Acquire);
    (port > 0).then_some(port)
}

pub async fn ensure_streaming_proxy_port(host: &dyn EngineHost) -> u16 {
    let state = host.app_state();
    if let Some(port) = streaming_proxy_port_if_alive(state) {
        return port;
    }

    let _guard = state.streaming_proxy_start_lock.lock().await;
    if let Some(port) = streaming_proxy_port_if_alive(state) {
        return port;
    }

    match start_streaming_proxy(host.share()).await {
        Ok(port) => {
            log::info!(
                "[StreamProxy] Lazily started localhost streaming proxy on port {}",
                port
            );
            port
        }
        Err(error) => {
            log::warn!(
                "[StreamProxy] Failed to start localhost streaming proxy: {}",
                error
            );
            0
        }
    }
}

fn is_m3u8_response(content_type: &str, url: &str) -> bool {
    crate::engine::proxy_common::is_m3u8_response(content_type, url)
}

/// Header telling the player what a rejected manifest request really served.
const STREAM_KIND_HEADER: &str = "x-iptv-stream-kind";

/// True when a request for a playlist URL was answered with raw media (some
/// panels redirect timeshift `.m3u8` URLs straight to a `.ts` stream). Buffering
/// that body would only stall hls.js until the size cap; the player has an
/// MPEG-TS route for it instead.
fn manifest_request_served_media(requested_url: &str, content_type: &str, final_url: &str) -> bool {
    if !is_m3u8_response("", requested_url) || is_m3u8_response(content_type, final_url) {
        return false;
    }
    let ct = content_type.to_lowercase();
    if ct.starts_with("video/") || ct.starts_with("audio/") {
        return true;
    }
    url::Url::parse(final_url)
        .map(|parsed| {
            let path = parsed.path().to_lowercase();
            [".ts", ".m2ts", ".mp4", ".mkv"]
                .iter()
                .any(|ext| path.ends_with(ext))
        })
        .unwrap_or(false)
}

/// Rewrite URIs in an HLS manifest so they go through the stream proxy.
/// `key` passes private-host access on to the manifest's URIs; give it only
/// for a manifest that came from a private host itself.
#[cfg(test)]
fn rewrite_m3u8_manifest(body: &str, base_url: &str, key: Option<&str>) -> String {
    rewrite_m3u8_manifest_scoped(body, base_url, key, None)
}

fn rewrite_m3u8_manifest_scoped(
    body: &str,
    base_url: &str,
    key: Option<&str>,
    key_origin: Option<&url::Origin>,
) -> String {
    let prefix = key.map(|key| format!("{key}/")).unwrap_or_default();
    crate::engine::proxy_common::rewrite_hls_manifest(body, base_url, &|resolved| {
        let prefix = if key_origin.is_none_or(|origin| resolved.origin() == *origin) {
            prefix.as_str()
        } else {
            ""
        };
        Some(format!(
            "streamproxy://localhost/{prefix}{}",
            encode_proxy_url(resolved.as_str())
        ))
    })
}

/// Redact query parameters and userinfo from a URL for safe logging.
pub(crate) fn redact_url(url: &str) -> String {
    match Url::parse(url) {
        Ok(mut parsed) => {
            if parsed.query().is_some() {
                parsed.set_query(Some("***"));
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                let _ = parsed.set_username("***");
                let _ = parsed.set_password(None);
            }
            // Xtream credentials live in path segments rather than URL userinfo:
            // /live/{username}/{password}/{stream-id}.ts and
            // /timeshift/{username}/{password}/{duration}/{start}/{stream-id}.ts.
            // Providers may also serve these paths below a prefix.
            let credential_start = parsed.path_segments().and_then(|segments| {
                let segments: Vec<&str> = segments.collect();
                segments
                    .iter()
                    .enumerate()
                    .find_map(|(index, segment)| {
                        let remaining = segments.len() - index;
                        let is_vod_or_live = (segment.eq_ignore_ascii_case("live")
                            || segment.eq_ignore_ascii_case("movie")
                            || segment.eq_ignore_ascii_case("series"))
                            && remaining >= 4;
                        let is_timeshift =
                            segment.eq_ignore_ascii_case("timeshift") && remaining >= 6;
                        (is_vod_or_live || is_timeshift).then_some(index + 1)
                    })
                    .or_else(|| {
                        (segments.len() == 3
                            && segments[2].split('.').next().is_some_and(|id| {
                                !id.is_empty() && id.chars().all(|c| c.is_ascii_digit())
                            }))
                        .then_some(0)
                    })
            });
            if let Some(start) = credential_start {
                let redacted_segments: Vec<String> = parsed
                    .path_segments()
                    .map(|segments| {
                        segments
                            .enumerate()
                            .map(|(index, segment)| {
                                if index == start || index == start + 1 {
                                    "***".to_string()
                                } else {
                                    segment.to_string()
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if let Ok(mut path) = parsed.path_segments_mut() {
                    path.clear().extend(redacted_segments);
                }
            }
            parsed.to_string()
        }
        Err(_) => "invalid-url".to_string(),
    }
}

fn reqwest_error_kind(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else if err.is_connect() {
        "connect"
    } else if err.is_body() {
        "body"
    } else if err.is_request() {
        "request"
    } else {
        "other"
    }
}

fn is_blocked_ipv4(ip: std::net::Ipv4Addr) -> bool {
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
}

fn is_blocked_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_blocked_ipv4(v4),
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ipv4(mapped);
            }

            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_multicast()
        }
    }
}

const BLOCKED_DNS_ERROR_MARKER: &str = "blocked private or local network address";
const UNRESOLVED_DNS_ERROR_MARKER: &str = "upstream host DNS lookup failed";

#[derive(Debug, thiserror::Error)]
#[error("{}", BLOCKED_DNS_ERROR_MARKER)]
struct BlockedPrivateAddressError;

#[derive(Debug, thiserror::Error)]
#[error("{marker}: {0}", marker = UNRESOLVED_DNS_ERROR_MARKER)]
struct UnresolvedHostError(String);

/// Connect-time SSRF DNS resolver for public upstream fetches.
///
/// Validates every resolved IP right before hyper dials it, closing the
/// check-then-connect DNS rebinding window while avoiding redundant DNS lookups.
#[derive(Clone, Default)]
pub(crate) struct PublicOnlyDnsResolver;

struct SystemDnsResolver;

impl reqwest::dns::Resolve for SystemDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((name.as_str(), 0))
                .await
                .map_err(|err| {
                    Box::new(UnresolvedHostError(err.to_string()))
                        as Box<dyn std::error::Error + Send + Sync>
                })?;
            Ok(Box::new(addrs.collect::<Vec<_>>().into_iter()) as reqwest::dns::Addrs)
        })
    }
}

struct GuardedDnsResolver(Arc<dyn reqwest::dns::Resolve>);

fn uses_local_socks_dns(proxy: &str) -> bool {
    proxy.starts_with("socks4://") || proxy.starts_with("socks5://")
}

/// Pin the destination, not the SOCKS endpoint. Keep the pin in the client
/// cache key so concurrent requests cannot change another request's DNS answer.
#[derive(Clone, Debug, PartialEq, Eq)]
struct SocksDestination {
    host: String,
    address: std::net::SocketAddr,
}

impl reqwest::dns::Resolve for SocksDestination {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        if name.as_str() == self.host {
            let address = self.address;
            Box::pin(async move { Ok(Box::new(std::iter::once(address)) as reqwest::dns::Addrs) })
        } else {
            reqwest::dns::Resolve::resolve(&SystemDnsResolver, name)
        }
    }
}

async fn socks_destination(
    url: &Url,
    private: Option<bool>,
) -> Result<SocksDestination, SafeFetchError> {
    let host = url.host_str().ok_or(SafeFetchError::Blocked)?;
    let addresses: Vec<_> =
        tokio::net::lookup_host((host.trim_start_matches('[').trim_end_matches(']'), 0))
            .await
            .map_err(|_| SafeFetchError::Unresolved)?
            .collect();
    select_socks_destination(host, addresses, private)
}

fn select_socks_destination(
    host: &str,
    addresses: Vec<std::net::SocketAddr>,
    private: Option<bool>,
) -> Result<SocksDestination, SafeFetchError> {
    if addresses.is_empty() {
        return Err(SafeFetchError::Unresolved);
    }
    // A private grant must never be delivered by a public destination after a
    // DNS rebind. Conversely, public grants cannot gain private access.
    if private == Some(false) && addresses.iter().any(|addr| is_blocked_ip(addr.ip())) {
        return Err(SafeFetchError::Blocked);
    }
    let address = addresses
        .into_iter()
        .find(|addr| private.is_none_or(|private| is_blocked_ip(addr.ip()) == private))
        .ok_or(SafeFetchError::Blocked)?;
    Ok(SocksDestination {
        host: host.to_string(),
        address,
    })
}

#[derive(Clone, PartialEq, Eq)]
struct ProxyClientRoute {
    proxy: String,
    destination: Option<SocksDestination>,
}

impl ProxyClientRoute {
    fn new(proxy: &str, destination: Option<&SocksDestination>) -> Self {
        Self {
            proxy: proxy.to_string(),
            destination: destination.cloned(),
        }
    }
}

impl reqwest::dns::Resolve for PublicOnlyDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        GuardedDnsResolver(Arc::new(SystemDnsResolver)).resolve(name)
    }
}

impl reqwest::dns::Resolve for GuardedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let resolver = Arc::clone(&self.0);
        Box::pin(async move {
            if name.as_str().eq_ignore_ascii_case("localhost") {
                return Err(Box::new(BlockedPrivateAddressError)
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: Vec<_> = resolver.resolve(name).await?.collect();
            if addrs.is_empty() {
                return Err(
                    Box::new(UnresolvedHostError("no addresses returned".to_string()))
                        as Box<dyn std::error::Error + Send + Sync>,
                );
            }
            if addrs.iter().any(|addr| is_blocked_ip(addr.ip())) {
                return Err(Box::new(BlockedPrivateAddressError)
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn classify_reqwest_dns_error(err: reqwest::Error) -> SafeFetchError {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&err);
    while let Some(current) = source {
        if current.is::<BlockedPrivateAddressError>() {
            return SafeFetchError::Blocked;
        }
        if current.is::<UnresolvedHostError>() {
            return SafeFetchError::Unresolved;
        }
        let msg = current.to_string();
        if msg.contains(BLOCKED_DNS_ERROR_MARKER) {
            return SafeFetchError::Blocked;
        }
        if msg.contains(UNRESOLVED_DNS_ERROR_MARKER) {
            return SafeFetchError::Unresolved;
        }
        source = current.source();
    }
    SafeFetchError::Request(err)
}

/// Synchronously validate scheme, `localhost`, and private IP literals.
/// Domain-name IP checks happen either at connect time (via
/// [`PublicOnlyDnsResolver`]) or via [`check_upstream_url`].
fn validate_url_scheme_and_literal(url: &str, allow_private: bool) -> Result<Url, SafeFetchError> {
    let parsed = Url::parse(url).map_err(|_| SafeFetchError::Blocked)?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(SafeFetchError::Blocked);
    }

    let host = parsed.host().ok_or(SafeFetchError::Blocked)?;
    if allow_private {
        return Ok(parsed);
    }

    let allowed = match host {
        Host::Domain(domain) => !domain.eq_ignore_ascii_case("localhost"),
        Host::Ipv4(ip) => !is_blocked_ip(std::net::IpAddr::V4(ip)),
        Host::Ipv6(ip) => !is_blocked_ip(std::net::IpAddr::V6(ip)),
    };
    if allowed {
        Ok(parsed)
    } else {
        Err(SafeFetchError::Blocked)
    }
}

/// Reject non-HTTP URLs and, unless `allow_private`, URLs targeting
/// localhost, private networks, or metadata endpoints. A host that doesn't
/// resolve is refused too, as `Unresolved`, since its target can't be checked.
async fn check_upstream_url(url: &str, allow_private: bool) -> Result<(), SafeFetchError> {
    let parsed = validate_url_scheme_and_literal(url, allow_private)?;
    if allow_private {
        return Ok(());
    }

    if let Some(Host::Domain(domain)) = parsed.host() {
        let port = parsed.port_or_known_default().unwrap_or(80);
        let mut resolved_ips = tokio::net::lookup_host((domain, port))
            .await
            .map_err(|_| SafeFetchError::Unresolved)?;
        let Some(first) = resolved_ips.next() else {
            return Err(SafeFetchError::Unresolved);
        };
        if is_blocked_ip(first.ip()) || !resolved_ips.all(|addr| !is_blocked_ip(addr.ip())) {
            return Err(SafeFetchError::Blocked);
        }
    }
    Ok(())
}

/// Validate the initial URL and resolve whether `allow_private` applies in one
/// pass (at most one DNS lookup). Returns `Ok(allow_private)` when hop 0 is
/// permitted, or `Err(SafeFetchError)` if blocked/unresolved.
async fn classify_initial_upstream_url(url: &str, trusted: bool) -> Result<bool, SafeFetchError> {
    let parsed = Url::parse(url).map_err(|_| SafeFetchError::Blocked)?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(SafeFetchError::Blocked);
    }

    let host = parsed.host().ok_or(SafeFetchError::Blocked)?;
    let is_public = match host {
        Host::Domain(domain) => {
            if domain.eq_ignore_ascii_case("localhost") {
                false
            } else {
                let port = parsed.port_or_known_default().unwrap_or(80);
                let mut resolved_ips = tokio::net::lookup_host((domain, port))
                    .await
                    .map_err(|_| SafeFetchError::Unresolved)?;
                let Some(first) = resolved_ips.next() else {
                    return Err(SafeFetchError::Unresolved);
                };
                !is_blocked_ip(first.ip()) && resolved_ips.all(|addr| !is_blocked_ip(addr.ip()))
            }
        }
        Host::Ipv4(ip) => !is_blocked_ip(std::net::IpAddr::V4(ip)),
        Host::Ipv6(ip) => !is_blocked_ip(std::net::IpAddr::V6(ip)),
    };

    if is_public {
        Ok(false)
    } else if trusted {
        Ok(true)
    } else {
        Err(SafeFetchError::Blocked)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NoProxyEntry {
    Wildcard,
    /// Windows' `<local>`: hostnames without a dot, such as `panel`.
    LocalNames,
    Ip(std::net::IpAddr),
    Ipv4Net(u32, u32),
    Ipv6Net(u128, u128),
    Domain(String),
}

impl NoProxyEntry {
    fn parse(raw: &str) -> Option<Self> {
        let entry = raw.trim();
        if entry.is_empty() {
            return None;
        }
        if entry == "*" {
            return Some(Self::Wildcard);
        }
        if entry.eq_ignore_ascii_case("<local>") {
            return Some(Self::LocalNames);
        }
        if let Some((ip_part, prefix_part)) = entry.split_once('/') {
            let ip_clean = ip_part.trim_start_matches('[').trim_end_matches(']');
            if let (Ok(addr), Ok(prefix)) = (
                ip_clean.parse::<std::net::IpAddr>(),
                prefix_part.trim().parse::<u32>(),
            ) {
                return match addr {
                    std::net::IpAddr::V4(v4) if prefix <= 32 => {
                        let mask = if prefix == 0 {
                            0
                        } else {
                            !0u32 << (32 - prefix)
                        };
                        Some(Self::Ipv4Net(u32::from(v4) & mask, mask))
                    }
                    std::net::IpAddr::V6(v6) if prefix <= 128 => {
                        let mask = if prefix == 0 {
                            0
                        } else {
                            !0u128 << (128 - prefix)
                        };
                        Some(Self::Ipv6Net(u128::from(v6) & mask, mask))
                    }
                    _ => None,
                };
            }
        }
        let unbracketed = entry.trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = unbracketed.parse::<std::net::IpAddr>() {
            return Some(Self::Ip(ip));
        }
        Some(Self::Domain(entry.to_string()))
    }

    fn matches_ip(&self, ip: std::net::IpAddr) -> bool {
        match (self, ip) {
            (Self::Ip(entry), addr) => *entry == addr,
            (Self::Ipv4Net(net, mask), std::net::IpAddr::V4(v4)) => (u32::from(v4) & *mask) == *net,
            (Self::Ipv6Net(net, mask), std::net::IpAddr::V6(v6)) => {
                (u128::from(v6) & *mask) == *net
            }
            _ => false,
        }
    }

    fn matches_domain(&self, host: &str) -> bool {
        match self {
            Self::Wildcard => true,
            Self::LocalNames => !host.contains('.'),
            Self::Domain(entry) => {
                if entry.eq_ignore_ascii_case(host)
                    || entry
                        .strip_prefix('.')
                        .is_some_and(|stripped| stripped.eq_ignore_ascii_case(host))
                {
                    return true;
                }
                let host_len = host.len();
                let entry_len = entry.len();
                if host_len <= entry_len {
                    return false;
                }
                let suffix = &host[host_len - entry_len..];
                if !suffix.eq_ignore_ascii_case(entry) {
                    return false;
                }
                entry.starts_with('.') || host.as_bytes()[host_len - entry_len - 1] == b'.'
            }
            _ => false,
        }
    }
}

const MAX_CACHED_EXPLICIT_PROXY_CLIENTS: usize = 8;

/// Validates `raw` against the exact URL and `http::Uri` rules used by
/// `reqwest::Proxy::all` + `hyper_util::client::proxy::matcher::parse_env_uri`,
/// returning the canonical wire URL string guaranteed to install a proxy
/// intercept (never silently discarded into an unguarded direct connection).
pub(crate) fn validate_explicit_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Check the supplied authority before URL normalization can repair a
    // malformed scheme separator such as `http:///proxy.example`.
    let (_, after_scheme) = trimmed.split_once(':')?;
    let rest = after_scheme.strip_prefix("//")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || trimmed.contains('\\') || trimmed.chars().any(char::is_control) {
        return None;
    }
    // Normalize IDNs and Unicode credentials before validating the wire URI.
    let mut parsed = Url::parse(trimmed).ok()?;
    let scheme = parsed.scheme();
    if !matches!(
        scheme,
        "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h"
    ) {
        return None;
    }
    if parsed.host().is_none() || parsed.host_str().is_none_or(str::is_empty) {
        return None;
    }
    // Mirror `reqwest::IntoProxy`: default SOCKS port to 1080 so
    // `String::from(parsed)` matches what `reqwest::Proxy::all` passes to
    // `hyper_util::Matcher::builder().all(...)`.
    if parsed.port().is_none() && matches!(scheme, "socks4" | "socks4a" | "socks5" | "socks5h") {
        parsed.set_port(Some(1080)).ok()?;
    }
    let wire = String::from(parsed);

    // Mirror `hyper_util::client::proxy::matcher::parse_env_uri` verbatim so
    // `reqwest::Proxy::all(&wire)` cannot silently discard the intercept.
    let uri = wire.parse::<tauri::http::Uri>().ok()?;
    let uri_scheme = uri.scheme()?;
    if !matches!(
        uri_scheme.as_str(),
        "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h"
    ) {
        return None;
    }
    let authority = uri.authority()?;
    let host_port = match authority.as_str().split_once('@') {
        Some((_, host_port)) => host_port,
        None => authority.as_str(),
    };
    if host_port.is_empty() {
        return None;
    }
    let dst = tauri::http::Uri::builder()
        .scheme(uri_scheme.clone())
        .authority(host_port)
        .path_and_query("/")
        .build()
        .ok()?;
    dst.authority()?;
    Some(wire)
}

/// Build a `reqwest::Proxy::all` only after proving the URL will not be
/// silently discarded by `reqwest`/`hyper-util`; fails closed with
/// [`SafeFetchError::InvalidProxy`] otherwise.
pub(crate) fn build_validated_reqwest_proxy(
    proxy_url: &str,
) -> Result<reqwest::Proxy, SafeFetchError> {
    let canonical = validate_explicit_proxy_url(proxy_url).ok_or(SafeFetchError::InvalidProxy)?;
    reqwest::Proxy::all(&canonical).map_err(SafeFetchError::Request)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ConfiguredProxy {
    Valid(String),
    Invalid(String),
}

fn parse_configured_proxy(raw: Option<&str>) -> Option<ConfiguredProxy> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = if trimmed.contains("://") {
        validate_explicit_proxy_url(trimmed)
    } else if !trimmed.contains(['/', '?', '#', '\\']) && !trimmed.chars().any(char::is_control) {
        validate_explicit_proxy_url(&format!("http://{trimmed}"))
    } else {
        None
    };
    Some(match normalized {
        Some(url) => ConfiguredProxy::Valid(url),
        None => ConfiguredProxy::Invalid(trimmed.to_string()),
    })
}

fn first_env_var(keys: &[&str]) -> String {
    for key in keys {
        if let Ok(val) = std::env::var(key) {
            return val;
        }
    }
    String::new()
}

#[cfg(any(target_os = "windows", test))]
fn ipv4_wildcard_to_cidr(value: &str) -> Option<String> {
    let parts: Vec<&str> = value.split('.').collect();
    let wildcard = parts.iter().position(|part| *part == "*")?;
    if wildcard == 0 || wildcard > 3 || parts[wildcard..].iter().any(|part| *part != "*") {
        return None;
    }
    let mut octets = [0u8; 4];
    for (index, part) in parts[..wildcard].iter().enumerate() {
        octets[index] = part.parse().ok()?;
    }
    Some(format!(
        "{}.{}.{}.{}/{}",
        octets[0],
        octets[1],
        octets[2],
        octets[3],
        wildcard * 8
    ))
}

#[cfg(any(target_os = "windows", test))]
fn normalize_windows_proxy_override(value: &str) -> String {
    value
        .split(';')
        .map(|entry| {
            let entry = entry.trim();
            ipv4_wildcard_to_cidr(entry).unwrap_or_else(|| entry.to_string())
        })
        .collect::<Vec<_>>()
        .join(",")
        .replace("*.", "")
}

#[cfg(target_os = "macos")]
fn merge_macos_system_proxies(http: &mut String, https: &mut String) {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "SystemConfiguration", kind = "framework")]
    unsafe extern "C" {
        static kSCPropNetProxiesHTTPEnable: CFStringRef;
        static kSCPropNetProxiesHTTPProxy: CFStringRef;
        static kSCPropNetProxiesHTTPPort: CFStringRef;
        static kSCPropNetProxiesHTTPSEnable: CFStringRef;
        static kSCPropNetProxiesHTTPSProxy: CFStringRef;
        static kSCPropNetProxiesHTTPSPort: CFStringRef;
        fn SCDynamicStoreCopyProxies(store: *const std::ffi::c_void) -> CFDictionaryRef;
    }

    let dict_ref = unsafe { SCDynamicStoreCopyProxies(std::ptr::null()) };
    if dict_ref.is_null() {
        return;
    }
    let proxies_map: CFDictionary<CFString, CFType> =
        unsafe { CFDictionary::wrap_under_create_rule(dict_ref) };

    let extract =
        |enable_key: CFStringRef, host_key: CFStringRef, port_key: CFStringRef| -> Option<String> {
            let enabled = proxies_map
                .find(enable_key)
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|flag| flag.to_i32())
                .unwrap_or(0)
                == 1;
            if !enabled {
                return None;
            }
            let host = proxies_map
                .find(host_key)
                .and_then(|value| value.downcast::<CFString>())
                .map(|s| s.to_string())?;
            let port = proxies_map
                .find(port_key)
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|n| n.to_i32());
            Some(match port {
                Some(port) => format!("{host}:{port}"),
                None => host,
            })
        };

    if http.is_empty()
        && let Some(val) = unsafe {
            extract(
                kSCPropNetProxiesHTTPEnable,
                kSCPropNetProxiesHTTPProxy,
                kSCPropNetProxiesHTTPPort,
            )
        }
    {
        *http = val;
    }
    if https.is_empty()
        && let Some(val) = unsafe {
            extract(
                kSCPropNetProxiesHTTPSEnable,
                kSCPropNetProxiesHTTPSProxy,
                kSCPropNetProxiesHTTPSPort,
            )
        }
    {
        *https = val;
    }
}

#[cfg(any(target_os = "windows", test))]
fn apply_windows_proxy_server(raw: &str, http: &mut String, https: &mut String) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    if trimmed.contains('=') {
        for entry in trimmed.split(';') {
            let entry = entry.trim();
            if let Some((scheme, target)) = entry.split_once('=') {
                let target = target.trim();
                if target.is_empty() {
                    continue;
                }
                if scheme.trim().eq_ignore_ascii_case("http") && http.is_empty() {
                    *http = target.to_string();
                } else if scheme.trim().eq_ignore_ascii_case("https") && https.is_empty() {
                    *https = target.to_string();
                }
            }
        }
    } else {
        if http.is_empty() {
            *http = trimmed.to_string();
        }
        if https.is_empty() {
            *https = trimmed.to_string();
        }
    }
}

#[cfg(target_os = "windows")]
fn merge_windows_system_proxies(http: &mut String, https: &mut String, no_proxy: &mut String) {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let Ok(settings) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
    else {
        return;
    };
    if settings.get_value::<u32, _>("ProxyEnable").unwrap_or(0) == 0 {
        return;
    }
    if let Ok(val) = settings.get_value::<String, _>("ProxyServer") {
        apply_windows_proxy_server(&val, http, https);
    }
    if no_proxy.is_empty()
        && let Ok(val) = settings.get_value::<String, _>("ProxyOverride")
    {
        *no_proxy = normalize_windows_proxy_override(&val);
    }
}

/// Single authoritative proxy matcher across env vars
/// (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`) and native
/// macOS/Windows system proxy settings.
///
/// Every HTTP client disables reqwest's own implicit proxy matcher via
/// `.no_proxy()`. For each hop, [`Self::proxy_for`] returns:
/// - `Ok(None)`: routed through a cached `.no_proxy()` + `PublicOnlyDnsResolver`
///   direct client (1 DNS lookup, zero DNS-rebinding gap, fails closed),
/// - `Ok(Some(proxy_url))`: destination explicitly validated via
///   `check_upstream_url` and routed through a bounded-cache `.no_proxy()` +
///   explicit `Proxy::all(proxy_url)` client, or
/// - `Err(SafeFetchError::InvalidProxy)`: a non-empty proxy setting matched this
///   hop's scheme (and was not bypassed by `NO_PROXY`) but failed validation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SystemProxyRules {
    http: Option<ConfiguredProxy>,
    https: Option<ConfiguredProxy>,
    no_proxy: Vec<NoProxyEntry>,
}

impl SystemProxyRules {
    pub(crate) fn from_parts(
        http: Option<&str>,
        https: Option<&str>,
        all: Option<&str>,
        no_proxy: Option<&str>,
    ) -> Self {
        let all_proxy = parse_configured_proxy(all);
        let http_proxy = parse_configured_proxy(http).or_else(|| all_proxy.clone());
        let https_proxy = parse_configured_proxy(https).or(all_proxy);
        let entries = no_proxy
            .map(|raw| raw.split(',').filter_map(NoProxyEntry::parse).collect())
            .unwrap_or_default();
        Self {
            http: http_proxy,
            https: https_proxy,
            no_proxy: entries,
        }
    }

    pub(crate) fn from_system() -> Self {
        // Match hyper-util CGI guard (`REQUEST_METHOD` disables env/system proxies).
        if std::env::var_os("REQUEST_METHOD").is_some() {
            return Self::default();
        }
        let all = first_env_var(&["ALL_PROXY", "all_proxy"]);
        #[allow(unused_mut)]
        let mut http = first_env_var(&["HTTP_PROXY", "http_proxy"]);
        #[allow(unused_mut)]
        let mut https = first_env_var(&["HTTPS_PROXY", "https_proxy"]);
        #[allow(unused_mut)]
        let mut no_proxy = first_env_var(&["NO_PROXY", "no_proxy"]);

        #[cfg(target_os = "macos")]
        merge_macos_system_proxies(&mut http, &mut https);

        #[cfg(target_os = "windows")]
        merge_windows_system_proxies(&mut http, &mut https, &mut no_proxy);

        Self::from_parts(Some(&http), Some(&https), Some(&all), Some(&no_proxy))
    }

    #[cfg(test)]
    pub(crate) fn has_any_proxy(&self) -> bool {
        self.http.is_some() || self.https.is_some()
    }

    /// Returns the exact proxy URL for `url`, `Ok(None)` when the hop must
    /// connect directly (no proxy configured for scheme, or matched by
    /// `NO_PROXY`), or `Err(SafeFetchError::InvalidProxy)` when the matching
    /// configured proxy setting is invalid.
    pub(crate) fn proxy_for(&self, url: &Url) -> Result<Option<&str>, SafeFetchError> {
        let configured = match url.scheme() {
            "http" => self.http.as_ref(),
            "https" => self.https.as_ref(),
            _ => None,
        };
        let Some(configured) = configured else {
            return Ok(None);
        };
        let Some(host) = url.host_str() else {
            return Ok(None);
        };
        let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
        let bypassed = if let Ok(ip) = unbracketed.parse::<std::net::IpAddr>() {
            self.no_proxy.iter().any(|entry| entry.matches_ip(ip))
        } else {
            self.no_proxy
                .iter()
                .any(|entry| entry.matches_domain(unbracketed))
        };
        if bypassed {
            return Ok(None);
        }
        match configured {
            ConfiguredProxy::Valid(proxy_url) => Ok(Some(proxy_url.as_str())),
            ConfiguredProxy::Invalid(_) => Err(SafeFetchError::InvalidProxy),
        }
    }
}

/// Cached direct + bounded explicit-proxy clients sharing one cookie jar for
/// `handle_proxy_request`.
pub struct CachedProxyClients {
    jar: Arc<Jar>,
    direct: reqwest::Client,
    explicit_proxies: Vec<(ProxyClientRoute, reqwest::Client)>,
}

/// Cached cookie-less streaming clients for non-reconnecting `/stream`
/// requests: direct clients keyed by `(accept_invalid_certs, allow_private)`
/// plus a bounded explicit-proxy cache keyed by
/// `(accept_invalid_certs, allow_private, proxy route and destination pin)`.
#[derive(Default)]
pub struct StreamingClientCache {
    direct: std::collections::HashMap<(bool, bool), reqwest::Client>,
    explicit_proxies: Vec<((bool, bool, ProxyClientRoute), reqwest::Client)>,
}

struct SessionProxyClients {
    accept_invalid_certs: bool,
    allow_private: bool,
    jar: Arc<Jar>,
    direct: reqwest::Client,
    explicit_proxies: Vec<(ProxyClientRoute, reqwest::Client)>,
}

impl SessionProxyClients {
    fn new(accept_invalid_certs: bool, allow_private: bool) -> Result<Self, SafeFetchError> {
        let jar = Arc::new(Jar::default());
        let direct = build_proxy_client(
            accept_invalid_certs,
            allow_private,
            None,
            Some(Arc::clone(&jar)),
            PROXY_CONNECT_TIMEOUT,
            PROXY_STARTUP_READ_TIMEOUT,
        )?;
        Ok(Self {
            accept_invalid_certs,
            allow_private,
            jar,
            direct,
            explicit_proxies: Vec::new(),
        })
    }

    fn set_private_access(&mut self, allow_private: bool) -> Result<(), SafeFetchError> {
        if self.allow_private == allow_private {
            return Ok(());
        }
        self.direct = build_proxy_client(
            self.accept_invalid_certs,
            allow_private,
            None,
            Some(Arc::clone(&self.jar)),
            PROXY_CONNECT_TIMEOUT,
            PROXY_STARTUP_READ_TIMEOUT,
        )?;
        self.explicit_proxies.clear();
        self.allow_private = allow_private;
        Ok(())
    }

    fn client_for(
        &mut self,
        proxy_url: Option<&str>,
        destination: Option<&SocksDestination>,
    ) -> Result<reqwest::Client, SafeFetchError> {
        let Some(proxy_url) = proxy_url else {
            return Ok(self.direct.clone());
        };
        let route = ProxyClientRoute::new(proxy_url, destination);
        if let Some((_, client)) = self
            .explicit_proxies
            .iter()
            .find(|(cached, _)| *cached == route)
        {
            return Ok(client.clone());
        }
        let (wire_proxy, resolver) = destination_route(Some(proxy_url), destination)?;
        let client = build_proxy_client_with_dns(
            self.accept_invalid_certs,
            self.allow_private,
            wire_proxy.as_deref(),
            Some(Arc::clone(&self.jar)),
            PROXY_CONNECT_TIMEOUT,
            PROXY_STARTUP_READ_TIMEOUT,
            resolver,
        )?;
        if self.explicit_proxies.len() >= MAX_CACHED_EXPLICIT_PROXY_CLIENTS {
            self.explicit_proxies.remove(0);
        }
        self.explicit_proxies.push((route, client.clone()));
        Ok(client)
    }
}

#[cfg(test)]
async fn is_safe_upstream_url(url: &str, allow_private: bool) -> bool {
    check_upstream_url(url, allow_private).await.is_ok()
}

/// A request the app built itself (`trusted`, never any local caller) may
/// reach private or local hosts, and follow redirects among them, when its own
/// URL positively resolves to one, such as an IPTV server on the user's LAN. A
/// public or unresolved URL never receives private access.
async fn allows_private_hosts(url: &str, trusted: bool) -> bool {
    trusted
        && matches!(
            check_upstream_url(url, false).await,
            Err(SafeFetchError::Blocked)
        )
}

/// Require positive evidence that the final origin serving a manifest is
/// private before attaching a private-manifest key to rewritten links. URL equality with
/// the initial URL is never sufficient (a hostname can rebind from private to
/// public between initial classification and the actual fetch).
async fn manifest_origin_is_private(
    allow_private: bool,
    final_url: &str,
    final_remote_addr: Option<std::net::SocketAddr>,
    final_was_proxied: bool,
) -> bool {
    if !allow_private
        || final_was_proxied
        || final_remote_addr.is_none_or(|peer| !is_blocked_ip(peer.ip()))
    {
        return false;
    }
    allows_private_hosts(final_url, true).await
}

/// Hard cap on manually-followed redirect hops per upstream fetch.
const MAX_REDIRECT_HOPS: usize = 10;

#[derive(Debug)]
pub(crate) enum SafeFetchError {
    /// A hop targeted localhost/private networks/metadata endpoints.
    Blocked,
    /// A hop's host did not resolve.
    Unresolved,
    /// Configured upstream proxy URL was rejected by fail-closed validation.
    InvalidProxy,
    TooManyRedirects,
    Request(reqwest::Error),
}

impl SafeFetchError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Blocked => "request targeted a private or local network address".to_string(),
            Self::Unresolved => "DNS failure".to_string(),
            Self::InvalidProxy => "invalid upstream proxy configuration".to_string(),
            Self::TooManyRedirects => "request exceeded the redirect limit".to_string(),
            Self::Request(error) => error.without_url().to_string(),
        }
    }
}

/// Fetch a URL, following redirects manually and re-validating every hop with
/// `check_upstream_url`. Used by tests with a plain `reqwest::Client::new()`
/// that does not install [`PublicOnlyDnsResolver`].
#[cfg(test)]
pub(crate) async fn fetch_with_hop_validation<F>(
    url: &str,
    allow_private: bool,
    build_request: F,
) -> Result<reqwest::Response, SafeFetchError>
where
    F: Fn(&str) -> reqwest::RequestBuilder,
{
    let check_all_hops = SystemProxyRules {
        http: Some(ConfiguredProxy::Valid("http://127.0.0.1:1".to_string())),
        https: Some(ConfiguredProxy::Valid("http://127.0.0.1:1".to_string())),
        no_proxy: Vec::new(),
    };
    fetch_with_hop_validation_routed(url, allow_private, &check_all_hops, false, |target, _| {
        Ok(build_request(target))
    })
    .await
}

/// Per-hop routed fetch validating every redirect hop against the private-IP
/// blocklist using [`SystemProxyRules`] as the single authoritative proxy
/// matcher:
/// - Direct hops (`proxy_for == None`: no proxy configured, `NO_PROXY` match,
///   or non-matching scheme) use a `.no_proxy()` + [`PublicOnlyDnsResolver`]
///   client (when `!allow_private`), validating DNS once at connect time with
///   zero DNS-rebinding gap.
/// - Proxied hops (`proxy_for == Some(proxy_url)`) validate the destination
///   explicitly via [`check_upstream_url`] and use a `.no_proxy()` + explicit
///   `Proxy::all(proxy_url)` client, so reqwest never runs a second/stale
///   matcher and private-IP corporate/local proxies stay reachable.
/// - When `carry_redirect_cookies` is `true`, cookies set on 3xx responses are
///   forwarded across both direct and proxied hops strictly within this single
///   request via a request-local [`reqwest::cookie::Jar`].
pub(crate) async fn fetch_with_hop_validation_routed<F>(
    url: &str,
    allow_private: bool,
    proxy_rules: &SystemProxyRules,
    carry_redirect_cookies: bool,
    mut build_request: F,
) -> Result<reqwest::Response, SafeFetchError>
where
    F: FnMut(&str, Option<&str>) -> Result<reqwest::RequestBuilder, SafeFetchError>,
{
    fetch_with_hop_validation_scoped(
        url,
        allow_private,
        proxy_rules,
        None,
        carry_redirect_cookies,
        |target, proxy, _| build_request(target, proxy),
    )
    .await
}

async fn fetch_with_hop_validation_scoped<F>(
    url: &str,
    allow_private: bool,
    proxy_rules: &SystemProxyRules,
    proxy_grant: Option<&ProxyOriginGrant>,
    carry_redirect_cookies: bool,
    mut build_request: F,
) -> Result<reqwest::Response, SafeFetchError>
where
    F: FnMut(
        &str,
        Option<&str>,
        Option<&SocksDestination>,
    ) -> Result<reqwest::RequestBuilder, SafeFetchError>,
{
    let mut current = url.to_string();
    let cookie_jar = carry_redirect_cookies.then(Jar::default);
    for _ in 0..=MAX_REDIRECT_HOPS {
        let parsed = validate_url_scheme_and_literal(&current, true)?;
        let hop_proxy_url = proxy_rules.proxy_for(&parsed)?;
        let hop_grant = proxy_grant.filter(|grant| grant.permits(&parsed, hop_proxy_url));
        let scoped_private =
            hop_grant.is_some_and(|grant| grant.resolves_destination() || grant.local_private);
        validate_url_scheme_and_literal(&current, allow_private || scoped_private)?;
        let destination = if hop_proxy_url.is_some_and(uses_local_socks_dns) {
            let private = hop_grant
                .map(|grant| grant.local_private)
                .or((!allow_private).then_some(false));
            Some(socks_destination(&parsed, private).await?)
        } else {
            None
        };
        if destination.is_none() && !allow_private && !scoped_private && hop_proxy_url.is_some() {
            check_upstream_url(&current, false).await?;
        }
        let mut req = build_request(&current, hop_proxy_url, destination.as_ref())?;
        if let Some(jar) = &cookie_jar
            && let Some(cookie_hdr) = jar.cookies(&parsed)
        {
            req = req.header(COOKIE, cookie_hdr);
        }
        let response = req.send().await.map_err(classify_reqwest_dns_error)?;
        if !response.status().is_redirection() {
            return Ok(response);
        }
        if let Some(jar) = &cookie_jar {
            let mut set_cookies = response.headers().get_all(SET_COOKIE).iter();
            jar.set_cookies(&mut set_cookies, response.url());
        }
        let Some(next) = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|location| response.url().join(location).ok())
        else {
            // Redirect status without a usable Location — pass it through.
            return Ok(response);
        };
        current = next.to_string();
    }
    Err(SafeFetchError::TooManyRedirects)
}

async fn classify_proxy_request(
    url: &str,
    key: Option<&str>,
    rules: &SystemProxyRules,
    raw_remux: bool,
) -> Result<(bool, Option<ProxyOriginGrant>), SafeFetchError> {
    let mut grant = if raw_remux {
        // FFmpeg receives the raw URL and owns its routing. A grant may only
        // exempt DNS when our validated per-hop fetch loop enforces its scope.
        None
    } else {
        ProxyOriginGrant::for_request(url, key, rules)?
    };
    let trusted = key == Some(STREAM_KEY.as_str()) || key == Some(PRIVATE_MANIFEST_KEY.as_str());
    let allow_private = if let Some(grant) = grant.as_mut() {
        if !grant.resolves_destination() && key == Some(STREAM_KEY.as_str()) {
            // Only the app can mint private permission. Descendant tokens keep
            // their signed ceiling; each fetch pins an address of that class.
            grant.local_private = classify_initial_upstream_url(url, true).await?;
        }
        false
    } else if trusted || raw_remux {
        classify_initial_upstream_url(url, trusted).await?
    } else {
        validate_url_scheme_and_literal(url, false)?;
        false
    };
    Ok((allow_private, grant))
}

async fn refresh_session_access(
    url: &str,
    key: Option<&str>,
    previous_rules: &mut SystemProxyRules,
    rules: &SystemProxyRules,
    access: &mut (bool, Option<ProxyOriginGrant>),
) -> Result<(), SafeFetchError> {
    let parsed = validate_url_scheme_and_literal(url, true)?;
    if previous_rules.proxy_for(&parsed)? != rules.proxy_for(&parsed)? {
        // Only an app-selected URL can renew authorization after its route
        // changes. Stable routes retain their original permission ceiling.
        *access = classify_proxy_request(
            url,
            key.filter(|key| *key == STREAM_KEY.as_str()),
            rules,
            false,
        )
        .await?;
    }
    *previous_rules = rules.clone();
    Ok(())
}

fn admission_failure(error: &SafeFetchError) -> (u16, &'static str) {
    match error {
        SafeFetchError::Blocked => (403, "Target URL not allowed"),
        SafeFetchError::Unresolved => (502, "Upstream host not found"),
        SafeFetchError::InvalidProxy => (502, "Upstream proxy unavailable"),
        _ => (502, "Upstream request failed"),
    }
}

/// Handle an incoming proxy request: decode the URL, fetch upstream, return response.
pub async fn handle_proxy_request(
    app: &tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let path = request.uri().path();
    let path = path.strip_prefix('/').unwrap_or(path);
    // `/<key>/<url>` comes from the app or a private host's manifest;
    // `/<url>` from a public manifest, so it gets no private access.
    let (key, encoded) = match path.split_once('/') {
        Some((key, encoded)) => (Some(key), encoded),
        None => (None, path),
    };

    let original_url = match decode_proxy_url(encoded) {
        Some(url) => url,
        None => {
            log::warn!("Stream proxy: failed to decode URL from request path");
            return error_response(400, "Invalid proxy URL encoding");
        }
    };

    if log::log_enabled!(log::Level::Debug) {
        log::debug!("Stream proxy: fetching {}", redact_url(&original_url));
    }

    let state = app.state::<Arc<AppState>>();
    let (user_agent, accept_invalid_certs) = {
        let settings = state.settings.lock().await;
        (settings.user_agent.clone(), settings.accept_invalid_certs)
    };

    let range = request.headers().get(RANGE).cloned();
    let proxy_rules = SystemProxyRules::from_system();
    let (allow_private, proxy_grant) =
        match classify_proxy_request(&original_url, key, &proxy_rules, false).await {
            Ok(access) => access,
            Err(error) => {
                let (status, message) = admission_failure(&error);
                return error_response(status, message);
            }
        };

    let user_agent_header = HeaderValue::from_str(&user_agent)
        .unwrap_or_else(|_| HeaderValue::from_static("TiviMate/5.1.6 (Android 12)"));
    let upstream_response = match fetch_with_hop_validation_scoped(
        &original_url,
        allow_private,
        &proxy_rules,
        proxy_grant.as_ref(),
        false,
        |target, proxy_url, destination| {
            let client = get_or_create_proxy_client(
                state.inner(),
                accept_invalid_certs,
                allow_private,
                proxy_url,
                destination,
            )?;
            let mut req_builder = client
                .get(target)
                .header(USER_AGENT, user_agent_header.clone())
                .timeout(PROXY_BUFFERED_RESPONSE_TIMEOUT);

            // Forward Range header for partial content requests
            if let Some(range) = &range {
                req_builder = req_builder.header(RANGE, range.clone());
            }
            Ok(req_builder)
        },
    )
    .await
    {
        Ok(resp) => resp,
        Err(SafeFetchError::Blocked) => {
            log::warn!("Stream proxy: blocked request to private/local target");
            return error_response(403, "Target URL not allowed");
        }
        Err(SafeFetchError::TooManyRedirects) => {
            log::warn!(
                "Stream proxy: too many redirects for {}",
                redact_url(&original_url)
            );
            return error_response(502, "Too many upstream redirects");
        }
        Err(SafeFetchError::Unresolved) => {
            log::warn!(
                "Stream proxy: upstream host did not resolve for {}",
                redact_url(&original_url)
            );
            return error_response(502, "Upstream host not found");
        }
        Err(SafeFetchError::InvalidProxy) => {
            log::warn!(
                "Stream proxy: rejected invalid upstream proxy configuration for {}",
                redact_url(&original_url)
            );
            return error_response(502, "Upstream proxy unavailable");
        }
        Err(SafeFetchError::Request(err)) => {
            log::warn!(
                "Stream proxy: upstream request failed for {} ({})",
                redact_url(&original_url),
                reqwest_error_kind(&err)
            );
            if err.is_timeout() {
                return error_response(504, "Upstream request timed out");
            }
            return error_response(502, "Upstream request failed");
        }
    };

    let status = upstream_response.status().as_u16();
    let response_headers = upstream_response.headers().clone();
    let final_remote_addr = upstream_response.remote_addr();
    let final_was_proxied = proxy_rules
        .proxy_for(upstream_response.url())
        .ok()
        .flatten()
        .is_some();
    let final_url = upstream_response.url().to_string();

    let content_type = response_headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if status < 400 && manifest_request_served_media(&original_url, &content_type, &final_url) {
        log::info!(
            "Stream proxy: playlist URL {} answered with media ({}); leaving it to the MPEG-TS route",
            redact_url(&original_url),
            if content_type.is_empty() {
                "no content-type"
            } else {
                content_type.as_str()
            }
        );
        drop(upstream_response);
        let mut response = error_response(409, "Playlist URL served a media stream");
        if let Ok(value) = HeaderValue::from_str("mpegts") {
            response.headers_mut().insert(STREAM_KIND_HEADER, value);
        }
        return response;
    }

    let body =
        match crate::engine::proxy_common::read_capped(upstream_response, PROXY_BUFFERED_MAX_BYTES)
            .await
        {
            Ok(bytes) => bytes,
            Err(crate::engine::proxy_common::ReadCappedError::TooLarge) => {
                log::warn!(
                    "Stream proxy: upstream body for {} exceeded {} bytes; refusing to buffer",
                    redact_url(&original_url),
                    PROXY_BUFFERED_MAX_BYTES
                );
                return error_response(502, "Upstream response too large");
            }
            Err(crate::engine::proxy_common::ReadCappedError::Read(err)) => {
                log::warn!(
                    "Stream proxy: failed to read buffered upstream body for {} ({})",
                    redact_url(&original_url),
                    reqwest_error_kind(&err)
                );
                if err.is_timeout() {
                    return error_response(504, "Upstream response timed out");
                }
                return error_response(502, "Failed to read upstream response");
            }
        };

    // Rewrite M3U8 manifests so internal URLs also go through the proxy
    let looks_like_m3u8 =
        is_m3u8_response(&content_type, &final_url) || body.starts_with(b"#EXTM3U");
    let body = if looks_like_m3u8 {
        let manifest = String::from_utf8_lossy(&body);
        // Judge the host that actually served the manifest: a LAN URL may
        // redirect to a public CDN or rebind to a public address, whose URIs
        // must not inherit private access.
        let private_manifest = manifest_origin_is_private(
            allow_private,
            &final_url,
            final_remote_addr,
            final_was_proxied,
        )
        .await;
        let scoped_grant = proxy_grant.as_ref().filter(|grant| {
            Url::parse(&final_url)
                .ok()
                .is_some_and(|url| grant.permits(&url, proxy_rules.proxy_for(&url).ok().flatten()))
        });
        let scoped_key = scoped_grant.map(ProxyOriginGrant::key);
        let key = if private_manifest {
            Some(PRIVATE_MANIFEST_KEY.as_str())
        } else {
            scoped_key.as_deref()
        };
        rewrite_m3u8_manifest_scoped(
            &manifest,
            &final_url,
            key,
            scoped_grant.map(|grant| &grant.origin),
        )
        .into_bytes()
    } else {
        body
    };

    let mut builder = tauri::http::Response::builder().status(status);

    // Forward important upstream headers
    let passthrough_headers = [
        "content-type",
        "content-range",
        "accept-ranges",
        "cache-control",
    ];
    for name in passthrough_headers {
        if let Some(value) = response_headers.get(name) {
            builder = builder.header(name, value.clone());
        }
    }

    // CORS headers so HLS.js XHR succeeds
    builder = builder
        .header("access-control-allow-origin", "*")
        .header("access-control-allow-headers", "range")
        .header(
            "access-control-expose-headers",
            "content-range, content-length",
        );

    builder
        .body(body)
        .unwrap_or_else(|_| error_response(500, "Failed to build response"))
}

fn error_response(status: u16, message: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("content-type", "text/plain")
        .header("access-control-allow-origin", "*")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| {
            tauri::http::Response::builder()
                .status(500)
                .body(Vec::new())
                .unwrap()
        })
}

fn build_proxy_client(
    accept_invalid_certs: bool,
    allow_private: bool,
    explicit_proxy_url: Option<&str>,
    cookie_jar: Option<Arc<Jar>>,
    connect_timeout: std::time::Duration,
    read_timeout: std::time::Duration,
) -> Result<reqwest::Client, SafeFetchError> {
    build_proxy_client_with_dns(
        accept_invalid_certs,
        allow_private,
        explicit_proxy_url,
        cookie_jar,
        connect_timeout,
        read_timeout,
        Arc::new(SystemDnsResolver),
    )
}

fn build_proxy_client_with_dns(
    accept_invalid_certs: bool,
    allow_private: bool,
    explicit_proxy_url: Option<&str>,
    cookie_jar: Option<Arc<Jar>>,
    connect_timeout: std::time::Duration,
    read_timeout: std::time::Duration,
    resolver: Arc<dyn reqwest::dns::Resolve>,
) -> Result<reqwest::Client, SafeFetchError> {
    let mut builder = reqwest::Client::builder()
        .danger_accept_invalid_certs(accept_invalid_certs)
        // Redirects are followed manually in fetch_with_hop_validation_routed so
        // each hop is re-checked against the private-network blocklist and
        // routed through direct vs explicit-proxy client per hop.
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        // Always disable reqwest's implicit system-proxy matcher so
        // `SystemProxyRules` is the single authoritative matcher and direct
        // connections can never occur without `PublicOnlyDnsResolver`.
        .no_proxy()
        .connect_timeout(connect_timeout)
        .read_timeout(read_timeout);
    if let Some(jar) = cookie_jar {
        builder = builder.cookie_provider(jar);
    }
    if let Some(proxy_url) = explicit_proxy_url {
        let proxy = build_validated_reqwest_proxy(proxy_url)?;
        builder = builder.proxy(proxy).dns_resolver(resolver);
    } else if !allow_private {
        builder = builder.dns_resolver(Arc::new(GuardedDnsResolver(resolver)));
    }
    builder.build().map_err(SafeFetchError::Request)
}

struct SocksEndpointResolver {
    alias: &'static str,
    endpoint: reqwest::dns::Name,
    destination: Arc<dyn reqwest::dns::Resolve>,
}

impl reqwest::dns::Resolve for SocksEndpointResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        if name.as_str() == self.alias {
            reqwest::dns::Resolve::resolve(
                &SystemDnsResolver,
                self.endpoint
                    .as_str()
                    .parse()
                    .expect("validated SOCKS endpoint name"),
            )
        } else {
            self.destination.resolve(name)
        }
    }
}

fn destination_route(
    proxy: Option<&str>,
    destination: Option<&SocksDestination>,
) -> Result<(Option<String>, Arc<dyn reqwest::dns::Resolve>), SafeFetchError> {
    let resolver: Arc<dyn reqwest::dns::Resolve> = match destination {
        Some(destination) => Arc::new(destination.clone()),
        None => Arc::new(SystemDnsResolver),
    };
    let Some(proxy) = proxy else {
        return Ok((None, resolver));
    };
    let canonical = validate_explicit_proxy_url(proxy).ok_or(SafeFetchError::InvalidProxy)?;
    let mut url = Url::parse(&canonical).map_err(|_| SafeFetchError::InvalidProxy)?;
    if let Some(destination) = destination
        && uses_local_socks_dns(&canonical)
        && matches!(url.host(), Some(Host::Domain(host)) if host == destination.host)
    {
        // Reqwest shares DNS between SOCKS endpoint and destination. Give only
        // the endpoint an internal alias so it retains normal address fallback.
        let alias = if destination.host == "stream-proxy-endpoint.invalid" {
            "stream-proxy-endpoint-2.invalid"
        } else {
            "stream-proxy-endpoint.invalid"
        };
        let endpoint = destination
            .host
            .parse()
            .map_err(|_| SafeFetchError::InvalidProxy)?;
        url.set_host(Some(alias))
            .map_err(|_| SafeFetchError::InvalidProxy)?;
        return Ok((
            Some(url.into()),
            Arc::new(SocksEndpointResolver {
                alias,
                endpoint,
                destination: resolver,
            }),
        ));
    }
    Ok((Some(canonical), resolver))
}

fn get_or_create_proxy_client(
    state: &AppState,
    accept_invalid_certs: bool,
    allow_private: bool,
    explicit_proxy_url: Option<&str>,
    destination: Option<&SocksDestination>,
) -> Result<reqwest::Client, SafeFetchError> {
    let key = (accept_invalid_certs, allow_private);
    let mut guard = state
        .proxy_client
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = if let Some(entry) = guard.get_mut(&key) {
        entry
    } else {
        // One jar for both DNS policies: an HLS manifest fetched with private
        // access can set a CDN cookie its unkeyed variant requests need.
        let jar = guard
            .get(&(accept_invalid_certs, !allow_private))
            .map(|sibling| Arc::clone(&sibling.jar))
            .unwrap_or_default();
        let direct = build_proxy_client(
            accept_invalid_certs,
            allow_private,
            None,
            Some(Arc::clone(&jar)),
            PROXY_CONNECT_TIMEOUT,
            PROXY_BUFFERED_READ_TIMEOUT,
        )?;
        guard.insert(
            key,
            CachedProxyClients {
                jar,
                direct,
                explicit_proxies: Vec::new(),
            },
        );
        guard.get_mut(&key).expect("just inserted")
    };

    let Some(proxy_url) = explicit_proxy_url else {
        return Ok(entry.direct.clone());
    };
    let route = ProxyClientRoute::new(proxy_url, destination);
    if let Some((_, client)) = entry
        .explicit_proxies
        .iter()
        .find(|(cached, _)| *cached == route)
    {
        return Ok(client.clone());
    }
    let (wire_proxy, resolver) = destination_route(Some(proxy_url), destination)?;
    let client = build_proxy_client_with_dns(
        accept_invalid_certs,
        allow_private,
        wire_proxy.as_deref(),
        Some(Arc::clone(&entry.jar)),
        PROXY_CONNECT_TIMEOUT,
        PROXY_BUFFERED_READ_TIMEOUT,
        resolver,
    )?;
    if entry.explicit_proxies.len() >= MAX_CACHED_EXPLICIT_PROXY_CLIENTS {
        entry.explicit_proxies.remove(0);
    }
    entry.explicit_proxies.push((route, client.clone()));
    Ok(client)
}

/// Cached cookie-less streaming client for non-reconnecting `/stream` requests.
/// Cookies are never shared across requests; redirect cookies are scoped
/// locally in [`fetch_with_hop_validation_routed`].
fn get_or_create_streaming_client(
    state: &AppState,
    accept_invalid_certs: bool,
    allow_private: bool,
    explicit_proxy_url: Option<&str>,
    destination: Option<&SocksDestination>,
) -> Result<reqwest::Client, SafeFetchError> {
    let direct_key = (accept_invalid_certs, allow_private);
    let route = explicit_proxy_url.map(|proxy| ProxyClientRoute::new(proxy, destination));
    if let Ok(guard) = state.streaming_client.read() {
        match &route {
            None => {
                if let Some(client) = guard.direct.get(&direct_key) {
                    return Ok(client.clone());
                }
            }
            Some(route) => {
                if let Some((_, client)) = guard.explicit_proxies.iter().find(|((a, p, u), _)| {
                    *a == accept_invalid_certs && *p == allow_private && u == route
                }) {
                    return Ok(client.clone());
                }
            }
        }
    }

    let (wire_proxy, resolver) = destination_route(explicit_proxy_url, destination)?;
    let client = build_proxy_client_with_dns(
        accept_invalid_certs,
        allow_private,
        wire_proxy.as_deref(),
        None,
        PROXY_CONNECT_TIMEOUT,
        PROXY_STARTUP_READ_TIMEOUT,
        resolver,
    )?;
    if let Ok(mut guard) = state.streaming_client.write() {
        match route {
            None => {
                guard.direct.insert(direct_key, client.clone());
            }
            Some(route) => {
                if !guard.explicit_proxies.iter().any(|((a, p, u), _)| {
                    *a == accept_invalid_certs && *p == allow_private && *u == route
                }) {
                    if guard.explicit_proxies.len() >= MAX_CACHED_EXPLICIT_PROXY_CLIENTS {
                        guard.explicit_proxies.remove(0);
                    }
                    guard
                        .explicit_proxies
                        .push(((accept_invalid_certs, allow_private, route), client.clone()));
                }
            }
        }
    }
    Ok(client)
}

fn format_chunk_header(mut len: usize, buf: &mut [u8; 20]) -> usize {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut digits = [0u8; 16];
    let mut count = 0usize;
    if len == 0 {
        digits[0] = b'0';
        count = 1;
    } else {
        while len > 0 {
            digits[count] = HEX[len & 0xf];
            len >>= 4;
            count += 1;
        }
    }
    for i in 0..count {
        buf[i] = digits[count - 1 - i];
    }
    buf[count] = b'\r';
    buf[count + 1] = b'\n';
    count + 2
}

/// Write a single HTTP/1.1 chunk (`<hex>\r\n<payload>\r\n`) using stack hex
/// formatting and vectored I/O to avoid per-chunk heap allocation and reduce
/// write syscalls from 3 to 1.
pub(crate) async fn write_http_chunk<W>(writer: &mut W, payload: &[u8]) -> std::io::Result<()>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    if payload.is_empty() {
        return Ok(());
    }

    use std::io::IoSlice;
    use tokio::io::AsyncWriteExt;

    let mut header_buf = [0u8; 20];
    let header_len = format_chunk_header(payload.len(), &mut header_buf);
    let header = &header_buf[..header_len];
    let trailer = b"\r\n";

    let total = header.len() + payload.len() + trailer.len();
    let mut written = 0usize;
    while written < total {
        let n = if written < header.len() {
            let slices = [
                IoSlice::new(&header[written..]),
                IoSlice::new(payload),
                IoSlice::new(trailer),
            ];
            writer.write_vectored(&slices).await?
        } else if written < header.len() + payload.len() {
            let payload_off = written - header.len();
            let slices = [IoSlice::new(&payload[payload_off..]), IoSlice::new(trailer)];
            writer.write_vectored(&slices).await?
        } else {
            let trailer_off = written - header.len() - payload.len();
            writer.write(&trailer[trailer_off..]).await?
        };
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "failed to write HTTP chunk",
            ));
        }
        written += n;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamForwardOutcome {
    Completed,
    UpstreamReadTimeout,
    UpstreamReadError(&'static str),
    DownstreamClosed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StreamForwardResult {
    outcome: StreamForwardOutcome,
    bytes_forwarded: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
struct PlaybackTransportId {
    session_id: String,
    attempt: u32,
}

#[derive(Clone, serde::Serialize)]
struct PlaybackTransportEvent {
    #[serde(flatten)]
    id: PlaybackTransportId,
    counters: std::collections::BTreeMap<&'static str, u64>,
}

#[derive(Clone)]
struct PlaybackTransport {
    host: Arc<dyn EngineHost>,
    pending: Arc<std::sync::Mutex<PlaybackTransportEvent>>,
}
impl PlaybackTransport {
    fn new(host: Arc<dyn EngineHost>, id: PlaybackTransportId) -> Self {
        let pending = Arc::new(std::sync::Mutex::new(PlaybackTransportEvent {
            id,
            counters: Default::default(),
        }));
        let weak = Arc::downgrade(&pending);
        let emitter = Arc::clone(&host);
        tokio::spawn(async move {
            let mut previous = std::collections::BTreeMap::new();
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                let Some(pending) = weak.upgrade() else {
                    break;
                };
                if let Ok(pending) = pending.lock()
                    && pending.counters != previous
                {
                    emitter.emit("playback://transport", &*pending);
                    previous = pending.counters.clone();
                };
            }
        });
        Self { host, pending }
    }
    fn record(&self, kind: &'static str) {
        if let Ok(mut pending) = self.pending.lock() {
            *pending.counters.entry(kind).or_default() += 1;
        }
    }
    fn flush(&self) {
        if let Ok(pending) = self.pending.lock() {
            self.host.emit("playback://transport", &*pending);
        }
    }
    fn outcome(&self, outcome: StreamForwardOutcome) {
        match outcome {
            StreamForwardOutcome::Completed => self.record("upstream_eof"),
            StreamForwardOutcome::UpstreamReadTimeout => self.record("upstream_timeout"),
            StreamForwardOutcome::UpstreamReadError(_) => self.record("upstream_error"),
            StreamForwardOutcome::DownstreamClosed => {}
        }
        self.flush();
    }
    fn request_failure(&self, error: &SafeFetchError) {
        self.record(match error {
            SafeFetchError::Request(error) if error.is_timeout() => "upstream_timeout",
            _ => "upstream_error",
        });
        self.flush();
    }
}

struct TransportStreamPacer {
    telemetry: Option<PlaybackTransport>,
    scan_tail: Vec<u8>,
    pcr_pid: Option<u16>,
    last_pcr: Option<u64>,
    media_elapsed_ticks: u64,
    wall_anchor: Option<std::time::Instant>,
    announced: bool,
    reanchor_count: u32,
    max_lead: std::time::Duration,
}

impl TransportStreamPacer {
    fn new() -> Self {
        Self::with_max_lead(STREAM_PACER_MAX_LEAD)
    }

    fn with_max_lead(max_lead: std::time::Duration) -> Self {
        Self {
            telemetry: None,
            scan_tail: Vec::with_capacity(MPEG_TS_PACKET_SIZE * 4),
            pcr_pid: None,
            last_pcr: None,
            media_elapsed_ticks: 0,
            wall_anchor: None,
            announced: false,
            reanchor_count: 0,
            max_lead,
        }
    }

    fn delay_for_payload(&mut self, payload: &[u8]) -> std::time::Duration {
        // Scan the payload in place — copying tail+payload wholesale would
        // re-copy every chunk on the playback hot path. Only the boundary
        // window (previous tail + the first packets of this payload) needs
        // stitching, to catch a PCR packet straddling two chunks. Any PCR
        // found in the payload scan is later in stream order than one in the
        // boundary window, so payload wins when both hit.
        let latest_pcr = latest_transport_stream_pcr(payload, self.pcr_pid).or_else(|| {
            if self.scan_tail.is_empty() {
                return None;
            }
            let tail_len = self.scan_tail.len().min(MPEG_TS_PACKET_SIZE * 4);
            let boundary_len = payload.len().min(MPEG_TS_PACKET_SIZE * 4);
            let mut boundary = [0u8; MPEG_TS_PACKET_SIZE * 8];
            boundary[..tail_len]
                .copy_from_slice(&self.scan_tail[self.scan_tail.len() - tail_len..]);
            boundary[tail_len..tail_len + boundary_len].copy_from_slice(&payload[..boundary_len]);
            latest_transport_stream_pcr(&boundary[..tail_len + boundary_len], self.pcr_pid)
        });

        if payload.len() >= MPEG_TS_PACKET_SIZE * 4 {
            self.scan_tail.clear();
            self.scan_tail
                .extend_from_slice(&payload[payload.len() - MPEG_TS_PACKET_SIZE * 4..]);
        } else {
            let mut combined = std::mem::take(&mut self.scan_tail);
            combined.extend_from_slice(payload);
            let tail_start = combined.len().saturating_sub(MPEG_TS_PACKET_SIZE * 4);
            combined.drain(..tail_start);
            self.scan_tail = combined;
        }

        let Some((pcr_pid, pcr)) = latest_pcr else {
            return std::time::Duration::ZERO;
        };
        self.pcr_pid.get_or_insert(pcr_pid);

        let Some(previous_pcr) = self.last_pcr else {
            self.last_pcr = Some(pcr);
            self.wall_anchor = Some(std::time::Instant::now());
            return std::time::Duration::ZERO;
        };

        let delta = if pcr >= previous_pcr {
            pcr - previous_pcr
        } else {
            MPEG_TS_PCR_WRAP_TICKS - previous_pcr + pcr
        };
        let discontinuity_ticks = duration_to_pcr_ticks(STREAM_PACER_MAX_PCR_STEP);
        if delta > discontinuity_ticks {
            self.last_pcr = Some(pcr);
            // The broadcaster may reset or jump its PCR at a program boundary.
            // Keep the accumulated wall-clock budget so each discontinuity
            // cannot grant another full forward-buffer allowance.
            return std::time::Duration::ZERO;
        }

        self.last_pcr = Some(pcr);
        self.media_elapsed_ticks = self.media_elapsed_ticks.saturating_add(delta);
        let media_elapsed = duration_from_pcr_ticks(self.media_elapsed_ticks);
        let target_wall_elapsed = media_elapsed.saturating_sub(self.max_lead);
        let wall_elapsed = self
            .wall_anchor
            .map(|anchor| anchor.elapsed())
            .unwrap_or_default();
        let delay = target_wall_elapsed.saturating_sub(wall_elapsed);
        if delay > STREAM_PACER_MAX_DELAY {
            // A bad-but-plausible PCR series can otherwise accumulate into one
            // very long sleep. Re-anchor at real-time pacing without granting
            // another forward-buffer allowance; the browser keeps the buffer
            // it already has and the next payload is paced normally.
            self.media_elapsed_ticks = duration_to_pcr_ticks(self.max_lead);
            self.wall_anchor = Some(std::time::Instant::now());
            self.reanchor_count = self.reanchor_count.saturating_add(1);
            if let Some(telemetry) = &self.telemetry {
                telemetry.record("pacing_warning");
            }
            log::warn!(
                "[StreamProxy] Re-anchored transport clock after an implausible pacing delay"
            );
            return std::time::Duration::ZERO;
        }
        delay
    }
}

fn spawn_playback_remux(
    host: &dyn EngineHost,
    upstream_url: &str,
    user_agent: &str,
    accept_invalid_certs: bool,
    reconnect_at_eof: bool,
    transcode_audio: bool,
    transcode_video: bool,
) -> std::io::Result<tokio::process::Child> {
    let ffmpeg = resolve_binary(host, "ffmpeg");
    let mut command = tokio::process::Command::new(&ffmpeg);
    configure_background_process(&mut command);
    command
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .arg("-hide_banner")
        .arg("-nostdin")
        .arg("-loglevel")
        .arg("warning")
        .arg("-fflags")
        .arg("+genpts+discardcorrupt")
        // MPEG-TS is marked as timestamp-discontinuous, so ffmpeg can remove
        // jumps by shifting subsequent DTS/PTS. Its 10-second default misses
        // the 2-5 second holes that repeatedly freeze WebView's MediaSource.
        .arg("-dts_delta_threshold")
        .arg("0.5")
        .arg("-user_agent")
        .arg(user_agent);

    if accept_invalid_certs && upstream_url.to_ascii_lowercase().starts_with("https://") {
        command.arg("-tls_verify").arg("0");
    }

    command.arg("-reconnect").arg("1");
    if reconnect_at_eof {
        command.arg("-reconnect_at_eof").arg("1");
    }
    command
        .arg("-reconnect_streamed")
        .arg("1")
        .arg("-reconnect_delay_max")
        .arg("5")
        .arg("-i")
        .arg(upstream_url)
        .arg("-map")
        .arg("0:v:0?")
        .arg("-map")
        .arg("0:a:0?")
        .arg("-sn")
        .arg("-dn")
        .arg("-c:v")
        .arg(if transcode_video { "libx264" } else { "copy" })
        .arg("-c:a")
        .arg(if transcode_audio { "aac" } else { "copy" })
        // Some providers reconnect in short finite bursts whose timestamps
        // have small holes. Even ffmpeg's discontinuity correction can leave
        // those holes at the MSE boundary. setts is a bitstream filter, so it
        // repairs the packet clock without the CPU/quality cost of transcoding.
        .arg("-bsf:v")
        .arg(CONTIGUOUS_VIDEO_TIMESTAMPS);

    if transcode_video {
        // Last resort for video the WebView decoder rejects, such as
        // field-coded (PAFF) 1080i H.264. Deinterlace only interlaced frames,
        // one output frame per field so 1080i50 keeps its 50 fps motion, and
        // favour encoder speed: this runs for the whole session. The output
        // never leaves loopback, so spend bitrate instead: CRF 15 keeps even
        // the worst frames close to the source.
        command.args([
            "-vf",
            "bwdif=mode=send_field:deint=interlaced",
            "-preset",
            "superfast",
            "-tune",
            "zerolatency",
            "-crf",
            "15",
            "-pix_fmt",
            "yuv420p",
            // Two-second GOPs at 50 fps.
            "-g",
            "100",
        ]);
    }

    if transcode_audio {
        command.args(["-b:a", "192k", "-ac", "2", "-af", "aresample=async=1000"]);
    } else {
        command.args(["-bsf:a", CONTIGUOUS_AUDIO_TIMESTAMPS]);
    }

    command
        .arg("-avoid_negative_ts")
        .arg("make_zero")
        .arg("-max_interleave_delta")
        .arg("1000000")
        .arg("-muxdelay")
        .arg("0")
        .arg("-muxpreload")
        .arg("0")
        .arg("-mpegts_flags")
        .arg("+resend_headers+initial_discontinuity")
        .arg("-flush_packets")
        .arg("1")
        .arg("-f")
        .arg("mpegts")
        .arg("pipe:1");

    command.spawn().map_err(|error| {
        std::io::Error::new(
            error.kind(),
            format!("failed to start playback remux with {ffmpeg}: {error}"),
        )
    })
}

async fn forward_playback_remux_as_chunked_stream<W>(
    writer: &mut W,
    mut child: tokio::process::Child,
    upstream_url: &str,
    telemetry: Option<PlaybackTransport>,
) -> StreamForwardResult
where
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

    let Some(mut stdout) = child.stdout.take() else {
        graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;
        return StreamForwardResult {
            outcome: StreamForwardOutcome::UpstreamReadError("ffmpeg stdout unavailable"),
            bytes_forwarded: 0,
        };
    };

    if let Some(stderr) = child.stderr.take() {
        let redacted = redact_url(upstream_url);
        let original = upstream_url.to_string();
        let telemetry = telemetry.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(telemetry) = &telemetry {
                    telemetry.record("remux_warning");
                }
                let sanitized = sanitize_ffmpeg_stderr_line(&line);
                log::debug!(
                    "[StreamProxy/remux] {}",
                    sanitized.replace(&original, &redacted)
                );
            }
        });
    }

    let budget = Arc::new(tokio::sync::Semaphore::new(STREAM_PROXY_READ_AHEAD_BYTES));
    let (chunk_tx, mut chunk_rx) = tokio::sync::mpsc::channel(STREAM_PROXY_READ_AHEAD_CHUNKS);
    let reader = tokio::spawn(async move {
        let mut received_data = false;
        let mut read_buf = vec![0u8; 64 * 1024];
        loop {
            let read_timeout = if received_data {
                REMUX_READ_TIMEOUT
            } else {
                PROXY_STARTUP_READ_TIMEOUT
            };
            match tokio::time::timeout(read_timeout, stdout.read(&mut read_buf)).await {
                Err(_) => return StreamForwardOutcome::UpstreamReadTimeout,
                Ok(Ok(0)) => return StreamForwardOutcome::Completed,
                Ok(Ok(read)) => {
                    received_data = true;
                    // Copy only the actual bytes read so small pipe chunks do
                    // not retain a full 64 KiB heap allocation in the queue.
                    let chunk = read_buf[..read].to_vec();
                    let permits = read.min(STREAM_PROXY_READ_AHEAD_BYTES) as u32;
                    let permit = match budget.clone().acquire_many_owned(permits).await {
                        Ok(permit) => permit,
                        Err(_) => return StreamForwardOutcome::DownstreamClosed,
                    };
                    if chunk_tx.send((chunk, permit)).await.is_err() {
                        return StreamForwardOutcome::DownstreamClosed;
                    }
                }
                Ok(Err(_)) => {
                    return StreamForwardOutcome::UpstreamReadError("ffmpeg stdout failed");
                }
            }
        }
    });

    let mut bytes_forwarded = 0u64;
    let mut pacer = TransportStreamPacer::with_max_lead(REMUX_PACER_MAX_LEAD);
    pacer.telemetry = telemetry.clone();
    while let Some((chunk, _budget_permit)) = chunk_rx.recv().await {
        let delay = pacer.delay_for_payload(&chunk);
        if !pacer.announced && pacer.wall_anchor.is_some() {
            pacer.announced = true;
            log::info!("[StreamProxy/remux] Enabled normalized transport-clock pacing");
        }
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }

        if write_http_chunk(writer, &chunk).await.is_err() {
            reader.abort();
            graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;
            return StreamForwardResult {
                outcome: StreamForwardOutcome::DownstreamClosed,
                bytes_forwarded,
            };
        }
        bytes_forwarded = bytes_forwarded.saturating_add(chunk.len() as u64);
    }

    let outcome = match reader.await {
        Ok(outcome) => outcome,
        Err(_) => StreamForwardOutcome::UpstreamReadError("ffmpeg reader task failed"),
    };
    let status = match tokio::time::timeout(GRACEFUL_KILL_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => Some(status),
        _ => {
            graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;
            None
        }
    };
    if status.is_some_and(|status| !status.success()) {
        if let Some(telemetry) = &telemetry {
            telemetry.record("remux_warning");
        }
        log::warn!(
            "[StreamProxy/remux] ffmpeg stopped while streaming {}",
            redact_url(upstream_url)
        );
    }

    StreamForwardResult {
        outcome,
        bytes_forwarded,
    }
}

fn duration_to_pcr_ticks(duration: std::time::Duration) -> u64 {
    duration
        .as_secs()
        .saturating_mul(MPEG_TS_PCR_TICKS_PER_SECOND)
        .saturating_add(
            u64::from(duration.subsec_nanos()).saturating_mul(MPEG_TS_PCR_TICKS_PER_SECOND)
                / 1_000_000_000,
        )
}

fn duration_from_pcr_ticks(ticks: u64) -> std::time::Duration {
    let seconds = ticks / MPEG_TS_PCR_TICKS_PER_SECOND;
    let remainder = ticks % MPEG_TS_PCR_TICKS_PER_SECOND;
    let nanos = remainder.saturating_mul(1_000_000_000) / MPEG_TS_PCR_TICKS_PER_SECOND;
    std::time::Duration::new(seconds, nanos as u32)
}

fn latest_transport_stream_pcr(data: &[u8], preferred_pid: Option<u16>) -> Option<(u16, u64)> {
    if data.len() < MPEG_TS_PACKET_SIZE * 3 {
        return None;
    }

    // Lock onto one packet boundary using three sync bytes. Scanning every
    // 0x47 byte can mistake H.264 payload data for a TS header and feed bogus
    // PCR jumps into the pacer.
    let max_offset = MPEG_TS_PACKET_SIZE.min(data.len() - MPEG_TS_PACKET_SIZE * 2);
    let sync_offset = (0..max_offset).find(|offset| {
        data[*offset] == 0x47
            && data[*offset + MPEG_TS_PACKET_SIZE] == 0x47
            && data[*offset + MPEG_TS_PACKET_SIZE * 2] == 0x47
    })?;

    // Scan aligned packets backwards so we find the last PCR on the first hit.
    let packet_count = (data.len() - sync_offset) / MPEG_TS_PACKET_SIZE;
    for index in (0..packet_count).rev() {
        let offset = sync_offset + index * MPEG_TS_PACKET_SIZE;
        let packet = &data[offset..offset + MPEG_TS_PACKET_SIZE];
        if let Some(pid) = transport_stream_packet_pid(packet)
            && preferred_pid.is_none_or(|preferred| preferred == pid)
            && let Some(pcr) = transport_stream_packet_pcr(packet)
        {
            return Some((pid, pcr));
        }
    }
    None
}

fn transport_stream_packet_pid(packet: &[u8]) -> Option<u16> {
    if packet.len() < MPEG_TS_PACKET_SIZE || packet[0] != 0x47 {
        return None;
    }
    Some((u16::from(packet[1] & 0x1f) << 8) | u16::from(packet[2]))
}

fn transport_stream_packet_pcr(packet: &[u8]) -> Option<u64> {
    if packet.len() < MPEG_TS_PACKET_SIZE || packet[0] != 0x47 {
        return None;
    }
    let adaptation_control = (packet[3] >> 4) & 0x03;
    if adaptation_control != 0x02 && adaptation_control != 0x03 {
        return None;
    }
    let adaptation_length = packet[4] as usize;
    if adaptation_length < 7 || 5 + adaptation_length > MPEG_TS_PACKET_SIZE {
        return None;
    }
    if packet[5] & 0x10 == 0 {
        return None;
    }

    let pcr_base = (u64::from(packet[6]) << 25)
        | (u64::from(packet[7]) << 17)
        | (u64::from(packet[8]) << 9)
        | (u64::from(packet[9]) << 1)
        | (u64::from(packet[10]) >> 7);
    let pcr_extension = (u64::from(packet[10] & 0x01) << 8) | u64::from(packet[11]);
    Some(pcr_base * 300 + pcr_extension)
}

async fn forward_response_as_chunked_stream<W>(
    writer: &mut W,
    response: reqwest::Response,
    pacer: Option<&mut TransportStreamPacer>,
) -> StreamForwardResult
where
    W: tokio::io::AsyncWrite + Unpin,
{
    forward_response_as_chunked_stream_with_timeouts(
        writer,
        response,
        pacer,
        PROXY_STARTUP_READ_TIMEOUT,
        PROXY_READ_TIMEOUT,
    )
    .await
}

async fn forward_response_as_chunked_stream_with_timeouts<W>(
    writer: &mut W,
    response: reqwest::Response,
    mut pacer: Option<&mut TransportStreamPacer>,
    startup_read_timeout: std::time::Duration,
    steady_read_timeout: std::time::Duration,
) -> StreamForwardResult
where
    W: tokio::io::AsyncWrite + Unpin,
{
    use futures::StreamExt;

    let mut bytes_forwarded = 0u64;
    let budget = Arc::new(tokio::sync::Semaphore::new(STREAM_PROXY_READ_AHEAD_BYTES));
    let (chunk_tx, mut chunk_rx) = tokio::sync::mpsc::channel(STREAM_PROXY_READ_AHEAD_CHUNKS);
    let reader = tokio::spawn(async move {
        let mut stream = response.bytes_stream();
        let mut read_deadline = tokio::time::Instant::now() + startup_read_timeout;
        loop {
            match tokio::time::timeout_at(read_deadline, stream.next()).await {
                Err(_) => return StreamForwardOutcome::UpstreamReadTimeout,
                Ok(Some(Ok(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    let permits = chunk.len().min(STREAM_PROXY_READ_AHEAD_BYTES) as u32;
                    let permit = match budget.clone().acquire_many_owned(permits).await {
                        Ok(permit) => permit,
                        Err(_) => return StreamForwardOutcome::DownstreamClosed,
                    };
                    if chunk_tx.send((chunk, permit)).await.is_err() {
                        return StreamForwardOutcome::DownstreamClosed;
                    }
                    read_deadline = tokio::time::Instant::now() + steady_read_timeout;
                }
                Ok(Some(Err(err))) => {
                    return if err.is_timeout() {
                        StreamForwardOutcome::UpstreamReadTimeout
                    } else {
                        StreamForwardOutcome::UpstreamReadError(reqwest_error_kind(&err))
                    };
                }
                Ok(None) => return StreamForwardOutcome::Completed,
            }
        }
    });

    while let Some((chunk, _budget_permit)) = chunk_rx.recv().await {
        if let Some(pacer) = pacer.as_deref_mut() {
            let delay = pacer.delay_for_payload(&chunk);
            if !pacer.announced && pacer.wall_anchor.is_some() {
                pacer.announced = true;
                log::info!("[StreamProxy] Enabled transport-clock pacing for bursty live stream");
            }
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
        }
        if write_http_chunk(writer, &chunk).await.is_err() {
            reader.abort();
            return StreamForwardResult {
                outcome: StreamForwardOutcome::DownstreamClosed,
                bytes_forwarded,
            };
        }
        bytes_forwarded = bytes_forwarded.saturating_add(chunk.len() as u64);
    }

    let outcome = match reader.await {
        Ok(outcome) => outcome,
        Err(_) => StreamForwardOutcome::UpstreamReadError("reader task failed"),
    };

    StreamForwardResult {
        outcome,
        bytes_forwarded,
    }
}

async fn finish_chunked_stream<W>(writer: &mut W) -> bool
where
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::AsyncWriteExt;
    writer.write_all(b"0\r\n\r\n").await.is_ok()
}

fn stream_reconnect_delay(consecutive_empty_attempts: u32) -> std::time::Duration {
    let multiplier = 1u32 << consecutive_empty_attempts.min(4);
    STREAM_RECONNECT_BASE_DELAY
        .saturating_mul(multiplier)
        .min(STREAM_RECONNECT_MAX_DELAY)
}

async fn wait_for_stream_reconnect(
    socket: &mut tokio::net::TcpStream,
    delay: std::time::Duration,
) -> bool {
    use tokio::io::AsyncReadExt;

    let mut downstream_probe = [0u8; 1];
    match tokio::time::timeout(delay, socket.read(&mut downstream_probe)).await {
        Err(_) => true,
        Ok(Ok(0)) | Ok(Err(_)) => false,
        // The browser should not send another request on this Connection: close
        // response, but consuming an unexpected byte is harmless and lets the
        // reconnect proceed.
        Ok(Ok(_)) => true,
    }
}

// ---------------------------------------------------------------------------
// Localhost streaming proxy for MPEG-TS and other infinite-body streams.
// The Tauri URI scheme proxy buffers the full response, which fails for live
// streams. This lightweight TCP server streams bytes through without buffering.
// ---------------------------------------------------------------------------

/// Start a localhost HTTP proxy that streams upstream responses.
/// Returns the port the server is listening on.
pub async fn start_streaming_proxy(host: Arc<dyn EngineHost>) -> std::io::Result<u16> {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    log::info!(
        "[StreamProxy] Localhost streaming proxy started on port {}",
        port
    );

    let state_for_guard = Arc::clone(host.app_state());
    state_for_guard
        .streaming_proxy_port
        .store(port, Ordering::Release);
    let alive_guard = StreamingProxyAliveGuard {
        state: state_for_guard,
        port,
    };

    tokio::spawn(async move {
        let _alive_guard = alive_guard;
        loop {
            let (mut socket, _addr) = match listener.accept().await {
                Ok(conn) => conn,
                Err(err) => {
                    log::warn!("[StreamProxy] Accept error: {}", err);
                    continue;
                }
            };

            let host = Arc::clone(&host);
            tokio::spawn(async move {
                // Read the full request head to extract the URL — the
                // request line and headers can arrive split across segments.
                let request_bytes =
                    match crate::engine::proxy_common::read_http_request_head(&mut socket, 8192)
                        .await
                    {
                        Ok(Some(bytes)) => bytes,
                        Ok(None) | Err(_) => return,
                    };
                let request_str = String::from_utf8_lossy(&request_bytes);

                if crate::commands::media::try_serve_preview_request(
                    host.as_ref(),
                    &request_str,
                    &mut socket,
                )
                .await
                {
                    return;
                }

                // Parse GET /stream?url=ENCODED_URL HTTP/1.1
                let request = match parse_stream_request(&request_str, &STREAM_KEY) {
                    Some(request) => request,
                    None => {
                        let response = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
                        let _ = socket.write_all(response.as_bytes()).await;
                        return;
                    }
                };
                let telemetry = request
                    .telemetry
                    .map(|id| PlaybackTransport::new(Arc::clone(&host), id));
                let url = request.url;
                let reconnect = request.reconnect;
                let proxy_rules = SystemProxyRules::from_system();
                let (allow_private, proxy_grant) = match classify_proxy_request(
                    &url,
                    request.trusted.then_some(STREAM_KEY.as_str()),
                    &proxy_rules,
                    request.remux,
                )
                .await
                {
                    Ok(access) => access,
                    Err(error) => {
                        let (status, body) = admission_failure(&error);
                        let reason = if status == 403 {
                            "Forbidden"
                        } else {
                            "Bad Gateway"
                        };
                        let response = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                        return;
                    }
                };

                if log::log_enabled!(log::Level::Info) {
                    log::info!("[StreamProxy] Streaming {}", redact_url(&url));
                }

                // Fetch upstream with streaming body using settings-aware client
                let state = host.app_state();
                let (user_agent, accept_invalid_certs) = {
                    let settings = state.settings.lock().await;
                    (settings.user_agent.clone(), settings.accept_invalid_certs)
                };

                let user_agent = HeaderValue::from_str(&user_agent)
                    .unwrap_or_else(|_| HeaderValue::from_static("TiviMate/5.1.6 (Android 12)"));

                if request.remux {
                    let reservation = state.reserve_backend_playback();
                    reservation.ready().await;
                    let user_agent_text =
                        user_agent.to_str().unwrap_or("TiviMate/5.1.6 (Android 12)");
                    let child = match spawn_playback_remux(
                        host.as_ref(),
                        &url,
                        user_agent_text,
                        accept_invalid_certs,
                        reconnect,
                        request.transcode_audio,
                        // Encoding costs real CPU, so only the app may ask.
                        request.transcode_video && request.trusted,
                    ) {
                        Ok(child) => child,
                        Err(error) => {
                            log::warn!(
                                "[StreamProxy/remux] Could not start for {}: {}",
                                redact_url(&url),
                                error
                            );
                            if let Some(telemetry) = &telemetry {
                                telemetry.record("remux_warning");
                                telemetry.flush();
                            }
                            let body = "Playback remux unavailable";
                            let response = format!(
                                "HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = socket.write_all(response.as_bytes()).await;
                            return;
                        }
                    };

                    let header = concat!(
                        "HTTP/1.1 200 OK\r\n",
                        "Content-Type: video/mp2t\r\n",
                        "Access-Control-Allow-Origin: *\r\n",
                        "Transfer-Encoding: chunked\r\n",
                        "Cache-Control: no-cache\r\n",
                        "Connection: close\r\n",
                        "\r\n"
                    );
                    if socket.write_all(header.as_bytes()).await.is_err() {
                        let mut child = child;
                        graceful_kill(&mut child, GRACEFUL_KILL_TIMEOUT).await;
                        return;
                    }

                    log::info!(
                        "[StreamProxy/remux] Normalizing MPEG-TS timestamps (AAC audio: {}, H.264 video: {}) for {}",
                        request.transcode_audio,
                        request.transcode_video && request.trusted,
                        redact_url(&url)
                    );
                    let forward = forward_playback_remux_as_chunked_stream(
                        &mut socket,
                        child,
                        &url,
                        telemetry.clone(),
                    )
                    .await;
                    drop(reservation);
                    if let Some(telemetry) = &telemetry {
                        telemetry.outcome(forward.outcome);
                    }
                    if forward.outcome != StreamForwardOutcome::DownstreamClosed {
                        let _ = finish_chunked_stream(&mut socket).await;
                    }
                    return;
                }

                // Non-reconnecting requests (such as ffprobe/ffmpeg probes)
                // reuse cached cookie-less streaming clients (direct with
                // `.no_proxy()` + `PublicOnlyDnsResolver`, or bounded explicit
                // `Proxy::all(proxy_url)` clients matched by a fresh
                // `SystemProxyRules` snapshot) and carry redirect cookies
                // locally per request. Reconnecting playback sessions isolate
                // cookies in a per-session `Arc<Jar>` shared across direct and
                // explicit-proxy hops.
                let mut session_clients = if reconnect {
                    match SessionProxyClients::new(accept_invalid_certs, allow_private) {
                        Ok(clients) => Some(clients),
                        Err(err) => {
                            log::error!(
                                "[StreamProxy] Failed to build upstream client for {}: {}",
                                redact_url(&url),
                                err.into_message()
                            );
                            let body = "Upstream proxy unavailable";
                            let response = format!(
                                "HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = socket.write_all(response.as_bytes()).await;
                            return;
                        }
                    }
                } else {
                    None
                };

                let carry_redirect_cookies = !reconnect;
                let response = match fetch_with_hop_validation_scoped(
                    &url,
                    allow_private,
                    &proxy_rules,
                    proxy_grant.as_ref(),
                    carry_redirect_cookies,
                    |target, proxy_url, destination| {
                        let client = if let Some(session) = session_clients.as_mut() {
                            session.client_for(proxy_url, destination)?
                        } else {
                            get_or_create_streaming_client(
                                state,
                                accept_invalid_certs,
                                allow_private,
                                proxy_url,
                                destination,
                            )?
                        };
                        Ok(client.get(target).header(USER_AGENT, user_agent.clone()))
                    },
                )
                .await
                {
                    Ok(resp) => resp,
                    Err(err) => {
                        let (status_line, body) = match &err {
                            SafeFetchError::Blocked => {
                                log::warn!(
                                    "[StreamProxy] Blocked redirect to private/local target for {}",
                                    redact_url(&url)
                                );
                                ("HTTP/1.1 403 Forbidden", "Target URL not allowed")
                            }
                            SafeFetchError::TooManyRedirects => {
                                log::warn!(
                                    "[StreamProxy] Too many redirects for {}",
                                    redact_url(&url)
                                );
                                ("HTTP/1.1 502 Bad Gateway", "Too many upstream redirects")
                            }
                            SafeFetchError::Unresolved => {
                                log::warn!(
                                    "[StreamProxy] Upstream host did not resolve for {}",
                                    redact_url(&url)
                                );
                                ("HTTP/1.1 502 Bad Gateway", "Upstream host not found")
                            }
                            SafeFetchError::InvalidProxy => {
                                log::warn!(
                                    "[StreamProxy] Rejected invalid upstream proxy configuration for {}",
                                    redact_url(&url)
                                );
                                ("HTTP/1.1 502 Bad Gateway", "Upstream proxy unavailable")
                            }
                            SafeFetchError::Request(err) => {
                                log::warn!(
                                    "[StreamProxy] Upstream request failed for {} ({})",
                                    redact_url(&url),
                                    reqwest_error_kind(err)
                                );
                                if err.is_timeout() {
                                    ("HTTP/1.1 504 Gateway Timeout", "Upstream request timed out")
                                } else {
                                    ("HTTP/1.1 502 Bad Gateway", "Upstream request failed")
                                }
                            }
                        };
                        if let Some(telemetry) = &telemetry {
                            telemetry.request_failure(&err);
                        }
                        let response = format!(
                            "{status_line}\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                        return;
                    }
                };

                let status = response.status();
                if !status.is_success()
                    && let Some(telemetry) = &telemetry
                {
                    telemetry.record("upstream_error");
                    telemetry.flush();
                }
                let content_type = response
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/octet-stream")
                    .to_string();

                // Write HTTP response headers
                let status_line = match status.canonical_reason() {
                    Some(reason) => format!("HTTP/1.1 {} {}\r\n", status.as_u16(), reason),
                    None => format!("HTTP/1.1 {}\r\n", status.as_u16()),
                };
                let header = format!(
                    "{}Content-Type: {}\r\n\
                     Access-Control-Allow-Origin: *\r\n\
                     Transfer-Encoding: chunked\r\n\
                     Cache-Control: no-cache\r\n\
                     Connection: close\r\n\
                     \r\n",
                    status_line, content_type
                );
                if socket.write_all(header.as_bytes()).await.is_err() {
                    return;
                }

                // Error responses are finite and should be delivered normally.
                // Only successful live bodies are safe to concatenate after an
                // upstream reconnect.
                if !reconnect || !status.is_success() {
                    let forward =
                        forward_response_as_chunked_stream(&mut socket, response, None).await;
                    if let Some(telemetry) = &telemetry
                        && status.is_success()
                    {
                        telemetry.outcome(forward.outcome);
                    }
                    let _ = finish_chunked_stream(&mut socket).await;
                    return;
                }

                let mut response = response;
                let mut pacer = TransportStreamPacer::new();
                pacer.telemetry = telemetry.clone();
                let mut reconnects = 0u32;
                let mut session_access = (allow_private, proxy_grant);
                let mut session_proxy_rules = proxy_rules;
                let mut consecutive_empty_attempts = 0u32;

                loop {
                    let forward =
                        forward_response_as_chunked_stream(&mut socket, response, Some(&mut pacer))
                            .await;
                    if let Some(telemetry) = &telemetry {
                        telemetry.outcome(forward.outcome);
                    }
                    if forward.outcome == StreamForwardOutcome::DownstreamClosed {
                        log::debug!(
                            "[StreamProxy] Downstream disconnected while streaming {}",
                            redact_url(&url)
                        );
                        return;
                    }

                    if forward.bytes_forwarded > 0 {
                        consecutive_empty_attempts = 0;
                    } else {
                        consecutive_empty_attempts = consecutive_empty_attempts.saturating_add(1);
                    }
                    reconnects = reconnects.saturating_add(1);

                    match forward.outcome {
                        StreamForwardOutcome::Completed => log::warn!(
                            "[StreamProxy] Upstream stream ended for {}; reconnecting (#{})",
                            redact_url(&url),
                            reconnects
                        ),
                        StreamForwardOutcome::UpstreamReadTimeout => log::warn!(
                            "[StreamProxy] Upstream stream stalled/timed out for {}; reconnecting (#{})",
                            redact_url(&url),
                            reconnects
                        ),
                        StreamForwardOutcome::UpstreamReadError(kind) => log::warn!(
                            "[StreamProxy] Upstream stream terminated for {} ({}); reconnecting (#{})",
                            redact_url(&url),
                            kind,
                            reconnects
                        ),
                        StreamForwardOutcome::DownstreamClosed => unreachable!(),
                    }

                    loop {
                        let delay = stream_reconnect_delay(consecutive_empty_attempts);
                        if !wait_for_stream_reconnect(&mut socket, delay).await {
                            log::debug!(
                                "[StreamProxy] Downstream closed while reconnecting {}",
                                redact_url(&url)
                            );
                            return;
                        }

                        if let Some(telemetry) = &telemetry {
                            telemetry.record("proxy_reconnect");
                            telemetry.flush();
                        }
                        let reconnect_proxy_rules = SystemProxyRules::from_system();
                        let next_response = async {
                            refresh_session_access(
                                &url,
                                request.trusted.then_some(STREAM_KEY.as_str()),
                                &mut session_proxy_rules,
                                &reconnect_proxy_rules,
                                &mut session_access,
                            )
                            .await?;
                            let (allow_private, grant) = &session_access;
                            session_clients
                                .as_mut()
                                .expect("reconnect session clients must exist")
                                .set_private_access(*allow_private)?;
                            fetch_with_hop_validation_scoped(
                                &url,
                                *allow_private,
                                &reconnect_proxy_rules,
                                grant.as_ref(),
                                false,
                                |target, proxy_url, destination| {
                                    let client = session_clients
                                        .as_mut()
                                        .expect("reconnect session clients must exist")
                                        .client_for(proxy_url, destination)?;
                                    Ok(client.get(target).header(USER_AGENT, user_agent.clone()))
                                },
                            )
                            .await
                        }
                        .await;
                        match next_response {
                            Ok(next_response) if next_response.status().is_success() => {
                                if let Some(telemetry) = &telemetry {
                                    telemetry.record("proxy_connected");
                                    telemetry.flush();
                                }
                                response = next_response;
                                break;
                            }
                            Ok(next_response) => {
                                if let Some(telemetry) = &telemetry {
                                    telemetry.record("upstream_error");
                                    telemetry.flush();
                                }
                                consecutive_empty_attempts =
                                    consecutive_empty_attempts.saturating_add(1);
                                log::warn!(
                                    "[StreamProxy] Reconnect for {} returned HTTP {}; retrying",
                                    redact_url(&url),
                                    next_response.status()
                                );
                            }
                            Err(err) => {
                                if let Some(telemetry) = &telemetry {
                                    telemetry.request_failure(&err);
                                }
                                consecutive_empty_attempts =
                                    consecutive_empty_attempts.saturating_add(1);
                                let kind = match &err {
                                    SafeFetchError::Blocked => "blocked target".to_string(),
                                    SafeFetchError::Unresolved => "DNS failure".to_string(),
                                    SafeFetchError::TooManyRedirects => {
                                        "too many redirects".to_string()
                                    }
                                    SafeFetchError::InvalidProxy => {
                                        "invalid proxy configuration".to_string()
                                    }
                                    SafeFetchError::Request(err) => {
                                        reqwest_error_kind(err).to_string()
                                    }
                                };
                                log::warn!(
                                    "[StreamProxy] Reconnect failed for {} ({kind}); retrying",
                                    redact_url(&url)
                                );
                            }
                        }
                    }
                }
            });
        }
    });

    Ok(port)
}

#[derive(Debug, PartialEq, Eq)]
struct StreamRequest {
    telemetry: Option<PlaybackTransportId>,
    url: String,
    /// Carries the app's key, so it was built by the app itself.
    trusted: bool,
    reconnect: bool,
    remux: bool,
    transcode_audio: bool,
    transcode_video: bool,
}

fn parse_stream_request(request: &str, key: &str) -> Option<StreamRequest> {
    let first_line = request.lines().next()?;
    // GET /stream?url=ENCODED HTTP/1.1
    let path = first_line.split_whitespace().nth(1)?;
    let url = Url::parse(&format!("http://localhost{path}")).ok()?;
    let mut upstream_url = None;
    let mut reconnect = false;
    let mut remux = false;
    let mut transcode_audio = false;
    let mut transcode_video = false;
    let mut session_id = None;
    let mut attempt = None;
    let mut trusted = false;
    for (name, value) in url.query_pairs() {
        match name.as_ref() {
            "session"
                if value.len() <= 64
                    && !value.is_empty()
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-') =>
            {
                session_id = Some(value.into_owned())
            }
            "attempt" => attempt = value.parse::<u32>().ok(),
            "key" => trusted = value == key,
            "url" => upstream_url = Some(value.into_owned()),
            "reconnect" => reconnect = value == "1" || value.eq_ignore_ascii_case("true"),
            "remux" => remux = value == "1" || value.eq_ignore_ascii_case("true"),
            "transcode_audio" => {
                transcode_audio = value == "1" || value.eq_ignore_ascii_case("true")
            }
            "transcode_video" => {
                transcode_video = value == "1" || value.eq_ignore_ascii_case("true")
            }
            _ => {}
        }
    }
    upstream_url.map(|url| StreamRequest {
        telemetry: session_id
            .zip(attempt)
            .map(|(session_id, attempt)| PlaybackTransportId {
                session_id,
                attempt,
            }),
        url,
        trusted,
        reconnect,
        remux,
        transcode_audio,
        transcode_video,
    })
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn proxy_remux_blocks_thumbnail_until_upstream_and_process_exit() {
        use crate::engine::host::HeadlessHost;

        let host = HeadlessHost::new(std::env::temp_dir(), Default::default(), |_, _| {});
        if std::process::Command::new(resolve_binary(&host, "ffmpeg"))
            .arg("-version")
            .output()
            .is_err()
        {
            eprintln!("Skipping remux lifecycle test: optional ffmpeg is unavailable");
            return;
        }
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = start_streaming_proxy(host.share()).await.unwrap();
        let url = format!("http://{}/archive.ts", upstream.local_addr().unwrap());
        let mut request = url::Url::parse(&format!("http://127.0.0.1:{port}/stream")).unwrap();
        request.query_pairs_mut().extend_pairs([
            ("url", url.as_str()),
            ("remux", "1"),
            ("key", STREAM_KEY.as_str()),
        ]);
        let response = reqwest::Client::new()
            .get(request)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());
        let (mut provider, _) = tokio::time::timeout(Duration::from_secs(5), upstream.accept())
            .await
            .unwrap()
            .unwrap();
        crate::engine::proxy_common::read_http_request_head(&mut provider, 8192)
            .await
            .unwrap();
        drop(response);
        host.app_state().clear_playback_capture_window("player");
        assert!(
            host.app_state()
                .try_playback_capture("thumbnail")
                .await
                .is_none()
        );
        provider
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        drop(provider);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if host
                    .app_state()
                    .try_playback_capture("thumbnail")
                    .await
                    .is_some()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("remux process should release its reservation after exit");
    }

    #[tokio::test]
    async fn capture_proxy_preserves_redirected_manifest_content_type() {
        use crate::engine::host::HeadlessHost;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let manifest = "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://example.com/segment.ts\n#EXT-X-ENDLIST\n";
        let server = tokio::spawn(async move {
            for redirect in [true, false] {
                let (mut socket, _) = listener.accept().await.unwrap();
                crate::engine::proxy_common::read_http_request_head(&mut socket, 8192)
                    .await
                    .unwrap();
                let response = if redirect {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{address}/live.m3u8\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{manifest}",
                        manifest.len()
                    )
                };
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let host = HeadlessHost::new(std::env::temp_dir(), Default::default(), |_, _| {});
        let proxy = start_capture_proxy(&host, &format!("http://{address}/live.ts"))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(2), reqwest::get(&proxy.url))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            response.headers()[CONTENT_TYPE],
            "application/vnd.apple.mpegurl"
        );
        assert_eq!(response.text().await.unwrap(), manifest);
        proxy.close().await;
        server.await.unwrap();
    }

    #[tokio::test]
    async fn capture_proxy_close_drops_stalled_upstreams_before_returning() {
        use crate::engine::host::HeadlessHost;

        for send_headers in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let upstream = format!("http://{}/live.ts", listener.local_addr().unwrap());
            let (requested, request_seen) = tokio::sync::oneshot::channel();
            let (responded, response_seen) = tokio::sync::oneshot::channel();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                crate::engine::proxy_common::read_http_request_head(&mut socket, 8192)
                    .await
                    .unwrap();
                requested.send(()).unwrap();
                if send_headers {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ndata\r\n",
                        )
                        .await
                        .unwrap();
                }
                responded.send(()).unwrap();
                let mut byte = [0u8; 1];
                // The upstream sends no more data, so a detached reader would
                // hold this connection until its 15-second timeout.
                match socket.read(&mut byte).await {
                    Ok(0) | Err(_) => {}
                    other => panic!("expected upstream disconnect, got {other:?}"),
                }
            });
            let host = HeadlessHost::new(std::env::temp_dir(), Default::default(), |_, _| {});
            let proxy = start_capture_proxy(&host, &upstream).await.unwrap();
            let url = proxy.url.clone();
            let downstream = tokio::spawn(async move {
                let result = reqwest::get(url).await;
                if let Ok(response) = result {
                    let _ = response.bytes().await;
                }
            });
            tokio::time::timeout(Duration::from_secs(2), request_seen)
                .await
                .unwrap()
                .unwrap();
            response_seen.await.unwrap();
            proxy.close().await;
            tokio::time::timeout(Duration::from_secs(1), server)
                .await
                .unwrap()
                .unwrap();
            tokio::time::timeout(Duration::from_secs(1), downstream)
                .await
                .unwrap()
                .unwrap();
        }
    }

    fn run_timestamp_filter(inject: &str, format: &str) -> Option<std::process::Output> {
        let input_clock = "setts=pts=101+N+mod(N\\,3):dts=100+N:duration=1";
        let filter = format!(
            "{input_clock},{inject},{}",
            super::CONTIGUOUS_VIDEO_TIMESTAMPS
        );
        let configured_binary = std::env::var_os("FFMPEG_TEST_BINARY");
        let output =
            std::process::Command::new(configured_binary.as_deref().unwrap_or("ffmpeg".as_ref()))
                .args([
                    "-hide_banner",
                    "-loglevel",
                    "warning",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=black:s=16x16:r=25",
                    "-frames:v",
                    "4",
                    "-c:v",
                    "mpeg2video",
                    "-bsf:v",
                    &filter,
                    "-f",
                    format,
                    "pipe:1",
                ])
                .output();
        let output = match output {
            Err(error)
                if configured_binary.is_none() && error.kind() == std::io::ErrorKind::NotFound =>
            {
                eprintln!("Skipping timestamp integration test: optional ffmpeg is not in PATH");
                return None;
            }
            other => other.expect("failed to launch ffmpeg for timestamp test"),
        };
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Some(output)
    }

    #[test]
    fn video_clock_recovers_zero_durations_without_preserving_discontinuities() {
        // MPEG-TS uses 90 kHz ticks: 3,600 ticks per frame at 25 fps.
        for (jump, missing_dts) in [(0, false), (180_000, false), (-180_000, false), (0, true)] {
            let clock = format!("90000+N*3600+if(gte(N\\,2)\\,{jump}\\,0)");
            let input_dts = if missing_dts {
                format!("if(eq(N\\,2)\\,NOPTS\\,{clock})")
            } else {
                clock.clone()
            };
            let inject = format!(
                "setts=pts=PTS:dts=DTS:time_base=1/90000,setts=pts={clock}+1800:dts={input_dts}:duration=0"
            );
            let Some(output) = run_timestamp_filter(&inject, "framecrc") else {
                return;
            };
            let text = String::from_utf8(output.stdout).unwrap();
            let packets: Vec<_> = text.lines().filter(|line| !line.starts_with('#')).collect();
            assert_eq!(packets.len(), 4);
            for (n, packet) in packets.iter().enumerate() {
                let fields: Vec<_> = packet.split(',').map(str::trim).collect();
                let dts: i64 = fields[1].parse().unwrap();
                let pts: i64 = fields[2].parse().unwrap();
                let duration: i64 = fields[3].parse().unwrap();
                assert_eq!(dts, n as i64 * 3600, "jump={jump}: {packet}");
                let offset = if missing_dts && n == 2 { 0 } else { 1800 };
                assert_eq!(pts - dts, offset, "jump={jump}: {packet}");
                assert_eq!(duration, 3600, "jump={jump}: {packet}");
            }
        }
    }

    #[test]
    fn video_clock_preserves_known_offsets_and_repairs_missing_timestamps() {
        // Include first-packet and mid-stream gaps, plus a complete clock with
        // reordered presentation timestamps (the offsets B-frames depend on).
        for missing_packet in [None, Some(0), Some(1)] {
            for missing_fields in ["pts", "dts", "both"] {
                let inject = match missing_packet {
                    None => "null".to_string(),
                    Some(n) => {
                        let pts = format!("pts=if(eq(N\\,{n})\\,NOPTS\\,PTS)");
                        let dts = format!("dts=if(eq(N\\,{n})\\,NOPTS\\,DTS)");
                        match missing_fields {
                            "pts" => format!("setts={pts}"),
                            "dts" => format!("setts=pts=PTS:{dts}"),
                            _ => format!("setts={pts}:{dts}"),
                        }
                    }
                };
                let Some(output) = run_timestamp_filter(&inject, "framecrc") else {
                    return;
                };
                let text = String::from_utf8(output.stdout).unwrap();
                let packets: Vec<_> = text.lines().filter(|line| !line.starts_with('#')).collect();
                assert_eq!(packets.len(), 4);
                for (n, packet) in packets.iter().enumerate() {
                    let fields: Vec<_> = packet.split(',').map(str::trim).collect();
                    let dts: i64 = fields[1].parse().unwrap();
                    let pts: i64 = fields[2].parse().unwrap();
                    assert_eq!(dts, n as i64, "{missing_fields}: {packet}");
                    let expected_pts = if missing_packet == Some(n) {
                        n as i64 // Unknown composition offset falls back to the decode clock.
                    } else {
                        (n + 1 + n % 3) as i64
                    };
                    assert_eq!(pts, expected_pts, "{missing_fields}: {packet}");
                }
                let muxed = run_timestamp_filter(&inject, "mpegts")
                    .expect("ffmpeg disappeared during timestamp test");
                assert!(!muxed.stdout.is_empty());
                assert!(
                    !String::from_utf8_lossy(&muxed.stderr).contains("Invalid DTS"),
                    "{}",
                    String::from_utf8_lossy(&muxed.stderr)
                );
            }
        }
    }

    #[test]
    fn manifest_request_served_media_detects_ts_redirects_only() {
        use super::manifest_request_served_media;
        let m3u8 = "http://panel/timeshift/u/p/60/2026-09-03:21-00/1.m3u8";
        assert!(manifest_request_served_media(
            m3u8,
            "video/mp2t",
            "http://cdn/hls/abc/2026-09-03:21-00.ts?token=1"
        ));
        assert!(manifest_request_served_media(
            m3u8,
            "",
            "http://cdn/hls/abc/2026-09-03:21-00.ts"
        ));
        // A real playlist answer, whatever the content type.
        assert!(!manifest_request_served_media(
            m3u8,
            "application/octet-stream",
            m3u8
        ));
        assert!(!manifest_request_served_media(
            m3u8,
            "application/vnd.apple.mpegurl",
            "http://cdn/variant.ts"
        ));
        // Segment requests are media by design.
        assert!(!manifest_request_served_media(
            "http://cdn/seg1.ts",
            "video/mp2t",
            "http://cdn/seg1.ts"
        ));
    }

    use super::*;
    use std::time::{Duration, Instant};
    use tokio::io::AsyncReadExt;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    #[derive(Clone)]
    struct TestStreamChunk {
        body: Vec<u8>,
        delay_after: Duration,
    }

    async fn spawn_chunked_upstream(
        chunks: Vec<TestStreamChunk>,
        tail_delay: Duration,
    ) -> (String, tokio::task::JoinHandle<()>) {
        spawn_delayed_chunked_upstream(Duration::ZERO, chunks, tail_delay).await
    }

    async fn spawn_delayed_chunked_upstream(
        initial_delay: Duration,
        chunks: Vec<TestStreamChunk>,
        tail_delay: Duration,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test listener should bind");
        let addr = listener
            .local_addr()
            .expect("listener should have local addr");

        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("server should accept");
            let mut request_buf = vec![0u8; 8192];
            let _ = socket.read(&mut request_buf).await;

            let headers = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: video/mp2t\r\n",
                "Transfer-Encoding: chunked\r\n",
                "Connection: close\r\n",
                "\r\n"
            );
            socket
                .write_all(headers.as_bytes())
                .await
                .expect("server should write headers");

            if !initial_delay.is_zero() {
                tokio::time::sleep(initial_delay).await;
            }
            for chunk in chunks {
                let size_line = format!("{:x}\r\n", chunk.body.len());
                if socket.write_all(size_line.as_bytes()).await.is_err() {
                    return;
                }
                if socket.write_all(&chunk.body).await.is_err() {
                    return;
                }
                if socket.write_all(b"\r\n").await.is_err() {
                    return;
                }
                if !chunk.delay_after.is_zero() {
                    tokio::time::sleep(chunk.delay_after).await;
                }
            }

            if !tail_delay.is_zero() {
                tokio::time::sleep(tail_delay).await;
            }

            let _ = socket.write_all(b"0\r\n\r\n").await;
            let _ = socket.shutdown().await;
        });

        (format!("http://{addr}"), handle)
    }

    #[test]
    fn encode_decode_roundtrip() {
        let urls = [
            "http://example.com/live/stream.m3u8",
            "https://iptv.server:8080/live/channel?token=abc123&key=xyz",
            "http://192.168.1.1:25461/live/user/pass/12345.ts",
            "http://example.com/path with spaces/stream.m3u8",
            "https://cdn.example.com/hls/4K/master.m3u8#t=0",
        ];
        for url in urls {
            let encoded = encode_proxy_url(url);
            let decoded = decode_proxy_url(&encoded);
            assert_eq!(decoded.as_deref(), Some(url), "roundtrip failed for: {url}");
        }
    }

    #[test]
    fn decode_invalid_base64_returns_none() {
        assert!(decode_proxy_url("!!!invalid!!!").is_none());
    }

    #[test]
    fn redact_url_hides_xtream_path_credentials() {
        assert_eq!(
            redact_url("http://provider.example/live/user-name/pass-word/12345.ts"),
            "http://provider.example/live/***/***/12345.ts"
        );
        assert_eq!(
            redact_url("https://provider.example/user/pass/67890?token=secret"),
            "https://provider.example/***/***/67890?***"
        );
        assert_eq!(
            redact_url(
                "https://provider.example/prefix/timeshift/user-name/pass-word/120/2026-08-29:12-00/12345.m3u8"
            ),
            "https://provider.example/prefix/timeshift/***/***/120/2026-08-29:12-00/12345.m3u8"
        );
    }

    #[test]
    fn build_streaming_proxy_url_percent_encodes_original_url() {
        assert_eq!(
            build_streaming_proxy_url(
                61234,
                "http://example.com/live/123.ts?token=a+b&name=V SPORT"
            ),
            format!(
                "http://127.0.0.1:61234/stream?key={}&url=http%3A%2F%2Fexample.com%2Flive%2F123.ts%3Ftoken%3Da%2Bb%26name%3DV+SPORT",
                *STREAM_KEY
            )
        );
    }

    #[test]
    fn rewrite_m3u8_relative_segment_urls() {
        let manifest = "\
#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
segment-001.ts
#EXTINF:4.0,
segment-002.ts
";
        let base = "http://iptv.example.com/live/720p/index.m3u8";
        let result = rewrite_m3u8_manifest(manifest, base, None);

        // Segments should be resolved and encoded
        let expected_seg1 = format!(
            "streamproxy://localhost/{}",
            encode_proxy_url("http://iptv.example.com/live/720p/segment-001.ts")
        );
        let expected_seg2 = format!(
            "streamproxy://localhost/{}",
            encode_proxy_url("http://iptv.example.com/live/720p/segment-002.ts")
        );
        assert!(
            result.contains(&expected_seg1),
            "segment-001 not rewritten:\n{result}"
        );
        assert!(
            result.contains(&expected_seg2),
            "segment-002 not rewritten:\n{result}"
        );
        // Tags should be preserved
        assert!(result.contains("#EXTM3U"));
        assert!(result.contains("#EXT-X-TARGETDURATION:4"));
    }

    #[test]
    fn rewrite_m3u8_absolute_urls() {
        let manifest = "\
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
https://cdn.example.com/hls/1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
https://cdn.example.com/hls/720p/index.m3u8
";
        let base = "https://origin.example.com/master.m3u8";
        let result = rewrite_m3u8_manifest(manifest, base, None);

        let expected_1080 = format!(
            "streamproxy://localhost/{}",
            encode_proxy_url("https://cdn.example.com/hls/1080p/index.m3u8")
        );
        assert!(
            result.contains(&expected_1080),
            "absolute URL not rewritten:\n{result}"
        );
    }

    #[test]
    fn rewrite_m3u8_ext_x_key_uri() {
        let manifest = "\
#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI=\"https://keys.example.com/key?id=1\"
#EXTINF:4.0,
segment-001.ts
";
        let base = "http://example.com/live/index.m3u8";
        let result = rewrite_m3u8_manifest(manifest, base, None);

        let expected_key = format!(
            "streamproxy://localhost/{}",
            encode_proxy_url("https://keys.example.com/key?id=1")
        );
        assert!(
            result.contains(&expected_key),
            "EXT-X-KEY URI not rewritten:\n{result}"
        );
    }

    #[test]
    fn rewrite_m3u8_ext_x_map_uri() {
        let manifest = "\
#EXTM3U
#EXT-X-MAP:URI=\"init.mp4\",BYTERANGE=\"1024@0\"
#EXTINF:4.0,
segment-001.m4s
";
        let base = "http://example.com/hls/index.m3u8";
        let result = rewrite_m3u8_manifest(manifest, base, None);

        let expected_map = format!(
            "streamproxy://localhost/{}",
            encode_proxy_url("http://example.com/hls/init.mp4")
        );
        assert!(
            result.contains(&expected_map),
            "EXT-X-MAP URI not rewritten:\n{result}"
        );
        // BYTERANGE should be preserved
        assert!(
            result.contains("BYTERANGE="),
            "BYTERANGE attribute lost:\n{result}"
        );
    }

    #[test]
    fn rewrite_preserves_empty_lines_and_comments() {
        let manifest = "\
#EXTM3U
# This is a comment
#EXT-X-VERSION:3

#EXTINF:4.0,
segment.ts
";
        let base = "http://example.com/index.m3u8";
        let result = rewrite_m3u8_manifest(manifest, base, None);

        assert!(result.contains("# This is a comment"));
        assert!(result.contains("#EXT-X-VERSION:3"));
    }

    #[test]
    fn is_m3u8_by_content_type() {
        assert!(is_m3u8_response(
            "application/vnd.apple.mpegurl",
            "http://example.com/stream"
        ));
        assert!(is_m3u8_response(
            "application/x-mpegurl",
            "http://example.com/stream"
        ));
        assert!(!is_m3u8_response(
            "video/mp2t",
            "http://example.com/segment.ts"
        ));
    }

    #[test]
    fn is_m3u8_by_url_extension() {
        assert!(is_m3u8_response(
            "application/octet-stream",
            "http://example.com/live.m3u8"
        ));
        assert!(is_m3u8_response(
            "text/plain",
            "http://example.com/live.m3u8?token=abc"
        ));
        assert!(!is_m3u8_response(
            "text/plain",
            "http://example.com/segment.ts"
        ));
    }

    #[test]
    fn parse_stream_request_decodes_percent_encoded_utf8() {
        let request = "GET /stream?url=https%3A%2F%2Fexample.com%2Fstr%C3%B8m%3Ftoken%3Dabc%2B123 HTTP/1.1\r\nHost: localhost\r\n\r\n";
        assert_eq!(
            parse_stream_request(request, "k"),
            Some(StreamRequest {
                telemetry: None,
                url: "https://example.com/strøm?token=abc+123".to_string(),
                trusted: false,
                reconnect: false,
                remux: false,
                transcode_audio: false,
                transcode_video: false,
            })
        );
    }

    #[test]
    fn playback_transport_correlation_accepts_only_bounded_safe_ids() {
        let valid = parse_stream_request("GET /stream?url=https%3A%2F%2Fexample.com%2Flive.ts&session=session-1&attempt=2 HTTP/1.1", "k").unwrap();
        assert_eq!(valid.telemetry.unwrap().attempt, 2);
        for suffix in [
            "session=https%3A%2F%2Fuser%3Asecret%40host&attempt=2",
            "session=session-1&attempt=invalid",
            "session=session-1",
        ] {
            let request =
                format!("GET /stream?url=https%3A%2F%2Fexample.com%2Flive.ts&{suffix} HTTP/1.1");
            assert!(
                parse_stream_request(&request, "k")
                    .unwrap()
                    .telemetry
                    .is_none()
            );
        }
    }

    #[test]
    fn parse_stream_request_enables_opt_in_reconnect() {
        let request = "GET /stream?url=https%3A%2F%2Fexample.com%2Flive.ts&reconnect=1 HTTP/1.1\r\nHost: localhost\r\n\r\n";
        assert_eq!(
            parse_stream_request(request, "k"),
            Some(StreamRequest {
                telemetry: None,
                url: "https://example.com/live.ts".to_string(),
                trusted: false,
                reconnect: true,
                remux: false,
                transcode_audio: false,
                transcode_video: false,
            })
        );
    }

    #[test]
    fn parse_stream_request_enables_opt_in_remux() {
        let request = "GET /stream?url=https%3A%2F%2Fexample.com%2Flive.ts&reconnect=1&remux=true&transcode_audio=1&transcode_video=true HTTP/1.1\r\nHost: localhost\r\n\r\n";
        assert_eq!(
            parse_stream_request(request, "k"),
            Some(StreamRequest {
                telemetry: None,
                url: "https://example.com/live.ts".to_string(),
                trusted: false,
                reconnect: true,
                remux: true,
                transcode_audio: true,
                transcode_video: true,
            })
        );
    }

    #[tokio::test]
    async fn forward_response_as_chunked_stream_allows_long_lived_streams_without_total_timeout() {
        let read_timeout = Duration::from_millis(250);
        let simulated_old_total_timeout = Duration::from_millis(300);
        let chunks = vec![
            TestStreamChunk {
                body: vec![0x01; 64],
                delay_after: Duration::from_millis(140),
            },
            TestStreamChunk {
                body: vec![0x02; 64],
                delay_after: Duration::from_millis(140),
            },
            TestStreamChunk {
                body: vec![0x03; 64],
                delay_after: Duration::from_millis(140),
            },
        ];
        let (url, server_handle) = spawn_chunked_upstream(chunks, Duration::ZERO).await;
        let client = build_proxy_client(
            false,
            true,
            None,
            Some(Arc::new(Jar::default())),
            Duration::from_secs(1),
            read_timeout,
        )
        .expect("client should build");
        let response = client
            .get(&url)
            .send()
            .await
            .expect("stream request should succeed");

        let started = Instant::now();
        let mut sink = tokio::io::sink();
        let result = forward_response_as_chunked_stream(&mut sink, response, None).await;
        let elapsed = started.elapsed();

        assert_eq!(result.outcome, StreamForwardOutcome::Completed);
        assert_eq!(result.bytes_forwarded, 192);
        assert!(
            elapsed > simulated_old_total_timeout,
            "stream completed too quickly to cover the old timeout window: {:?}",
            elapsed
        );

        server_handle.await.expect("server task should finish");
    }

    #[tokio::test]
    async fn forward_response_allows_slow_first_bytes_then_uses_steady_timeout() {
        let steady_timeout = Duration::from_millis(80);
        let startup_timeout = Duration::from_millis(250);
        let initial_delay = Duration::from_millis(150);
        let chunks = vec![TestStreamChunk {
            body: vec![0xAA; 64],
            delay_after: Duration::ZERO,
        }];
        let (url, server_handle) =
            spawn_delayed_chunked_upstream(initial_delay, chunks, Duration::from_millis(150)).await;
        let client = build_proxy_client(
            false,
            true,
            None,
            Some(Arc::new(Jar::default())),
            Duration::from_secs(1),
            Duration::from_secs(1),
        )
        .expect("client should build");
        let started = Instant::now();
        let response = client
            .get(&url)
            .send()
            .await
            .expect("stream request should succeed");

        let mut sink = tokio::io::sink();
        let result = forward_response_as_chunked_stream_with_timeouts(
            &mut sink,
            response,
            None,
            startup_timeout,
            steady_timeout,
        )
        .await;

        assert_eq!(result.outcome, StreamForwardOutcome::UpstreamReadTimeout);
        assert_eq!(result.bytes_forwarded, 64);
        assert!(
            started.elapsed() >= initial_delay + steady_timeout,
            "first media bytes were rejected using the steady-state timeout"
        );

        server_handle.await.expect("server task should finish");
    }

    #[tokio::test]
    async fn forward_response_as_chunked_stream_times_out_when_upstream_stalls() {
        let read_timeout = Duration::from_millis(120);
        let chunks = vec![TestStreamChunk {
            body: vec![0xAA; 64],
            delay_after: Duration::ZERO,
        }];
        let (url, server_handle) = spawn_chunked_upstream(chunks, Duration::from_millis(250)).await;
        let client = build_proxy_client(
            false,
            true,
            None,
            Some(Arc::new(Jar::default())),
            Duration::from_secs(1),
            read_timeout,
        )
        .expect("client should build");
        let response = client
            .get(&url)
            .send()
            .await
            .expect("stream request should succeed");

        let mut sink = tokio::io::sink();
        let result = forward_response_as_chunked_stream(&mut sink, response, None).await;

        assert_eq!(result.outcome, StreamForwardOutcome::UpstreamReadTimeout);
        assert_eq!(result.bytes_forwarded, 64);

        server_handle.await.expect("server task should finish");
    }

    #[tokio::test]
    async fn reconnected_upstreams_share_one_downstream_chunked_response() {
        let (first_url, first_server) = spawn_chunked_upstream(
            vec![TestStreamChunk {
                body: vec![0x01, 0x02],
                delay_after: Duration::ZERO,
            }],
            Duration::ZERO,
        )
        .await;
        let (second_url, second_server) = spawn_chunked_upstream(
            vec![TestStreamChunk {
                body: vec![0x03, 0x04, 0x05],
                delay_after: Duration::ZERO,
            }],
            Duration::ZERO,
        )
        .await;
        let client = build_proxy_client(
            false,
            true,
            None,
            Some(Arc::new(Jar::default())),
            Duration::from_secs(1),
            Duration::from_secs(1),
        )
        .expect("client should build");
        let first_response = client.get(&first_url).send().await.unwrap();
        let second_response = client.get(&second_url).send().await.unwrap();
        let mut downstream = Vec::new();

        let first = forward_response_as_chunked_stream(&mut downstream, first_response, None).await;
        let second =
            forward_response_as_chunked_stream(&mut downstream, second_response, None).await;
        assert!(finish_chunked_stream(&mut downstream).await);

        assert_eq!(first.bytes_forwarded, 2);
        assert_eq!(second.bytes_forwarded, 3);
        assert_eq!(
            downstream,
            b"2\r\n\x01\x02\r\n3\r\n\x03\x04\x05\r\n0\r\n\r\n"
        );
        first_server.await.expect("first server task should finish");
        second_server
            .await
            .expect("second server task should finish");
    }

    #[test]
    fn reconnect_delay_backs_off_and_caps() {
        assert_eq!(stream_reconnect_delay(0), Duration::from_millis(500));
        assert_eq!(stream_reconnect_delay(1), Duration::from_secs(1));
        assert_eq!(stream_reconnect_delay(3), Duration::from_secs(4));
        assert_eq!(stream_reconnect_delay(8), Duration::from_secs(5));
    }

    #[test]
    fn parses_mpeg_ts_program_clock_reference() {
        let pcr_base = 123_456_789u64;
        let pcr_extension = 42u64;
        let mut packet = vec![0xff; MPEG_TS_PACKET_SIZE];
        packet[0] = 0x47;
        packet[1] = 0x01;
        packet[2] = 0x00;
        packet[3] = 0x20;
        packet[4] = 7;
        packet[5] = 0x10;
        packet[6] = (pcr_base >> 25) as u8;
        packet[7] = (pcr_base >> 17) as u8;
        packet[8] = (pcr_base >> 9) as u8;
        packet[9] = (pcr_base >> 1) as u8;
        packet[10] = (((pcr_base & 1) << 7) | 0x7e | (pcr_extension >> 8)) as u8;
        packet[11] = pcr_extension as u8;

        assert_eq!(
            transport_stream_packet_pcr(&packet),
            Some(pcr_base * 300 + pcr_extension)
        );
        assert_eq!(
            duration_from_pcr_ticks(MPEG_TS_PCR_TICKS_PER_SECOND),
            Duration::from_secs(1)
        );
    }

    #[test]
    fn pcr_discontinuity_preserves_accumulated_pacing_budget() {
        let make_payload = |milliseconds: &[u64]| {
            let mut payload = Vec::with_capacity(milliseconds.len() * MPEG_TS_PACKET_SIZE);
            for millisecond in milliseconds {
                let pcr_base = millisecond * 90;
                let mut packet = vec![0xff; MPEG_TS_PACKET_SIZE];
                packet[0] = 0x47;
                packet[1] = 0x01;
                packet[2] = 0x00;
                packet[3] = 0x20;
                packet[4] = 7;
                packet[5] = 0x10;
                packet[6] = (pcr_base >> 25) as u8;
                packet[7] = (pcr_base >> 17) as u8;
                packet[8] = (pcr_base >> 9) as u8;
                packet[9] = (pcr_base >> 1) as u8;
                packet[10] = (((pcr_base & 1) << 7) | 0x7e) as u8;
                packet[11] = 0;
                payload.extend_from_slice(&packet);
            }
            payload
        };

        let mut pacer = TransportStreamPacer::new();
        assert_eq!(
            pacer.delay_for_payload(&make_payload(&[0, 0, 0])),
            Duration::ZERO
        );
        for step in 1..=360 {
            let milliseconds = step * 250;
            assert_eq!(
                pacer
                    .delay_for_payload(&make_payload(&[milliseconds, milliseconds, milliseconds,])),
                Duration::ZERO
            );
        }
        let first_delay = pacer.delay_for_payload(&make_payload(&[90_250, 90_250, 90_250]));
        assert!(first_delay > Duration::from_millis(200));
        pacer.wall_anchor = pacer.wall_anchor.map(|anchor| anchor - first_delay);

        let second_delay = pacer.delay_for_payload(&make_payload(&[90_500, 90_500, 90_500]));
        assert!(second_delay > Duration::from_millis(200));
        pacer.wall_anchor = pacer.wall_anchor.map(|anchor| anchor - second_delay);

        assert_eq!(
            pacer.delay_for_payload(&make_payload(&[200_000, 200_000, 200_000])),
            Duration::ZERO
        );
        assert!(
            pacer.delay_for_payload(&make_payload(&[200_250, 200_250, 200_250]))
                > Duration::from_millis(200)
        );
        assert_eq!(pacer.reanchor_count, 0);
    }

    #[test]
    fn pcr_pacer_reanchors_instead_of_returning_a_starvation_delay() {
        let make_payload = |milliseconds: &[u64]| {
            let mut payload = Vec::with_capacity(milliseconds.len() * MPEG_TS_PACKET_SIZE);
            for millisecond in milliseconds {
                let pcr_base = millisecond * 90;
                let mut packet = vec![0xff; MPEG_TS_PACKET_SIZE];
                packet[0] = 0x47;
                packet[1] = 0x01;
                packet[2] = 0x00;
                packet[3] = 0x20;
                packet[4] = 7;
                packet[5] = 0x10;
                packet[6] = (pcr_base >> 25) as u8;
                packet[7] = (pcr_base >> 17) as u8;
                packet[8] = (pcr_base >> 9) as u8;
                packet[9] = (pcr_base >> 1) as u8;
                packet[10] = (((pcr_base & 1) << 7) | 0x7e) as u8;
                packet[11] = 0;
                payload.extend_from_slice(&packet);
            }
            payload
        };

        let mut pacer = TransportStreamPacer::new();
        assert_eq!(
            pacer.delay_for_payload(&make_payload(&[0, 0, 0])),
            Duration::ZERO
        );
        for step in 1..=360 {
            let milliseconds = step * 250;
            assert_eq!(
                pacer
                    .delay_for_payload(&make_payload(&[milliseconds, milliseconds, milliseconds,])),
                Duration::ZERO
            );
        }
        assert!(
            pacer.delay_for_payload(&make_payload(&[90_250, 90_250, 90_250]))
                > Duration::from_millis(200)
        );
        for step in 362..=380 {
            let milliseconds = step * 250;
            assert!(
                !pacer
                    .delay_for_payload(&make_payload(&[milliseconds, milliseconds, milliseconds,]))
                    .is_zero()
            );
        }
        assert_eq!(
            pacer.delay_for_payload(&make_payload(&[95_250, 95_250, 95_250])),
            Duration::ZERO
        );
        assert_eq!(pacer.reanchor_count, 1);
        assert_eq!(
            pacer.media_elapsed_ticks,
            duration_to_pcr_ticks(pacer.max_lead)
        );

        let resumed_delay = pacer.delay_for_payload(&make_payload(&[95_500, 95_500, 95_500]));
        assert!(resumed_delay > Duration::from_millis(200));
        assert!(resumed_delay <= STREAM_PACER_MAX_DELAY);
    }

    #[test]
    fn parse_stream_request_trusts_only_the_app_key() {
        let trusted = |query: &str| {
            parse_stream_request(
                &format!("GET /stream?url=http%3A%2F%2F192.168.1.5%2Flive.ts{query} HTTP/1.1"),
                "app-key",
            )
            .unwrap()
            .trusted
        };
        assert!(trusted("&key=app-key"));
        assert!(!trusted("&key=other"));
        assert!(!trusted(""));
    }

    #[tokio::test]
    async fn hop_validation_allows_private_targets_only_when_trusted() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/live.ts", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut [0u8; 1024]).await;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
        });
        let client = reqwest::Client::new();

        let untrusted = allows_private_hosts(&url, false).await;
        let blocked = fetch_with_hop_validation(&url, untrusted, |target| client.get(target)).await;
        assert!(matches!(blocked, Err(SafeFetchError::Blocked)));

        let trusted = allows_private_hosts(&url, true).await;
        let fetched = fetch_with_hop_validation(&url, trusted, |target| client.get(target)).await;
        assert_eq!(
            fetched.ok().map(|response| response.status().as_u16()),
            Some(200)
        );
    }

    #[tokio::test]
    async fn unresolvable_hosts_report_dns_failure_not_a_private_target() {
        let client = reqwest::Client::new();
        // `.invalid` never resolves (RFC 2606).
        let error = fetch_with_hop_validation("http://missing.invalid/live.ts", false, |target| {
            client.get(target)
        })
        .await
        .expect_err("an unresolvable host must not be fetched");
        assert!(matches!(error, SafeFetchError::Unresolved));
        assert_eq!(error.into_message(), "DNS failure");
    }

    #[tokio::test]
    async fn trusted_requests_stay_public_for_public_urls_and_http_only() {
        // A public URL keeps every hop checked, so it cannot redirect inward.
        assert!(!allows_private_hosts("http://8.8.8.8/live.ts", true).await);
        // Private access never extends to other schemes.
        let file = "file:///etc/passwd";
        assert!(!is_safe_upstream_url(file, allows_private_hosts(file, true).await).await);
    }

    #[test]
    fn rewrite_m3u8_passes_the_key_only_when_given() {
        let manifest = "#EXTM3U\n#EXTINF:6,\nhttp://192.168.1.5/seg.ts\n";
        let segment = encode_proxy_url("http://192.168.1.5/seg.ts");
        assert!(
            rewrite_m3u8_manifest(manifest, "http://192.168.1.5/live.m3u8", Some("k"))
                .contains(&format!("streamproxy://localhost/k/{segment}"))
        );
        assert!(
            rewrite_m3u8_manifest(manifest, "http://example.com/live.m3u8", None)
                .contains(&format!("streamproxy://localhost/{segment}"))
        );
    }

    #[tokio::test]
    async fn is_safe_upstream_blocks_private_ranges_and_ipv6() {
        assert!(!is_safe_upstream_url("http://localhost/", false).await);
        assert!(!is_safe_upstream_url("http://127.0.0.1/", false).await);
        assert!(!is_safe_upstream_url("http://10.0.0.1/", false).await);
        assert!(!is_safe_upstream_url("http://172.16.0.1/", false).await);
        assert!(!is_safe_upstream_url("http://192.168.1.1/", false).await);
        assert!(!is_safe_upstream_url("http://169.254.169.254/", false).await);
        assert!(!is_safe_upstream_url("http://[::1]/", false).await);
        assert!(!is_safe_upstream_url("http://[fe80::1]/", false).await);
        assert!(!is_safe_upstream_url("http://[fc00::1]/", false).await);
        assert!(!is_safe_upstream_url("http://[::ffff:127.0.0.1]/", false).await);
        assert!(!is_safe_upstream_url("http://[::ffff:10.0.0.1]/", false).await);
        assert!(is_safe_upstream_url("http://8.8.8.8/", false).await);
        assert!(is_safe_upstream_url("http://[2606:4700:4700::1111]/", false).await);
    }

    #[tokio::test]
    async fn write_http_chunk_frames_payloads_exactly() {
        let (mut writer, mut reader) = tokio::io::duplex(128 * 1024);
        let large = vec![b'A'; 70 * 1024];
        let large_expected = large.clone();
        let write_task = tokio::spawn(async move {
            write_http_chunk(&mut writer, b"").await.unwrap();
            write_http_chunk(&mut writer, b"hello").await.unwrap();
            write_http_chunk(&mut writer, &large).await.unwrap();
            writer.shutdown().await.unwrap();
        });

        let mut received = Vec::new();
        reader.read_to_end(&mut received).await.unwrap();
        write_task.await.unwrap();

        let mut expected = Vec::new();
        expected.extend_from_slice(b"5\r\nhello\r\n");
        expected.extend_from_slice(format!("{:x}\r\n", large_expected.len()).as_bytes());
        expected.extend_from_slice(&large_expected);
        expected.extend_from_slice(b"\r\n");
        assert_eq!(received, expected);
    }

    #[test]
    fn latest_transport_stream_pcr_reverse_scan_returns_last_pcr() {
        let mut ts = vec![0u8; MPEG_TS_PACKET_SIZE * 6];
        for i in 0..6 {
            let base = i * MPEG_TS_PACKET_SIZE;
            ts[base] = 0x47;
            ts[base + 1] = 0x01;
            ts[base + 2] = 0x00; // PID 0x100
            ts[base + 3] = 0x10;
        }
        // Set PCR on packet 1 (pcr_base = 1000) and packet 4 (pcr_base = 4500).
        for (pkt_idx, pcr_base) in [(1usize, 1_000u64), (4usize, 4_500u64)] {
            let base = pkt_idx * MPEG_TS_PACKET_SIZE;
            ts[base + 3] = 0x30;
            ts[base + 4] = 7;
            ts[base + 5] = 0x10;
            ts[base + 6] = ((pcr_base >> 25) & 0xff) as u8;
            ts[base + 7] = ((pcr_base >> 17) & 0xff) as u8;
            ts[base + 8] = ((pcr_base >> 9) & 0xff) as u8;
            ts[base + 9] = ((pcr_base >> 1) & 0xff) as u8;
            ts[base + 10] = (((pcr_base & 1) as u8) << 7) | 0x7e;
            ts[base + 11] = 0;
        }

        let found = latest_transport_stream_pcr(&ts, None);
        assert_eq!(found, Some((0x100, 4_500 * 300)));
    }

    #[tokio::test]
    async fn ensure_streaming_proxy_port_uses_liveness_flag_and_rebinds_when_cleared() {
        let dir = std::env::temp_dir().join(format!("iptv-proxy-alive-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let host =
            crate::engine::host::HeadlessHost::new(dir.clone(), serde_json::Map::new(), |_, _| {});

        let port1 = ensure_streaming_proxy_port(&host).await;
        assert_ne!(port1, 0);
        assert_eq!(
            host.app_state()
                .streaming_proxy_port
                .load(Ordering::Acquire),
            port1
        );

        let port2 = ensure_streaming_proxy_port(&host).await;
        assert_eq!(port1, port2);

        // Clearing the single liveness atomic (port = 0) triggers a fresh bind.
        host.app_state()
            .streaming_proxy_port
            .store(0, Ordering::Release);
        let port3 = ensure_streaming_proxy_port(&host).await;
        assert_ne!(port3, 0);
        assert_ne!(port3, port1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn prechecked_hop_validation_blocks_redirect_to_private_host() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let first_hop_seen = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let first_hop_seen_server = Arc::clone(&first_hop_seen);
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut [0u8; 1024]).await;
            first_hop_seen_server.store(true, Ordering::SeqCst);
            let _ = socket
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
        });

        let rules =
            SystemProxyRules::from_parts(Some(&format!("http://{proxy_addr}")), None, None, None);
        // Hop 0 is a public IP routed through the local mock proxy so the
        // fixture actually delivers the 302 and hop 1 is validated and blocked.
        let err = fetch_with_hop_validation_routed(
            "http://8.8.8.8/start",
            false,
            &rules,
            true,
            |target, proxy_url| {
                let client = build_proxy_client(
                    false,
                    false,
                    proxy_url,
                    None,
                    Duration::from_secs(2),
                    Duration::from_secs(2),
                )?;
                Ok(client.get(target))
            },
        )
        .await
        .expect_err("redirect to private IP must be blocked on hop >= 1");
        server.abort();
        assert!(
            first_hop_seen.load(Ordering::SeqCst),
            "fixture must receive the first hop before blocking the redirected private target"
        );
        assert!(matches!(err, SafeFetchError::Blocked));
    }

    #[tokio::test]
    async fn streaming_client_isolates_cookies_across_requests_but_forwards_within_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_cookies = Arc::new(std::sync::Mutex::new(Vec::<(String, Option<String>)>::new()));
        let seen_s = Arc::clone(&seen_cookies);
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let seen = Arc::clone(&seen_s);
                tokio::spawn(async move {
                    let head =
                        crate::engine::proxy_common::read_http_request_head(&mut socket, 8192)
                            .await
                            .unwrap()
                            .unwrap();
                    let req = String::from_utf8_lossy(&head);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    let cookie = req.lines().find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.trim()
                            .eq_ignore_ascii_case("cookie")
                            .then(|| v.trim().to_string())
                    });
                    seen.lock().unwrap().push((path.clone(), cookie));

                    if path == "/acct-a" {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 302 Found\r\nLocation: /acct-a-target\r\nSet-Cookie: sid=acctA; Path=/\r\nSet-Cookie: stale=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                    } else {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                            )
                            .await;
                    }
                });
            }
        });

        let state = AppState::new();
        let client = get_or_create_streaming_client(&state, false, true, None, None)
            .expect("streaming client should build");
        let rules = SystemProxyRules::default();

        // Request 1 (Account A): 302 sets `sid=acctA` and an already-expired
        // `stale=1` (`Expires=Thu, 01 Jan 1970 00:00:00 GMT`). Redirect target
        // MUST receive only `sid=acctA`.
        let r1 = fetch_with_hop_validation_routed(
            &format!("http://{addr}/acct-a"),
            true,
            &rules,
            true,
            |target, _| Ok(client.get(target)),
        )
        .await
        .expect("acct-a request should succeed");
        assert_eq!(r1.status().as_u16(), 200);

        // Request 2 (Account B) on the SAME cached streaming client: MUST NOT receive `sid=acctA`.
        let r2 = fetch_with_hop_validation_routed(
            &format!("http://{addr}/acct-b"),
            true,
            &rules,
            true,
            |target, _| Ok(client.get(target)),
        )
        .await
        .expect("acct-b request should succeed");
        assert_eq!(r2.status().as_u16(), 200);

        server.abort();
        let log = seen_cookies.lock().unwrap().clone();
        assert_eq!(
            log,
            vec![
                ("/acct-a".to_string(), None),
                ("/acct-a-target".to_string(), Some("sid=acctA".to_string())),
                ("/acct-b".to_string(), None),
            ]
        );
    }

    #[tokio::test]
    async fn public_only_dns_resolver_blocks_private_answer_at_connect_time() {
        struct FixedResolver {
            address: std::net::SocketAddr,
            called: Arc<std::sync::atomic::AtomicBool>,
        }
        impl reqwest::dns::Resolve for FixedResolver {
            fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
                assert_eq!(name.as_str(), "provider.example");
                self.called.store(true, std::sync::atomic::Ordering::SeqCst);
                let address = self.address;
                Box::pin(async move { Ok(Box::new([address].into_iter()) as reqwest::dns::Addrs) })
            }
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let client = build_proxy_client_with_dns(
            false,
            false,
            None,
            None,
            Duration::from_secs(1),
            Duration::from_secs(1),
            Arc::new(FixedResolver {
                address,
                called: Arc::clone(&called),
            }),
        )
        .unwrap();
        let err = fetch_with_hop_validation_routed(
            &format!("http://provider.example:{}/live.ts", address.port()),
            false,
            &SystemProxyRules::default(),
            true,
            |target, _| Ok(client.get(target)),
        )
        .await
        .expect_err("private DNS answer must be blocked before connecting");
        assert!(called.load(std::sync::atomic::Ordering::SeqCst));
        assert!(matches!(err, SafeFetchError::Blocked));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), listener.accept())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn proxy_admission_keeps_manifest_and_raw_remux_on_dns_policy() {
        let rules = SystemProxyRules::from_parts(Some("proxy.example:3128"), None, None, None);
        let missing = "http://provider.invalid/live.m3u8";
        let (private, grant) = classify_proxy_request(missing, Some(&STREAM_KEY), &rules, false)
            .await
            .unwrap();
        assert!(!private);
        assert!(grant.is_some());
        // Neither a link from a private manifest nor raw FFmpeg may use the
        // app-selected proxy DNS exemption, because their routes differ.
        for (key, raw_remux) in [
            (PRIVATE_MANIFEST_KEY.as_str(), false),
            (STREAM_KEY.as_str(), true),
        ] {
            let result = classify_proxy_request(missing, Some(key), &rules, raw_remux).await;
            assert!(matches!(result, Err(SafeFetchError::Unresolved)));
        }
        let (private, grant) = classify_proxy_request(
            "http://127.0.0.1/segment.ts",
            Some(&PRIVATE_MANIFEST_KEY),
            &rules,
            false,
        )
        .await
        .unwrap();
        assert!(private);
        assert!(grant.is_none());
        let manifest = rewrite_m3u8_manifest(
            "#EXTM3U\nhttp://provider.invalid/live.m3u8\n",
            "http://127.0.0.1/live.m3u8",
            Some(&PRIVATE_MANIFEST_KEY),
        );
        assert!(!manifest.contains(STREAM_KEY.as_str()));
        assert!(manifest.contains(PRIVATE_MANIFEST_KEY.as_str()));
        for raw_remux in [false, true] {
            let error =
                classify_proxy_request("file:///etc/hosts", Some(&STREAM_KEY), &rules, raw_remux)
                    .await
                    .err()
                    .unwrap();
            assert_eq!(admission_failure(&error).0, 403);
        }
        for scheme in ["socks4", "socks5"] {
            let local_dns = SystemProxyRules::from_parts(
                Some(&format!("{scheme}://proxy.example:1080")),
                None,
                None,
                None,
            );
            assert!(matches!(
                classify_proxy_request(missing, Some(&STREAM_KEY), &local_dns, false).await,
                Err(SafeFetchError::Unresolved)
            ));
            let (private, grant) = classify_proxy_request(
                "http://127.0.0.1/live.ts",
                Some(&STREAM_KEY),
                &local_dns,
                false,
            )
            .await
            .unwrap();
            assert!(!private, "private permission remains scoped to the origin");
            assert!(grant.unwrap().local_private);
        }
        for scheme in ["socks4a", "socks5h"] {
            let remote_dns = SystemProxyRules::from_parts(
                Some(&format!("{scheme}://proxy.example:1080")),
                None,
                None,
                None,
            );
            assert!(
                classify_proxy_request(missing, Some(&STREAM_KEY), &remote_dns, false)
                    .await
                    .unwrap()
                    .1
                    .is_some()
            );
        }
        let changed =
            SystemProxyRules::from_parts(Some("http://other-proxy.example:3128"), None, None, None);
        let (_, initial) = classify_proxy_request(missing, Some(&STREAM_KEY), &rules, false)
            .await
            .unwrap();
        let old_key = initial.unwrap().key();
        let (_, renewed) = classify_proxy_request(missing, Some(&STREAM_KEY), &changed, false)
            .await
            .unwrap();
        assert!(renewed.is_some());
        assert!(
            classify_proxy_request(missing, Some(&old_key), &changed, false)
                .await
                .unwrap()
                .1
                .is_none()
        );
        let (private, grant) = classify_proxy_request(
            "http://127.0.0.1/live.ts",
            Some(&STREAM_KEY),
            &SystemProxyRules::default(),
            false,
        )
        .await
        .unwrap();
        assert!(private);
        assert!(grant.is_none());
        let invalid =
            SystemProxyRules::from_parts(Some("http:///proxy.example:3128"), None, None, None);
        let error = classify_proxy_request(missing, Some(&STREAM_KEY), &invalid, false)
            .await
            .err()
            .unwrap();
        assert!(matches!(error, SafeFetchError::InvalidProxy));
        assert_eq!(admission_failure(&error).0, 502);
    }

    #[tokio::test]
    async fn socks_manifest_tokens_cannot_upgrade_their_signed_permission() {
        let provider = "http://provider.invalid/live.m3u8";
        let rules =
            SystemProxyRules::from_parts(Some("socks5://proxy.invalid:1080"), None, None, None);
        let mut grant = ProxyOriginGrant::for_request(provider, Some(&STREAM_KEY), &rules)
            .unwrap()
            .unwrap();
        for private in [false, true] {
            grant.local_private = private;
            let key = grant.key();
            let (broad_private, descendant) =
                classify_proxy_request(provider, Some(&key), &rules, false)
                    .await
                    .unwrap();
            assert!(!broad_private);
            assert_eq!(descendant.unwrap().local_private, private);
            let tampered = key.replacen(
                &format!("proxy-{}-", u8::from(private)),
                &format!("proxy-{}-", u8::from(!private)),
                1,
            );
            assert!(
                ProxyOriginGrant::for_request(provider, Some(&tampered), &rules)
                    .unwrap()
                    .is_none()
            );
        }
        let private = "127.0.0.2:0".parse().unwrap();
        let public = "8.8.8.8:0".parse().unwrap();
        for (permission, rebound) in [(false, private), (true, public)] {
            assert!(matches!(
                select_socks_destination("provider.invalid", vec![rebound], Some(permission)),
                Err(SafeFetchError::Blocked)
            ));
        }
        // Mixed DNS answers cannot make a public connection carry a private
        // grant: select a positively private address, never the first answer.
        assert_eq!(
            select_socks_destination("provider.invalid", vec![public, private], Some(true))
                .unwrap()
                .address,
            private
        );
        assert!(matches!(
            select_socks_destination("provider.invalid", vec![public, private], Some(false)),
            Err(SafeFetchError::Blocked)
        ));
    }

    #[tokio::test]
    async fn local_socks_connections_use_the_validated_destination_pin() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        for scheme in ["socks4", "socks5"] {
            for (hostname, private) in [
                ("provider.invalid", false),
                ("provider.invalid", true),
                ("localhost", true),
            ] {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                // The endpoint is private even when the destination is public.
                let proxy = format!(
                    "{scheme}://localhost:{}",
                    listener.local_addr().unwrap().port()
                );
                let address: std::net::SocketAddr = if private {
                    "127.0.0.2:0".parse().unwrap()
                } else {
                    "8.8.8.8:0".parse().unwrap()
                };
                let server = tokio::spawn(async move {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut head = [0; 8];
                    let target = if scheme == "socks4" {
                        socket.read_exact(&mut head).await.unwrap();
                        assert_eq!(&head[..2], &[4, 1]);
                        assert_eq!(&head[2..4], &8080u16.to_be_bytes());
                        while socket.read_u8().await.unwrap() != 0 {}
                        socket.write_all(&[0, 90, 0, 0, 0, 0, 0, 0]).await.unwrap();
                        [head[4], head[5], head[6], head[7]]
                    } else {
                        socket.read_exact(&mut head[..2]).await.unwrap();
                        assert_eq!(head[0], 5);
                        let mut methods = vec![0; head[1] as usize];
                        socket.read_exact(&mut methods).await.unwrap();
                        socket.write_all(&[5, 0]).await.unwrap();
                        socket.read_exact(&mut head).await.unwrap();
                        assert_eq!(&head[..4], &[5, 1, 0, 1]);
                        assert_eq!(socket.read_u16().await.unwrap(), 8080);
                        socket
                            .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                            .await
                            .unwrap();
                        [head[4], head[5], head[6], head[7]]
                    };
                    assert_eq!(std::net::IpAddr::from(target), address.ip());
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        assert!(request.len() < 8192);
                        request.push(socket.read_u8().await.unwrap());
                    }
                    assert!(
                        String::from_utf8(request)
                            .unwrap()
                            .contains(&format!("host: {hostname}:8080\r\n"))
                    );
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await
                        .unwrap();
                });
                let pin = select_socks_destination(hostname, vec![address], Some(private)).unwrap();
                let state = AppState::new();
                for _ in 0..2 {
                    let _ =
                        get_or_create_proxy_client(&state, false, false, Some(&proxy), Some(&pin))
                            .unwrap();
                }
                assert_eq!(
                    state
                        .proxy_client
                        .lock()
                        .unwrap()
                        .get(&(false, false))
                        .unwrap()
                        .explicit_proxies
                        .len(),
                    1
                );
                let client =
                    get_or_create_proxy_client(&state, false, false, Some(&proxy), Some(&pin))
                        .unwrap();
                let response = client
                    .get(format!("http://{hostname}:8080/live.m3u8"))
                    .timeout(Duration::from_secs(2))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.text().await.unwrap(), "ok");
                server.await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn reconnect_retains_its_ceiling_until_the_effective_route_changes() {
        // Model an initially public hostname that now resolves privately.
        let url = "http://localhost/live.ts";
        let mut rules = SystemProxyRules::default();
        let mut access = (false, None);
        let bypassed =
            SystemProxyRules::from_parts(Some("proxy.invalid:3128"), None, None, Some("localhost"));
        refresh_session_access(url, Some(&STREAM_KEY), &mut rules, &bypassed, &mut access)
            .await
            .unwrap();
        assert!(!access.0);
        assert!(access.1.is_none());

        let proxied = SystemProxyRules::from_parts(Some("proxy.invalid:3128"), None, None, None);
        refresh_session_access(url, Some(&STREAM_KEY), &mut rules, &proxied, &mut access)
            .await
            .unwrap();
        assert!(!access.0);
        let token = access.1.as_ref().unwrap().key();
        refresh_session_access(
            url,
            Some(&STREAM_KEY),
            &mut rules,
            &SystemProxyRules::default(),
            &mut access,
        )
        .await
        .unwrap();
        assert!(access.0, "app authorization can renew on a changed route");
        assert!(access.1.is_none());

        rules = proxied.clone();
        access = (
            false,
            ProxyOriginGrant::for_request(url, Some(&token), &proxied).unwrap(),
        );
        assert!(matches!(
            refresh_session_access(
                url,
                Some(&token),
                &mut rules,
                &SystemProxyRules::default(),
                &mut access
            )
            .await,
            Err(SafeFetchError::Blocked)
        ));

        let socks =
            SystemProxyRules::from_parts(Some("socks5://proxy.invalid:1080"), None, None, None);
        rules = socks.clone();
        access = (
            false,
            ProxyOriginGrant::for_request(url, Some(&STREAM_KEY), &socks).unwrap(),
        );
        refresh_session_access(url, Some(&STREAM_KEY), &mut rules, &socks, &mut access)
            .await
            .unwrap();
        assert!(!access.1.as_ref().unwrap().local_private);
    }

    #[test]
    fn proxy_origin_grants_cannot_authorize_other_origins_or_routes() {
        let provider = "http://provider.invalid/live.m3u8";
        let rules = SystemProxyRules::from_parts(Some("proxy.example:3128"), None, None, None);
        let grant = ProxyOriginGrant::for_request(provider, Some(&STREAM_KEY), &rules)
            .unwrap()
            .unwrap();
        let key = grant.key();
        assert_ne!(key, *STREAM_KEY);
        assert!(
            ProxyOriginGrant::for_request(
                "http://provider.invalid:80/segment.ts",
                Some(&key),
                &rules
            )
            .unwrap()
            .is_some()
        );
        for other in [
            "http://other.invalid/live.ts",
            "http://127.0.0.1/live.ts",
            "http://provider.invalid:81/live.ts",
            "https://provider.invalid/live.ts",
        ] {
            assert!(
                ProxyOriginGrant::for_request(other, Some(&key), &rules)
                    .unwrap()
                    .is_none()
            );
        }
        let changed = SystemProxyRules::from_parts(Some("proxy.example:3129"), None, None, None);
        assert!(
            ProxyOriginGrant::for_request(provider, Some(&key), &changed)
                .unwrap()
                .is_none()
        );
        let direct = SystemProxyRules::from_parts(
            Some("proxy.example:3128"),
            None,
            None,
            Some("provider.invalid"),
        );
        assert!(
            ProxyOriginGrant::for_request(provider, Some(&key), &direct)
                .unwrap()
                .is_none()
        );
        assert!(
            ProxyOriginGrant::for_request(provider, Some("proxy-AAAA"), &rules)
                .unwrap()
                .is_none()
        );
        let manifest = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\nsegment.ts\nhttp://127.0.0.1/private.ts\nhttp://cdn.example/public.ts\n";
        let rewritten =
            rewrite_m3u8_manifest_scoped(manifest, provider, Some(&key), Some(&grant.origin));
        assert_eq!(rewritten.matches(&format!("/{key}/")).count(), 2);
        assert!(!rewritten.contains(STREAM_KEY.as_str()));
        for target in [
            "http://127.0.0.1/private.ts",
            "http://cdn.example/public.ts",
        ] {
            assert!(rewritten.contains(&format!(
                "streamproxy://localhost/{}",
                encode_proxy_url(target)
            )));
        }
    }

    #[tokio::test]
    async fn app_selected_proxy_only_provider_works_without_granting_redirects_private_access() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for path in ["live.m3u8", "segment.ts", "redirect"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let head = crate::engine::proxy_common::read_http_request_head(&mut socket, 8192)
                    .await
                    .unwrap()
                    .unwrap();
                assert!(
                    String::from_utf8_lossy(&head)
                        .contains(&format!("http://provider.invalid/{path}"))
                );
                let reply = if path == "redirect" {
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/private\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    let body = if path == "live.m3u8" {
                        "#EXTM3U\nsegment.ts\n"
                    } else {
                        "segment"
                    };
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let rules = SystemProxyRules::from_parts(Some(&proxy), None, None, None);
        let provider = "http://provider.invalid/live.m3u8";
        let grant = ProxyOriginGrant::for_request(provider, Some(&STREAM_KEY), &rules)
            .unwrap()
            .unwrap();
        let client = build_proxy_client(
            false,
            false,
            Some(&proxy),
            None,
            Duration::from_secs(1),
            Duration::from_secs(1),
        )
        .unwrap();
        let response = fetch_with_hop_validation_scoped(
            provider,
            false,
            &rules,
            Some(&grant),
            false,
            |url, _, _| Ok(client.get(url)),
        )
        .await
        .unwrap();
        assert!(
            !manifest_origin_is_private(
                true,
                response.url().as_str(),
                response.remote_addr(),
                true
            )
            .await
        );
        let body = response.text().await.unwrap();
        let key = grant.key();
        let rewritten =
            rewrite_m3u8_manifest_scoped(&body, provider, Some(&key), Some(&grant.origin));
        let path = rewritten
            .lines()
            .nth(1)
            .unwrap()
            .strip_prefix("streamproxy://localhost/")
            .unwrap();
        let (segment_key, encoded) = path.split_once('/').unwrap();
        let segment_url = decode_proxy_url(encoded).unwrap();
        let segment_grant = ProxyOriginGrant::for_request(&segment_url, Some(segment_key), &rules)
            .unwrap()
            .unwrap();
        let segment = fetch_with_hop_validation_scoped(
            &segment_url,
            false,
            &rules,
            Some(&segment_grant),
            false,
            |url, _, _| Ok(client.get(url)),
        )
        .await
        .unwrap();
        assert_eq!(segment.text().await.unwrap(), "segment");
        let err = fetch_with_hop_validation_scoped(
            "http://provider.invalid/redirect",
            false,
            &rules,
            Some(&grant),
            false,
            |url, _, _| Ok(client.get(url)),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, SafeFetchError::Blocked));
        server.await.unwrap();
    }

    #[test]
    fn configured_proxy_rejects_malformed_schemes_but_accepts_bare_authorities() {
        for invalid in [
            "http:/proxy.example:3128",
            "http:proxy.example:3128",
            "http:\\proxy.example:3128",
            "proxy.example:3128/path",
        ] {
            assert!(
                matches!(
                    parse_configured_proxy(Some(invalid)),
                    Some(ConfiguredProxy::Invalid(_))
                ),
                "{invalid}"
            );
        }
        for valid in [
            "proxy.example:3128",
            "[::1]:3128",
            "user:pass@proxy.example:3128",
            "http://proxy.example:3128",
            "socks5h://proxy.example:1080",
        ] {
            assert!(
                matches!(
                    parse_configured_proxy(Some(valid)),
                    Some(ConfiguredProxy::Valid(_))
                ),
                "{valid}"
            );
        }
    }

    #[test]
    fn system_proxy_rules_honor_scheme_and_no_proxy_exclusions() {
        let rules = SystemProxyRules::from_parts(
            Some("http://127.0.0.1:8080"),
            None,
            None,
            Some("direct.example, .internal.lan, 10.0.0.0/8, [2001:db8::]/32, 198.51.100.7"),
        );
        assert!(rules.has_any_proxy());
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://8.8.8.8/live.ts").unwrap())
                .unwrap(),
            Some("http://127.0.0.1:8080/")
        );
        // Scheme mismatch: only HTTP_PROXY is configured, so HTTPS stays direct.
        assert_eq!(
            rules
                .proxy_for(&Url::parse("https://8.8.8.8/live.ts").unwrap())
                .unwrap(),
            None
        );
        // NO_PROXY domain + subdomain boundaries.
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://direct.example/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://sub.direct.example/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://notdirect.example/live.ts").unwrap())
                .unwrap(),
            Some("http://127.0.0.1:8080/")
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://internal.lan/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://api.internal.lan/live.ts").unwrap())
                .unwrap(),
            None
        );
        // NO_PROXY IPv4 exact, IPv4 CIDR, IPv6 CIDR.
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://10.1.2.3/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://198.51.100.7/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://198.51.100.8/live.ts").unwrap())
                .unwrap(),
            Some("http://127.0.0.1:8080/")
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://[2001:db8::1]/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            rules
                .proxy_for(&Url::parse("http://[2001:db9::1]/live.ts").unwrap())
                .unwrap(),
            Some("http://127.0.0.1:8080/")
        );

        // Like reqwest's system matcher, "*" bypasses domains only.
        let wildcard =
            SystemProxyRules::from_parts(None, None, Some("socks5h://127.0.0.1:1080"), Some("*"));
        assert_eq!(
            wildcard
                .proxy_for(&Url::parse("https://stream.example.invalid/live.ts").unwrap())
                .unwrap(),
            None
        );
        for url in ["http://192.0.2.1/live.ts", "https://[2001:db8::1]/live.ts"] {
            assert_eq!(
                wildcard.proxy_for(&Url::parse(url).unwrap()).unwrap(),
                Some("socks5h://127.0.0.1:1080")
            );
        }

        // Invalid HTTPS_PROXY must fail closed instead of falling back to ALL_PROXY
        // or connecting directly, while NO_PROXY and unconfigured schemes stay direct.
        let invalid_https_with_all = SystemProxyRules::from_parts(
            None,
            Some("https://"),
            Some("http://127.0.0.1:8080"),
            Some("bypass.example"),
        );
        assert!(matches!(
            invalid_https_with_all.proxy_for(&Url::parse("https://8.8.8.8/live.ts").unwrap()),
            Err(SafeFetchError::InvalidProxy)
        ));
        assert_eq!(
            invalid_https_with_all
                .proxy_for(&Url::parse("https://bypass.example/live.ts").unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            invalid_https_with_all
                .proxy_for(&Url::parse("http://8.8.8.8/live.ts").unwrap())
                .unwrap(),
            Some("http://127.0.0.1:8080/")
        );

        let invalid_https_only = SystemProxyRules::from_parts(None, Some("https://"), None, None);
        assert!(matches!(
            invalid_https_only.proxy_for(&Url::parse("https://8.8.8.8/live.ts").unwrap()),
            Err(SafeFetchError::InvalidProxy)
        ));
        assert_eq!(
            invalid_https_only
                .proxy_for(&Url::parse("http://8.8.8.8/live.ts").unwrap())
                .unwrap(),
            None
        );

        // Windows ProxyServer and ProxyOverride normalization.
        let mut win_http = String::new();
        let mut win_https = String::new();
        apply_windows_proxy_server(
            "http=127.0.0.1:8080;https=127.0.0.1:8443",
            &mut win_http,
            &mut win_https,
        );
        assert_eq!(win_http, "127.0.0.1:8080");
        assert_eq!(win_https, "127.0.0.1:8443");
        assert_eq!(
            normalize_windows_proxy_override("*.local;10.*;192.168.1.5"),
            "local,10.0.0.0/8,192.168.1.5"
        );
    }

    #[test]
    fn windows_local_override_bypasses_single_label_hosts_only() {
        let no_proxy = normalize_windows_proxy_override("<local>");
        let rules = SystemProxyRules::from_parts(
            Some("http://127.0.0.1:8080"),
            None,
            None,
            Some(&no_proxy),
        );
        let route = |url: &str| rules.proxy_for(&Url::parse(url).unwrap()).unwrap();
        assert_eq!(route("http://panel/live.m3u8"), None);
        assert_eq!(
            route("http://panel.example.test/live.m3u8"),
            Some("http://127.0.0.1:8080/")
        );
        assert_eq!(
            route("http://192.168.1.5/live.m3u8"),
            Some("http://127.0.0.1:8080/")
        );
    }

    #[tokio::test]
    async fn proxy_configured_client_reaches_private_proxy_while_direct_hops_stay_dns_guarded() {
        // Local mock HTTP proxy A listening on loopback (127.0.0.1).
        let proxy_a_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_a_addr = proxy_a_listener.local_addr().unwrap();
        let proxied_a_targets = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let proxied_a_s = Arc::clone(&proxied_a_targets);
        let proxy_a_server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = proxy_a_listener.accept().await {
                let targets = Arc::clone(&proxied_a_s);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let target = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("")
                        .to_string();
                    targets.lock().unwrap().push(target.clone());
                    if target.ends_with("/redirect-private") {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                    } else if target.ends_with("/redirect-no-proxy") {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 302 Found\r\nLocation: http://direct.invalid/live.ts\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                    } else if target.ends_with("/redirect-https-direct") {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 302 Found\r\nLocation: https://missing.invalid/live.ts\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                    } else {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: 6\r\nConnection: close\r\n\r\nfrom-a",
                            )
                            .await;
                    }
                });
            }
        });

        // Second mock HTTP proxy B to verify live proxy reconfiguration never
        // reuses a stale cached proxy client (S16).
        let proxy_b_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_b_addr = proxy_b_listener.local_addr().unwrap();
        let proxied_b_targets = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let proxied_b_s = Arc::clone(&proxied_b_targets);
        let proxy_b_server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = proxy_b_listener.accept().await {
                let targets = Arc::clone(&proxied_b_s);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let target = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("")
                        .to_string();
                    targets.lock().unwrap().push(target);
                    let _ = socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: 6\r\nConnection: close\r\n\r\nfrom-b",
                        )
                        .await;
                });
            }
        });

        let state = AppState::new();
        let rules_a = SystemProxyRules::from_parts(
            Some(&format!("http://{proxy_a_addr}")),
            None,
            None,
            Some("direct.invalid"),
        );

        let direct_hops = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let proxy_hops = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let route_with_state = |target: &str, proxy_url: Option<&str>| {
            if proxy_url.is_some() {
                proxy_hops.fetch_add(1, Ordering::Relaxed);
            } else {
                direct_hops.fetch_add(1, Ordering::Relaxed);
            }
            let client = get_or_create_streaming_client(&state, false, false, proxy_url, None)?;
            Ok(client.get(target))
        };

        // 1. Public HTTP destination reaches private-IP proxy A via explicit Proxy::all.
        let ok_a = fetch_with_hop_validation_routed(
            "http://8.8.8.8/live.ts",
            false,
            &rules_a,
            false,
            &route_with_state,
        )
        .await
        .expect("public destination through proxy A should succeed");
        assert_eq!(ok_a.status().as_u16(), 200);
        assert_eq!(ok_a.text().await.unwrap(), "from-a");

        // 2. Private destination is blocked before touching the proxy.
        let blocked = fetch_with_hop_validation_routed(
            "http://127.0.0.1:9/secret",
            false,
            &rules_a,
            false,
            &route_with_state,
        )
        .await
        .expect_err("private destination must be blocked even with proxy configured");
        assert!(matches!(blocked, SafeFetchError::Blocked));

        // 3. Public destination redirecting to a private hop is blocked.
        let blocked_hop = fetch_with_hop_validation_routed(
            "http://8.8.8.8/redirect-private",
            false,
            &rules_a,
            false,
            &route_with_state,
        )
        .await
        .expect_err("redirect to private host via proxy must be blocked");
        assert!(matches!(blocked_hop, SafeFetchError::Blocked));

        // 4. Proxied hop redirecting to a NO_PROXY host switches to the direct
        //    `.no_proxy()` + `PublicOnlyDnsResolver` client (never sent to proxy).
        let no_proxy_hop = fetch_with_hop_validation_routed(
            "http://8.8.8.8/redirect-no-proxy",
            false,
            &rules_a,
            false,
            &route_with_state,
        )
        .await
        .expect_err("NO_PROXY host must route through direct PublicOnlyDnsResolver");
        assert!(matches!(no_proxy_hop, SafeFetchError::Unresolved));

        // 5. Proxied HTTP hop redirecting to HTTPS (no HTTPS_PROXY) switches to
        //    the direct `.no_proxy()` + `PublicOnlyDnsResolver` client.
        let https_hop = fetch_with_hop_validation_routed(
            "http://8.8.8.8/redirect-https-direct",
            false,
            &rules_a,
            false,
            &route_with_state,
        )
        .await
        .expect_err(
            "HTTPS hop without HTTPS_PROXY must route through direct PublicOnlyDnsResolver",
        );
        assert!(matches!(https_hop, SafeFetchError::Unresolved));

        // 6. Changing HTTP_PROXY from proxy A to proxy B on the SAME AppState
        //    immediately selects proxy B's explicit client without reusing stale proxy A.
        let rules_b =
            SystemProxyRules::from_parts(Some(&format!("http://{proxy_b_addr}")), None, None, None);
        let ok_b = fetch_with_hop_validation_routed(
            "http://8.8.8.8/live.ts",
            false,
            &rules_b,
            false,
            &route_with_state,
        )
        .await
        .expect("updated proxy B should be used immediately");
        assert_eq!(ok_b.status().as_u16(), 200);
        assert_eq!(ok_b.text().await.unwrap(), "from-b");

        // 7. Removing HTTP_PROXY on the SAME AppState immediately falls back to
        //    the cached direct `.no_proxy()` + `PublicOnlyDnsResolver` client.
        let rules_none = SystemProxyRules::default();
        let after_removal = fetch_with_hop_validation_routed(
            "http://missing.invalid/live.ts",
            false,
            &rules_none,
            false,
            &route_with_state,
        )
        .await
        .expect_err("removing proxy must fall back to direct PublicOnlyDnsResolver");
        assert!(matches!(after_removal, SafeFetchError::Unresolved));

        proxy_a_server.abort();
        proxy_b_server.abort();
        assert_eq!(
            direct_hops.load(Ordering::Relaxed),
            3,
            "NO_PROXY, scheme-mismatch, and post-removal hops must use the direct guarded client"
        );
        assert_eq!(proxy_hops.load(Ordering::Relaxed), 5);
        let seen_a = proxied_a_targets.lock().unwrap().clone();
        let seen_b = proxied_b_targets.lock().unwrap().clone();
        assert_eq!(seen_b.len(), 1);
        assert!(
            seen_a
                .iter()
                .all(|t| !t.contains("direct.invalid") && !t.contains("missing.invalid")),
            "direct hops must never be forwarded to proxy A, saw: {seen_a:?}"
        );
        assert!(
            seen_b.iter().all(|t| !t.contains("missing.invalid")),
            "post-removal hop must never be forwarded to proxy B, saw: {seen_b:?}"
        );
    }

    #[test]
    fn explicit_proxy_validation_fails_closed_on_urls_reqwest_would_discard() {
        // Prove these URLs are accepted by raw `reqwest::Proxy::all` yet
        // silently turned into an empty `proxies: [Matcher]` (unguarded direct
        // connection!) inside `reqwest`/`hyper-util`.
        let silently_discarded_by_reqwest = [
            "ftp://127.0.0.1:21",
            "ws://127.0.0.1:8080",
            "socks://127.0.0.1:1080",
        ];
        for raw in silently_discarded_by_reqwest {
            let raw_proxy = reqwest::Proxy::all(raw)
                .expect("reqwest::Proxy::all unexpectedly rejected test vector");
            let raw_client = reqwest::Client::builder()
                .no_proxy()
                .proxy(raw_proxy)
                .build()
                .expect("raw client should build");
            assert!(
                format!("{raw_client:?}").contains("proxies: [Matcher]"),
                "expected reqwest to silently discard intercept for {raw:?}, got {raw_client:?}"
            );
        }

        let discarded_or_invalid = [
            "ftp://127.0.0.1:21",
            "ws://127.0.0.1:8080",
            "socks://127.0.0.1:1080",
            "socks5://bad^host:1080",
            "socks5:///no-host",
            "http:///proxy.example:3128",
            "https:////proxy.example:3128",
            "http:/proxy.example:3128/path://other.example",
            "http:proxy.example:3128/path://other.example",
            "http://proxy.example:3128/\\other",
            "http://pro\txy.example:3128",
            "http://",
            "",
            "   ",
            "not a url",
        ];
        for raw in discarded_or_invalid {
            assert_eq!(
                validate_explicit_proxy_url(raw),
                None,
                "validate_explicit_proxy_url must reject {raw:?}"
            );
            let err = build_proxy_client(
                false,
                false,
                Some(raw),
                None,
                Duration::from_secs(1),
                Duration::from_secs(1),
            )
            .expect_err("build_proxy_client must fail closed on invalid proxy URL");
            assert!(
                matches!(err, SafeFetchError::InvalidProxy),
                "expected InvalidProxy for {raw:?}, got {err:?}"
            );
            let rules = SystemProxyRules::from_parts(Some(raw), Some(raw), None, None);
            let http_target = Url::parse("http://8.8.8.8/live.ts").unwrap();
            let https_target = Url::parse("https://8.8.8.8/live.ts").unwrap();
            if raw.trim().is_empty() {
                assert!(
                    !rules.has_any_proxy(),
                    "SystemProxyRules must treat blank proxy URL {raw:?} as absent"
                );
                assert_eq!(rules.proxy_for(&http_target).unwrap(), None);
                assert_eq!(rules.proxy_for(&https_target).unwrap(), None);
            } else {
                assert!(
                    matches!(
                        rules.proxy_for(&http_target),
                        Err(SafeFetchError::InvalidProxy)
                    ),
                    "SystemProxyRules must reject invalid HTTP proxy URL {raw:?}"
                );
                assert!(
                    matches!(
                        rules.proxy_for(&https_target),
                        Err(SafeFetchError::InvalidProxy)
                    ),
                    "SystemProxyRules must reject invalid HTTPS proxy URL {raw:?}"
                );
            }
        }

        assert_eq!(
            validate_explicit_proxy_url("http://bücher.example:3128"),
            Some("http://xn--bcher-kva.example:3128/".to_string()),
        );
        assert_eq!(
            validate_explicit_proxy_url("http://user:päss@proxy.example:3128"),
            Some("http://user:p%C3%A4ss@proxy.example:3128/".to_string()),
        );
        for bare in ["bücher.example:3128", "user:päss@proxy.example:3128"] {
            assert!(matches!(
                parse_configured_proxy(Some(bare)),
                Some(ConfiguredProxy::Valid(_))
            ));
        }

        // Valid proxy URLs (including SOCKS without explicit port) canonicalize cleanly.
        assert_eq!(
            validate_explicit_proxy_url("http://127.0.0.1:8080"),
            Some("http://127.0.0.1:8080/".to_string())
        );
        assert_eq!(
            validate_explicit_proxy_url("socks5h://127.0.0.1"),
            Some("socks5h://127.0.0.1:1080".to_string())
        );
        assert!(build_validated_reqwest_proxy("http://127.0.0.1:8080").is_ok());
        assert!(build_validated_reqwest_proxy("socks5h://user:pass@127.0.0.1:1080").is_ok());
        assert_eq!(
            BlockedPrivateAddressError.to_string(),
            BLOCKED_DNS_ERROR_MARKER
        );
        assert_eq!(
            UnresolvedHostError("nxdomain".to_string()).to_string(),
            format!("{UNRESOLVED_DNS_ERROR_MARKER}: nxdomain")
        );
    }

    #[tokio::test]
    async fn manifest_origin_is_private_requires_positive_private_evidence() {
        let public_peer: std::net::SocketAddr = "93.184.216.34:80".parse().unwrap();
        let private_peer: std::net::SocketAddr = "192.168.1.50:80".parse().unwrap();
        let proxy_peer: std::net::SocketAddr = "127.0.0.1:8080".parse().unwrap();

        // Direct manifest served by a private origin keeps private trust.
        assert!(
            manifest_origin_is_private(
                true,
                "http://192.168.1.50/live.m3u8",
                Some(private_peer),
                false,
            )
            .await
        );
        // Rebound direct connection answered by a public peer never gets private trust.
        assert!(
            !manifest_origin_is_private(
                true,
                "http://192.168.1.50/live.m3u8",
                Some(public_peer),
                false,
            )
            .await
        );
        // Public or unresolved final URL never gets private trust even when allow_private is true.
        assert!(
            !manifest_origin_is_private(true, "http://8.8.8.8/live.m3u8", Some(proxy_peer), true,)
                .await
        );
        assert!(
            !manifest_origin_is_private(
                true,
                "http://missing.invalid/live.m3u8",
                Some(proxy_peer),
                true,
            )
            .await
        );
        // The proxy peer and local DNS cannot prove the proxied origin.
        assert!(
            !manifest_origin_is_private(
                true,
                "http://192.168.1.50/live.m3u8",
                Some(proxy_peer),
                true,
            )
            .await
        );
        // Untrusted requests never get private trust.
        assert!(
            !manifest_origin_is_private(
                false,
                "http://192.168.1.50/live.m3u8",
                Some(private_peer),
                false,
            )
            .await
        );
    }

    #[test]
    fn old_alive_guard_drop_does_not_clobber_replacement_port() {
        let state = AppState::new();
        state.streaming_proxy_port.store(41001, Ordering::Release);
        let old_guard = StreamingProxyAliveGuard {
            state: Arc::clone(&state),
            port: 41001,
        };

        // Simulate restart publishing a replacement port before old task drops.
        state.streaming_proxy_port.store(41002, Ordering::Release);
        drop(old_guard);

        assert_eq!(state.streaming_proxy_port.load(Ordering::Acquire), 41002);
        assert_eq!(streaming_proxy_port_if_alive(&state), Some(41002));
    }
}
