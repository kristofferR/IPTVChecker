use std::sync::{Mutex, OnceLock};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::engine::stream_proxy::SystemProxyRules;

/// Reqwest interprets native Windows proxy strings itself. Keep the raw inputs
/// alongside normalized rules so equivalent normalized routes do not hide a
/// change to the route reqwest actually installs.
#[derive(Clone, PartialEq, Eq)]
struct ConnectivityProxyKey {
    rules: SystemProxyRules,
    #[cfg(any(target_os = "windows", test))]
    windows: Option<WindowsProxySettings>,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Clone, PartialEq, Eq)]
struct WindowsProxySettings {
    enabled: u32,
    server: Option<String>,
    bypass: Option<String>,
}

impl ConnectivityProxyKey {
    fn from_system() -> Self {
        Self {
            rules: SystemProxyRules::from_system(),
            #[cfg(target_os = "windows")]
            windows: {
                use winreg::RegKey;
                use winreg::enums::HKEY_CURRENT_USER;

                RegKey::predef(HKEY_CURRENT_USER)
                    .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
                    .ok()
                    .map(|settings| WindowsProxySettings {
                        enabled: settings.get_value("ProxyEnable").unwrap_or(0),
                        server: settings.get_value("ProxyServer").ok(),
                        bypass: settings.get_value("ProxyOverride").ok(),
                    })
            },
            #[cfg(all(test, not(target_os = "windows")))]
            windows: None,
        }
    }
}

/// Cached HTTP client reused while all inputs to its proxy matcher are unchanged.
static CONNECTIVITY_CLIENT: OnceLock<Mutex<Option<(ConnectivityProxyKey, reqwest::Client)>>> =
    OnceLock::new();

fn build_connectivity_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .connect_timeout(PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(3))
        .danger_accept_invalid_certs(false)
        .build()
        .unwrap_or_default()
}

fn connectivity_client_from_cache(
    cache: &Mutex<Option<(ConnectivityProxyKey, reqwest::Client)>>,
    key: ConnectivityProxyKey,
    build: impl FnOnce() -> reqwest::Client,
) -> reqwest::Client {
    if let Ok(guard) = cache.lock()
        && let Some((cached_key, client)) = guard.as_ref()
        && *cached_key == key
    {
        return client.clone();
    }

    let client = build();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((key, client.clone()));
    }
    client
}

fn connectivity_client() -> reqwest::Client {
    let cache = CONNECTIVITY_CLIENT.get_or_init(|| Mutex::new(None));
    connectivity_client_from_cache(
        cache,
        ConnectivityProxyKey::from_system(),
        build_connectivity_client,
    )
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
    let client = connectivity_client();
    check_connectivity_urls(&client, PROBE_URLS, MIN_SUCCESSFUL_PROBES).await
}

async fn check_connectivity_urls(
    client: &reqwest::Client,
    urls: &[&str],
    min_successes: usize,
) -> bool {
    if min_successes == 0 {
        return true;
    }
    if urls.len() < min_successes {
        return false;
    }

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
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(PROBE_TIMEOUT)
            .connect_timeout(PROBE_TIMEOUT)
            .build()
            .unwrap();
        let urls = [fast1.as_str(), fast2.as_str(), slow3.as_str()];
        assert!(check_connectivity_urls(&client, &urls, 2).await);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "quorum should return immediately without waiting for slow probe, took {:?}",
            started.elapsed()
        );

        h1.abort();
        h2.abort();
        h3.abort();
    }

    #[test]
    fn connectivity_client_reuses_until_system_proxy_rules_change() {
        let cache = Mutex::new(None);
        let mut builds = 0usize;
        let with_proxy = ConnectivityProxyKey {
            rules: SystemProxyRules::from_parts(None, Some("http://127.0.0.1:8080"), None, None),
            windows: None,
        };
        let direct = ConnectivityProxyKey {
            rules: SystemProxyRules::default(),
            windows: None,
        };

        let _ = connectivity_client_from_cache(&cache, with_proxy.clone(), || {
            builds += 1;
            build_connectivity_client()
        });
        let _ = connectivity_client_from_cache(&cache, with_proxy, || {
            builds += 1;
            build_connectivity_client()
        });
        assert_eq!(builds, 1, "unchanged proxy settings should reuse client");

        let _ = connectivity_client_from_cache(&cache, direct.clone(), || {
            builds += 1;
            build_connectivity_client()
        });
        assert_eq!(
            builds, 2,
            "removing the HTTPS proxy should rebuild the connectivity client"
        );

        let _ = connectivity_client_from_cache(&cache, direct, || {
            builds += 1;
            build_connectivity_client()
        });
        assert_eq!(builds, 2, "unchanged direct settings should reuse client");
    }

    #[test]
    fn connectivity_client_rebuilds_for_raw_windows_proxy_changes() {
        let cache = Mutex::new(None);
        let rules = SystemProxyRules::from_parts(
            Some("127.0.0.1:8080"),
            Some("127.0.0.1:8080"),
            None,
            None,
        );
        // Both Windows forms normalize to `rules`, but reqwest's native
        // matcher does not interpret the per-scheme string like the bare one.
        let per_scheme = ConnectivityProxyKey {
            rules: rules.clone(),
            windows: Some(WindowsProxySettings {
                enabled: 1,
                server: Some("http=127.0.0.1:8080;https=127.0.0.1:8080".to_string()),
                bypass: None,
            }),
        };
        let bare = ConnectivityProxyKey {
            rules,
            windows: Some(WindowsProxySettings {
                enabled: 1,
                server: Some("127.0.0.1:8080".to_string()),
                bypass: None,
            }),
        };
        let mut builds = 0;
        for key in [per_scheme.clone(), per_scheme, bare.clone(), bare] {
            let _ = connectivity_client_from_cache(&cache, key, || {
                builds += 1;
                build_connectivity_client()
            });
        }
        assert_eq!(
            builds, 2,
            "raw Windows proxy changes must invalidate the client"
        );
    }
}
