use std::sync::OnceLock;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

/// Cached HTTP client reused across connectivity probes.
static CONNECTIVITY_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn connectivity_client() -> reqwest::Client {
    CONNECTIVITY_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(PROBE_TIMEOUT)
                .connect_timeout(PROBE_TIMEOUT)
                .redirect(reqwest::redirect::Policy::limited(3))
                .danger_accept_invalid_certs(false)
                .build()
                .unwrap_or_default()
        })
        .clone()
}

/// Probe URLs — diverse, highly available endpoints that return fast with minimal data.
const PROBE_URLS: &[&str] = &[
    "https://connectivitycheck.gstatic.com/generate_204",
    "https://captive.apple.com/hotspot-detect.html",
    "https://1.1.1.1/cdn-cgi/trace",
];

/// Minimum number of successful probes to consider connectivity intact.
const MIN_SUCCESSFUL_PROBES: usize = 2;

/// Timeout per probe request.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// How long to wait between recovery polls.
const RECOVERY_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

/// Consecutive network-level failure threshold before triggering a connectivity check.
pub const CONSECUTIVE_FAILURE_THRESHOLD: u32 = 3;

/// Returns true if the given error reason string represents a network-level failure
/// (i.e. the problem is connectivity, not the stream itself).
pub fn is_network_level_error(reason: &str) -> bool {
    matches!(reason, "Timeout" | "Connection refused" | "DNS failure")
        || reason.starts_with("Connection reset")
        || reason.starts_with("Connection closed")
        || reason.contains("network is unreachable")
        || reason.contains("Network is unreachable")
        || reason.contains("No route to host")
        || reason.contains("no route to host")
}

/// Probes well-known hosts to determine if the machine has internet connectivity.
/// Returns `true` as soon as `MIN_SUCCESSFUL_PROBES` succeed, or `false` once
/// quorum becomes unreachable.
pub async fn check_connectivity() -> bool {
    check_connectivity_urls(PROBE_URLS, MIN_SUCCESSFUL_PROBES).await
}

async fn check_connectivity_urls(urls: &[&str], min_successes: usize) -> bool {
    if min_successes == 0 {
        return true;
    }
    if urls.len() < min_successes {
        return false;
    }

    let client = connectivity_client();
    let max_failures = urls.len() - min_successes;
    let mut set = JoinSet::new();
    for &url in urls {
        let client = client.clone();
        let url = url.to_string();
        set.spawn(async move { client.head(url).send().await.is_ok() });
    }

    let mut success_count = 0usize;
    let mut failure_count = 0usize;
    while let Some(joined) = set.join_next().await {
        if matches!(joined, Ok(true)) {
            success_count += 1;
            if success_count >= min_successes {
                set.abort_all();
                return true;
            }
        } else {
            failure_count += 1;
            if failure_count > max_failures {
                set.abort_all();
                return false;
            }
        }
    }

    success_count >= min_successes
}

/// Blocks until internet connectivity is restored, polling every 5 seconds.
/// Respects the cancellation token — returns `false` if cancelled.
pub async fn wait_for_connectivity_recovery(cancel: &CancellationToken) -> bool {
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                return false;
            }
            _ = tokio::time::sleep(RECOVERY_POLL_INTERVAL) => {
                if check_connectivity().await {
                    return true;
                }
                log::info!("Connectivity check failed, retrying in {:?}...", RECOVERY_POLL_INTERVAL);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_network_level_errors() {
        assert!(is_network_level_error("Timeout"));
        assert!(is_network_level_error("DNS failure"));
        assert!(is_network_level_error("Connection refused"));
        assert!(is_network_level_error("Connection reset by peer"));
        assert!(is_network_level_error("Connection closed unexpectedly"));
    }

    #[test]
    fn does_not_classify_non_network_errors() {
        assert!(!is_network_level_error("SSL/TLS error"));
        assert!(!is_network_level_error("HTTP 403"));
        assert!(!is_network_level_error("HTTP 404"));
        assert!(!is_network_level_error("Invalid URL"));
        assert!(!is_network_level_error("Redirect loop"));
        assert!(!is_network_level_error(
            "No data (insufficient stream data: 0 bytes)"
        ));
    }

    #[tokio::test]
    async fn check_connectivity_urls_returns_early_on_quorum_without_waiting_for_slow_probe() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        async fn spawn_head_server(
            delay: std::time::Duration,
        ) -> (String, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                if let Ok((mut socket, _)) = listener.accept().await {
                    let mut buf = [0u8; 512];
                    let _ = socket.read(&mut buf).await;
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let _ = socket
                        .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                        .await;
                }
            });
            (format!("http://{addr}/"), handle)
        }

        let (fast1, h1) = spawn_head_server(std::time::Duration::ZERO).await;
        let (fast2, h2) = spawn_head_server(std::time::Duration::ZERO).await;
        let (slow3, h3) = spawn_head_server(std::time::Duration::from_secs(4)).await;

        let started = std::time::Instant::now();
        let urls = [fast1.as_str(), fast2.as_str(), slow3.as_str()];
        assert!(check_connectivity_urls(&urls, 2).await);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "quorum should return immediately without waiting for slow probe, took {:?}",
            started.elapsed()
        );

        h1.abort();
        h2.abort();
        h3.abort();
    }
}
