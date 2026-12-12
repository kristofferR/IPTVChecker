use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use url::Url;

use crate::error::AppError;
use crate::models::channel::ChannelStatus;
use crate::models::scan::RetryBackoff;

const MAX_CACHED_PROXY_CLIENTS: usize = 64;

static PROXY_CLIENT_CACHE: OnceLock<Mutex<HashMap<(String, u64), reqwest::Client>>> =
    OnceLock::new();

fn cached_proxy_client(proxy: &str, timeout: f64) -> Option<reqwest::Client> {
    let timeout_ms = (timeout.max(0.1) * 1000.0).round() as u64;
    let key = (proxy.to_string(), timeout_ms);
    let cache = PROXY_CLIENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock()
        && let Some(client) = guard.get(&key)
    {
        return Some(client.clone());
    }

    let proxy_url = reqwest::Proxy::all(proxy).ok()?;
    let client = reqwest::Client::builder()
        .proxy(proxy_url)
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs_f64(timeout))
        .build()
        .ok()?;

    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= MAX_CACHED_PROXY_CLIENTS {
            guard.clear();
        }
        guard.insert(key, client.clone());
    }
    Some(client)
}

fn is_valid_proxy_entry(candidate: &str) -> bool {
    let parsed = match Url::parse(candidate) {
        Ok(parsed) => parsed,
        Err(_) => return false,
    };

    let scheme_ok = matches!(
        parsed.scheme(),
        "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h"
    );

    scheme_ok && parsed.host_str().is_some() && parsed.port().is_some()
}

/// Load proxies from a file. Supports plain text and JSON formats.
pub fn load_proxy_list(proxy_file: &str) -> Result<Vec<String>, AppError> {
    log::info!("Loading proxies from: {}", proxy_file);
    let content = std::fs::read_to_string(proxy_file)
        .map_err(|error| AppError::Other(format!("Failed to read proxy file: {}", error)))?;
    let content = content.trim();

    if content.is_empty() {
        return Err(AppError::Other("Proxy file is empty".to_string()));
    }

    let mut candidates = Vec::new();

    // Try JSON format first
    if content.starts_with('[') || content.starts_with('{') {
        let json_data = serde_json::from_str::<serde_json::Value>(content)
            .map_err(|error| AppError::Other(format!("Malformed proxy JSON: {}", error)))?;
        let arr = json_data.as_array().ok_or_else(|| {
            AppError::Other("Malformed proxy JSON: expected an array of proxy entries".to_string())
        })?;

        for item in arr {
            if let Some(obj) = item.as_object() {
                let ip = obj.get("ip").and_then(|v| v.as_str());
                let port = obj.get("port").and_then(|v| {
                    v.as_u64()
                        .map(|n| n.to_string())
                        .or_else(|| v.as_str().map(|s| s.to_string()))
                });

                if let (Some(ip), Some(port)) = (ip, port) {
                    if let Some(protocols) = obj.get("protocols").and_then(|v| v.as_array()) {
                        for proto in protocols {
                            if let Some(p) = proto.as_str() {
                                candidates.push(format!("{}://{}:{}", p, ip, port));
                            }
                        }
                    } else if let Some(proto) = obj.get("protocol").and_then(|v| v.as_str()) {
                        candidates.push(format!("{}://{}:{}", proto, ip, port));
                    } else {
                        candidates.push(format!("http://{}:{}", ip, port));
                    }
                }
            } else if let Some(s) = item.as_str() {
                candidates.push(s.to_string());
            }
        }
    } else {
        // Plain text format
        for line in content.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if line.contains("://") {
                candidates.push(line.to_string());
            } else {
                candidates.push(format!("http://{}", line));
            }
        }
    }

    let mut proxies = Vec::new();
    let mut invalid_entries = Vec::new();
    for candidate in candidates {
        if is_valid_proxy_entry(&candidate) {
            proxies.push(candidate);
        } else {
            invalid_entries.push(candidate);
        }
    }

    if proxies.is_empty() {
        let details = if invalid_entries.is_empty() {
            "No proxy entries found".to_string()
        } else {
            format!(
                "No valid proxy entries found. Invalid entries: {}",
                invalid_entries.join(", ")
            )
        };
        return Err(AppError::Other(details));
    }

    if !invalid_entries.is_empty() {
        log::warn!(
            "Ignoring {} invalid proxy entries while loading {}",
            invalid_entries.len(),
            proxy_file
        );
    }

    Ok(proxies)
}

/// Test stream access through a specific proxy.
pub async fn test_with_proxy(url: &str, proxy: &str, timeout: f64, retries: u32) -> bool {
    let cancel = tokio_util::sync::CancellationToken::new();
    test_with_proxy_cancellable(url, proxy, timeout, retries, &cancel).await
}

async fn test_with_proxy_cancellable(
    url: &str,
    proxy: &str,
    timeout: f64,
    retries: u32,
    cancel: &tokio_util::sync::CancellationToken,
) -> bool {
    if cancel.is_cancelled() {
        return false;
    }

    let Some(client) = cached_proxy_client(proxy, timeout) else {
        return false;
    };

    let outcome = crate::engine::checker::check_channel_status_with_debug(
        &client,
        url,
        timeout,
        retries.max(1).saturating_sub(1),
        RetryBackoff::None,
        None,
        "TiviMate/5.1.6 (Android 12)",
        cancel,
    )
    .await;

    outcome.is_ok_and(|result| proxy_confirms_access(result.status))
}

fn proxy_confirms_access(status: ChannelStatus) -> bool {
    matches!(status, ChannelStatus::Alive | ChannelStatus::Drm)
}

/// Each proxy tests the same stream under the row's single connection permit.
pub async fn confirm_geoblock(
    url: &str,
    proxy_list: &[String],
    timeout: f64,
    cancel: &tokio_util::sync::CancellationToken,
) -> ChannelStatus {
    use rand::seq::IndexedRandom;

    if cancel.is_cancelled() || proxy_list.is_empty() {
        return ChannelStatus::GeoblockedUnconfirmed;
    }

    // Collect sample before any await to avoid Send issues with rng
    let sample: Vec<_> = {
        let mut rng = rand::rng();
        let sample_count = std::cmp::min(3, proxy_list.len());
        proxy_list.sample(&mut rng, sample_count).collect()
    };

    for proxy in sample {
        if cancel.is_cancelled() {
            break;
        }
        if test_with_proxy_cancellable(url, proxy, timeout, 3, cancel).await {
            return ChannelStatus::GeoblockedConfirmed;
        }
    }

    ChannelStatus::GeoblockedUnconfirmed
}

#[cfg(test)]
mod tests {
    use super::{load_proxy_list, proxy_confirms_access};
    use crate::models::channel::ChannelStatus;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_path(prefix: &str) -> std::path::PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be monotonic")
            .as_nanos();
        std::env::temp_dir().join(format!("{prefix}-{unique}.txt"))
    }

    #[test]
    fn proxy_confirmation_requires_playable_content() {
        assert!(proxy_confirms_access(ChannelStatus::Alive));
        assert!(proxy_confirms_access(ChannelStatus::Drm));
        assert!(!proxy_confirms_access(ChannelStatus::Placeholder));
    }

    #[tokio::test]
    async fn geoblock_holds_one_connection_until_cancelled() {
        use tokio::time::{Duration, timeout};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxies = vec![format!("http://{}", listener.local_addr().unwrap()); 3];
        let cancel = tokio_util::sync::CancellationToken::new();
        let stalled_proxy = async {
            let (_connection, _) = listener.accept().await.unwrap();
            assert!(
                timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err(),
                "another proxy connected while the first request was pending"
            );
            cancel.cancel();
        };
        let check =
            super::confirm_geoblock("http://stream.example.invalid/live", &proxies, 5.0, &cancel);
        let (status, ()) = timeout(Duration::from_secs(2), async {
            tokio::join!(check, stalled_proxy)
        })
        .await
        .expect("cancellation should stop the pending check");
        assert_eq!(status, ChannelStatus::GeoblockedUnconfirmed);
    }

    #[test]
    fn load_proxy_list_rejects_malformed_json() {
        let path = unique_temp_path("iptv-proxy-malformed");
        std::fs::write(&path, "{not-json").expect("fixture file should be writable");

        let error = load_proxy_list(path.to_str().expect("path should be utf-8"))
            .expect_err("malformed json should be rejected");
        assert!(error.to_string().contains("Malformed proxy JSON"));

        std::fs::remove_file(path).expect("fixture file should be removable");
    }

    #[test]
    fn load_proxy_list_rejects_invalid_entries_only() {
        let path = unique_temp_path("iptv-proxy-invalid");
        std::fs::write(&path, "not-a-proxy\nstill-bad").expect("fixture file should be writable");

        let error = load_proxy_list(path.to_str().expect("path should be utf-8"))
            .expect_err("invalid proxy list should be rejected");
        assert!(error.to_string().contains("No valid proxy entries found"));

        std::fs::remove_file(path).expect("fixture file should be removable");
    }

    #[test]
    fn load_proxy_list_accepts_mixed_plain_text_with_comments() {
        let path = unique_temp_path("iptv-proxy-valid");
        std::fs::write(
            &path,
            "# comment\n127.0.0.1:8080\nhttp://localhost:3128\nnot-a-proxy",
        )
        .expect("fixture file should be writable");

        let proxies = load_proxy_list(path.to_str().expect("path should be utf-8"))
            .expect("proxy list should load");
        assert_eq!(proxies.len(), 2);
        assert!(proxies.iter().any(|p| p == "http://127.0.0.1:8080"));
        assert!(proxies.iter().any(|p| p == "http://localhost:3128"));

        std::fs::remove_file(path).expect("fixture file should be removable");
    }
}
