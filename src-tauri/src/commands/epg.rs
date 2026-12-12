use std::collections::HashSet;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::Manager;
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

use crate::engine::epg::{self, EpgIndex, EpgProgramme};
use crate::error::AppError;
use crate::state::AppState;

const MAX_EPG_SOURCES_PER_LOAD: usize = 32;

struct CancellableReader<R> {
    inner: R,
    cancel: CancellationToken,
}

impl<R: Read> Read for CancellableReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel.is_cancelled() {
            // Not `Interrupted`: BufReader and the XML parser retry that kind
            // forever, which kept a superseded load spinning while holding
            // the load lock.
            return Err(std::io::Error::other("EPG load superseded"));
        }
        self.inner.read(buffer)
    }
}

fn superseded_error() -> AppError {
    AppError::Other("EPG load superseded".to_string())
}

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct EpgLoadSummary {
    pub sources_requested: usize,
    pub sources_loaded: usize,
    pub failed_sources: Vec<String>,
    pub channels_matched: usize,
    pub programme_count: usize,
}

fn epg_cache_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    app.path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("iptv-checker"))
        .join("epg")
}

#[derive(Debug)]
struct LoadedEpgBatch {
    index: EpgIndex,
    sources_loaded: usize,
    loaded_source_ids: HashSet<String>,
    failed_sources: Vec<String>,
    failed_source_ids: HashSet<String>,
}

async fn parse_epg_source(
    path: PathBuf,
    source: String,
    wanted: Arc<HashSet<String>>,
    cancel: &CancellationToken,
) -> Result<EpgIndex, AppError> {
    let parse_path = path.clone();
    let parse_cancel = cancel.clone();
    let parse_result = match tokio::task::spawn_blocking(move || {
        let mut partial = EpgIndex::default();
        let reader = epg::open_guide_file(&parse_path)?;
        epg::parse_xmltv_into_with_source(
            CancellableReader {
                inner: reader,
                cancel: parse_cancel,
            },
            &wanted,
            &source,
            &mut partial,
        )?;
        Ok::<EpgIndex, AppError>(partial)
    })
    .await
    {
        Ok(result) => result,
        Err(error) => Err(AppError::Other(format!("EPG parse task failed: {error}"))),
    };
    if cancel.is_cancelled() {
        return Err(superseded_error());
    }
    if parse_result.is_err() {
        let _ = tokio::fs::remove_file(&path).await;
    }
    parse_result
}

async fn load_epg_sources(
    sources: Vec<String>,
    wanted: Arc<HashSet<String>>,
    cache_dir: PathBuf,
    accept_invalid_certs: bool,
    force_refresh: bool,
    cancel: CancellationToken,
) -> Result<LoadedEpgBatch, AppError> {
    load_epg_sources_with_cache_limit(
        sources,
        wanted,
        cache_dir,
        accept_invalid_certs,
        force_refresh,
        cancel,
        epg::EPG_CACHE_MAX_BYTES_LIMIT,
    )
    .await
}

async fn load_epg_sources_with_cache_limit(
    sources: Vec<String>,
    wanted: Arc<HashSet<String>>,
    cache_dir: PathBuf,
    accept_invalid_certs: bool,
    force_refresh: bool,
    cancel: CancellationToken,
    max_cache_bytes: u64,
) -> Result<LoadedEpgBatch, AppError> {
    let mut index = EpgIndex::default();
    let mut failed_sources = Vec::new();
    let mut failed_source_ids = HashSet::new();
    let mut loaded_source_ids = HashSet::new();
    let mut sources_loaded = 0usize;

    if sources.is_empty() {
        if cancel.is_cancelled() {
            return Err(superseded_error());
        }
        return Ok(LoadedEpgBatch {
            index,
            sources_loaded,
            loaded_source_ids,
            failed_sources,
            failed_source_ids,
        });
    }

    if cancel.is_cancelled() {
        return Err(superseded_error());
    }

    if let Err(error) = epg::prepare_epg_cache_dir(&cache_dir).await {
        for source in sources {
            failed_source_ids.insert(source.clone());
            let redacted_source = epg::redact_epg_source(&source);
            log::warn!("EPG source {redacted_source} failed: {error}");
            failed_sources.push(redacted_source);
        }
        return Ok(LoadedEpgBatch {
            index,
            sources_loaded,
            loaded_source_ids,
            failed_sources,
            failed_source_ids,
        });
    }

    let client_slot = OnceCell::new();
    let mut any_downloaded_fresh = false;
    // Different origins can redirect to the same single-connection provider.
    for source in sources {
        if cancel.is_cancelled() {
            break;
        }
        let result = async {
            let (path, downloaded_fresh) = epg::download_epg_source_with_client(
                &source,
                &cache_dir,
                &client_slot,
                accept_invalid_certs,
                force_refresh,
                &cancel,
            )
            .await?;
            if downloaded_fresh {
                any_downloaded_fresh = true;
                epg::prune_epg_cache_async_with_limit(
                    &cache_dir,
                    HashSet::from([path.clone()]),
                    max_cache_bytes,
                )
                .await;
            }
            parse_epg_source(path, source.clone(), Arc::clone(&wanted), &cancel).await
        }
        .await;
        if cancel.is_cancelled() {
            break;
        }
        match result {
            Ok(partial) => {
                index.merge(partial);
                loaded_source_ids.insert(source);
                sources_loaded += 1;
            }
            Err(error) => {
                failed_source_ids.insert(source.clone());
                let redacted_source = epg::redact_epg_source(&source);
                log::warn!("EPG source {redacted_source} failed: {error}");
                failed_sources.push(redacted_source);
            }
        }
    }

    // The last reader has finished, so even an oversized active file can be
    // evicted now. Do this on cancellation too.
    if any_downloaded_fresh {
        epg::prune_epg_cache_async_with_limit(&cache_dir, HashSet::new(), max_cache_bytes).await;
    }
    if cancel.is_cancelled() {
        return Err(superseded_error());
    }

    Ok(LoadedEpgBatch {
        index,
        sources_loaded,
        loaded_source_ids,
        failed_sources,
        failed_source_ids,
    })
}

/// Download and index the given XMLTV sources, keeping only programmes for
/// the supplied tvg-ids. Replaces the app-wide EPG index.
#[tauri::command]
pub async fn load_epg(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    sources: Vec<String>,
    tvg_ids: Vec<String>,
    force_refresh: bool,
) -> Result<EpgLoadSummary, AppError> {
    if sources.len() > MAX_EPG_SOURCES_PER_LOAD {
        return Err(AppError::Other(format!(
            "EPG source count exceeds the limit of {MAX_EPG_SOURCES_PER_LOAD}"
        )));
    }

    let cancel = {
        let mut current = state.epg_load_cancel.lock().await;
        current.cancel();
        *current = CancellationToken::new();
        current.clone()
    };
    let _guard = tokio::select! {
        _ = cancel.cancelled() => return Err(superseded_error()),
        guard = state.epg_load_lock.lock() => guard,
    };
    let sources_requested = sources.len();
    let wanted: Arc<HashSet<String>> = Arc::new(
        tvg_ids
            .iter()
            .filter(|id| !id.is_empty())
            .cloned()
            .collect(),
    );
    if wanted.is_empty() {
        // Nothing to index (results not populated yet, or a superseded call):
        // leave whatever guide is loaded rather than replacing it with nothing.
        if cancel.is_cancelled() {
            return Err(superseded_error());
        }
        return Ok(EpgLoadSummary {
            sources_requested,
            sources_loaded: 0,
            failed_sources: Vec::new(),
            channels_matched: 0,
            programme_count: 0,
        });
    }

    let accept_invalid_certs = state.settings.lock().await.accept_invalid_certs;
    let cache_dir = epg_cache_dir(&app);

    let LoadedEpgBatch {
        mut index,
        sources_loaded,
        loaded_source_ids,
        failed_sources,
        mut failed_source_ids,
    } = load_epg_sources(
        sources,
        Arc::clone(&wanted),
        cache_dir,
        accept_invalid_certs,
        force_refresh,
        cancel.clone(),
    )
    .await?;

    if cancel.is_cancelled() {
        return Err(superseded_error());
    }

    if sources_loaded > 0 {
        failed_source_ids.retain(|source| !loaded_source_ids.contains(source));
        if !failed_source_ids.is_empty() {
            let previous = state.epg.lock().await.clone();
            if let Some(previous) = previous {
                index.merge_sources_from(&previous, &failed_source_ids, &wanted);
            }
        }
    }

    let retained_index = if sources_requested > 0 && sources_loaded == 0 {
        state.epg.lock().await.clone()
    } else {
        None
    };
    let summary_index = retained_index.as_deref().unwrap_or(&index);
    let summary = EpgLoadSummary {
        sources_requested,
        sources_loaded,
        failed_sources,
        channels_matched: summary_index.matched_channel_count(&tvg_ids),
        programme_count: summary_index.programme_count(),
    };
    log::info!(
        "EPG loaded: {} sources, {} channels, {} programmes",
        summary.sources_loaded,
        summary.channels_matched,
        summary.programme_count
    );
    if sources_requested == 0 || sources_loaded > 0 {
        *state.epg.lock().await = Some(Arc::new(index));
    } else {
        log::warn!("All EPG sources failed; retaining the previously loaded guide");
    }
    Ok(summary)
}

#[tauri::command]
pub async fn cancel_epg_load(state: tauri::State<'_, Arc<AppState>>) -> Result<(), AppError> {
    state.epg_load_cancel.lock().await.cancel();
    Ok(())
}

/// Programmes for one channel overlapping `[from, to)` (epoch seconds).
#[tauri::command]
pub async fn get_epg_programmes(
    state: tauri::State<'_, Arc<AppState>>,
    sources: Vec<String>,
    tvg_id: String,
    from: i64,
    to: i64,
) -> Result<Vec<EpgProgramme>, AppError> {
    let index = state.epg.lock().await.clone();
    Ok(index
        .map(|index| index.programmes_for_sources(&sources, &tvg_id, from, to))
        .unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;

    #[test]
    fn cancelled_reader_fails_instead_of_retrying() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let mut reader = std::io::BufReader::new(CancellableReader {
            inner: std::io::Cursor::new(b"<tv></tv>".to_vec()),
            cancel,
        });
        let error = reader.fill_buf().expect_err("cancelled read must fail");
        assert_ne!(error.kind(), std::io::ErrorKind::Interrupted);
    }

    #[tokio::test]
    async fn downloads_in_request_order_even_when_another_origin_redirects_to_the_provider() {
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        use tokio::time::timeout;

        let provider = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider_addr = provider.local_addr().unwrap();
        let redirect = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct = format!("http://{provider_addr}/s1.xml");
        let redirected = format!("http://{}/guide.xml", redirect.local_addr().unwrap());

        let redirect_server = async {
            let (mut socket, _) = redirect.accept().await.unwrap();
            let mut request = String::new();
            BufReader::new(&mut socket)
                .read_line(&mut request)
                .await
                .unwrap();
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{provider_addr}/s2.xml\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        };
        let content_server = async {
            for n in 1..=2 {
                let (mut socket, _) = provider.accept().await.unwrap();
                let mut request = String::new();
                BufReader::new(&mut socket)
                    .read_line(&mut request)
                    .await
                    .unwrap();
                assert!(request.starts_with(&format!("GET /s{n}.xml ")));
                let body = format!(
                    r#"<tv><programme start="20260828200000" stop="20260828210000" channel="ch1"><title>Source {n}</title></programme></tv>"#
                );
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(headers.as_bytes()).await.unwrap();
                if n == 1 {
                    assert!(
                        timeout(Duration::from_millis(100), provider.accept())
                            .await
                            .is_err(),
                        "second download reached the provider before the first body finished"
                    );
                }
                socket.write_all(body.as_bytes()).await.unwrap();
            }
        };

        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-redirect-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let load = load_epg_sources(
            vec![direct.clone(), redirected.clone()],
            Arc::new(HashSet::from(["ch1".to_string()])),
            dir.clone(),
            false,
            true,
            CancellationToken::new(),
        );
        let (batch, (), ()) = timeout(Duration::from_secs(5), async {
            tokio::join!(load, redirect_server, content_server)
        })
        .await
        .expect("both downloads should finish");
        let _ = std::fs::remove_dir_all(&dir);

        let batch = batch.unwrap();
        assert_eq!(batch.sources_loaded, 2);
        assert!(batch.failed_sources.is_empty());
        for (source, title) in [(direct, "Source 1"), (redirected, "Source 2")] {
            let programmes = batch
                .index
                .programmes_for_sources(&[source], "ch1", 0, i64::MAX);
            assert_eq!(programmes.len(), 1);
            assert_eq!(programmes[0].title, title);
        }
    }

    #[tokio::test]
    async fn repeated_url_with_force_refresh_preserves_request_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind dup server");
        let addr = listener.local_addr().expect("dup addr");
        let request_count = Arc::new(AtomicUsize::new(0));
        let count_clone = Arc::clone(&request_count);

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let seq = count_clone.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut req = vec![0u8; 512];
                    let _ = socket.read(&mut req).await;
                    let body = if seq == 0 {
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>First Response</title></programme></tv>"
                    } else {
                        "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>Second Response</title></programme></tv>"
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-dup-order-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let dup_url = format!("http://{addr}/dup.xml");
        let wanted = Arc::new(HashSet::from(["ch1".to_string()]));

        let batch = load_epg_sources(
            vec![dup_url.clone(), dup_url.clone()],
            wanted,
            dir.clone(),
            false,
            true,
            CancellationToken::new(),
        )
        .await
        .expect("duplicate URL load should succeed");

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(request_count.load(Ordering::SeqCst), 2);
        assert_eq!(batch.sources_loaded, 2);
        let programmes = batch
            .index
            .programmes_for_sources(&[dup_url], "ch1", 0, i64::MAX);
        assert_eq!(programmes.len(), 1);
        assert_eq!(
            programmes[0].title, "First Response",
            "index 0 must receive the first forced-refresh response in request order"
        );
    }

    #[tokio::test]
    async fn repeated_urls_dedupe_merged_programmes_and_preserve_failure_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dup_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind dup server");
        let dup_addr = dup_listener.local_addr().expect("dup addr");
        let fail_a_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fail_a server");
        let fail_a_addr = fail_a_listener.local_addr().expect("fail_a addr");
        let fail_b_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fail_b server");
        let fail_b_addr = fail_b_listener.local_addr().expect("fail_b addr");

        let request_count = Arc::new(AtomicUsize::new(0));
        let count_clone = Arc::clone(&request_count);
        let dup_server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = dup_listener.accept().await else {
                    break;
                };
                let seq = count_clone.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut req = vec![0u8; 512];
                    let _ = socket.read(&mut req).await;
                    let body = if seq == 0 {
                        concat!(
                            "<tv>",
                            "<programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>First</title></programme>",
                            "<programme start=\"20260828210000\" stop=\"20260828220000\" channel=\"ch1\"><title>Shared</title></programme>",
                            "</tv>"
                        )
                    } else {
                        concat!(
                            "<tv>",
                            "<programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>Second</title></programme>",
                            "<programme start=\"20260828210000\" stop=\"20260828220000\" channel=\"ch1\"><title>Shared</title></programme>",
                            "<programme start=\"20260828220000\" stop=\"20260828230000\" channel=\"ch1\"><title>Third</title></programme>",
                            "</tv>"
                        )
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let fail_a_server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = fail_a_listener.accept().await {
                let mut req = vec![0u8; 512];
                let _ = socket.read(&mut req).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\noops")
                    .await;
            }
        });
        let fail_b_server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = fail_b_listener.accept().await {
                let mut req = vec![0u8; 512];
                let _ = socket.read(&mut req).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 7\r\nConnection: close\r\n\r\nmissing")
                    .await;
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-dup-dedupe-order-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let dup_url = format!("http://{dup_addr}/dup.xml");
        let fail_a = format!("http://{fail_a_addr}/fail-a.xml");
        let fail_b = format!("http://{fail_b_addr}/fail-b.xml");
        let wanted = Arc::new(HashSet::from(["ch1".to_string()]));

        let batch = load_epg_sources(
            vec![
                dup_url.clone(),
                fail_a.clone(),
                dup_url.clone(),
                fail_b.clone(),
            ],
            wanted,
            dir.clone(),
            false,
            true,
            CancellationToken::new(),
        )
        .await
        .expect("mixed duplicate batch should complete");

        dup_server.abort();
        fail_a_server.abort();
        fail_b_server.abort();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(request_count.load(Ordering::SeqCst), 2);
        assert_eq!(batch.sources_loaded, 2);
        assert!(batch.loaded_source_ids.contains(&dup_url));
        assert!(batch.failed_source_ids.contains(&fail_a));
        assert!(batch.failed_source_ids.contains(&fail_b));
        assert_eq!(
            batch.failed_sources,
            vec![
                epg::redact_epg_source(&fail_a),
                epg::redact_epg_source(&fail_b),
            ],
            "failed_sources must stay in input order"
        );
        let titles: Vec<String> = batch
            .index
            .programmes_for_sources(&[dup_url], "ch1", 0, i64::MAX)
            .into_iter()
            .map(|p| p.title)
            .collect();
        assert_eq!(titles, vec!["First", "Shared", "Third"]);
    }

    #[tokio::test]
    async fn enforces_cache_cap_across_multi_source_batch_and_cancelled_downloads() {
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        fn cached_bin_bytes(dir: &std::path::Path) -> u64 {
            std::fs::read_dir(dir)
                .expect("read cache dir")
                .flatten()
                .filter_map(|entry| {
                    let path = entry.path();
                    let name = path.file_name()?.to_str()?;
                    if name.starts_with("epg-") && name.ends_with(".bin") {
                        Some(entry.metadata().ok()?.len())
                    } else {
                        None
                    }
                })
                .sum()
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind cache cap server");
        let addr = listener.local_addr().expect("cache cap addr");
        let (slow_started_tx, slow_started_rx) = tokio::sync::oneshot::channel();
        let slow_started_tx = Arc::new(tokio::sync::Mutex::new(Some(slow_started_tx)));
        let slow_started_clone = Arc::clone(&slow_started_tx);

        let body_template = |n: usize| {
            format!(
                "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>Source {n}</title><desc>{}</desc></programme></tv>",
                "x".repeat(80)
            )
        };
        let single_body_len = body_template(1).len() as u64;

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let slow_tx = Arc::clone(&slow_started_clone);
                tokio::spawn(async move {
                    let mut req = vec![0u8; 512];
                    let n = socket.read(&mut req).await.unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&req[..n]);
                    let path = req_str
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if path == "/slow.xml" {
                        if let Some(tx) = slow_tx.lock().await.take() {
                            let _ = tx.send(());
                        }
                        tokio::time::sleep(Duration::from_secs(30)).await;
                        return;
                    }
                    let idx = match path {
                        "/c1.xml" => 1,
                        "/c2.xml" => 2,
                        "/c3.xml" => 3,
                        _ => 4,
                    };
                    let body = body_template(idx);
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-cache-cap-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let cap = single_body_len - 1;
        let wanted = Arc::new(HashSet::from(["ch1".to_string()]));

        // Each file exceeds the cap but must survive until it has been parsed.
        let batch = load_epg_sources_with_cache_limit(
            vec![
                format!("http://{addr}/c1.xml"),
                format!("http://{addr}/c2.xml"),
                format!("http://{addr}/c3.xml"),
            ],
            Arc::clone(&wanted),
            dir.clone(),
            false,
            true,
            CancellationToken::new(),
            cap,
        )
        .await
        .expect("multi-source batch should load");
        assert_eq!(batch.sources_loaded, 3);
        let bytes_after_batch = cached_bin_bytes(&dir);
        assert!(
            bytes_after_batch <= cap,
            "cache bytes {bytes_after_batch} must not exceed cap {cap}"
        );

        // A cancelled batch must still prune after committing one download.
        let cap = single_body_len + 20;
        let dir_cancel = dir.join("cancel-case");
        std::fs::create_dir_all(&dir_cancel).expect("create cancel cache dir");
        let old_cached = dir_cancel.join("epg-old.bin");
        std::fs::write(&old_cached, vec![b'a'; (single_body_len as usize) + 50])
            .expect("write old cache file");
        std::fs::OpenOptions::new()
            .write(true)
            .open(&old_cached)
            .expect("open old cache file")
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .expect("age old cache file");

        let fast_url = format!("http://{addr}/c4.xml");
        let slow_url = format!("http://{addr}/slow.xml");
        let fast_cache_path = epg::cache_path_for(&dir_cancel, &fast_url);
        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        let trigger_task = tokio::spawn(async move {
            slow_started_rx.await.expect("second download started");
            let bytes_before_cancel = cached_bin_bytes(fast_cache_path.parent().unwrap());
            cancel_trigger.cancel();
            assert!(
                fast_cache_path.exists(),
                "first source should commit before cancel"
            );
            assert!(
                bytes_before_cancel <= cap,
                "prune before the next download completes"
            );
        });

        let err = load_epg_sources_with_cache_limit(
            vec![fast_url, slow_url],
            wanted,
            dir_cancel.clone(),
            false,
            true,
            cancel,
            cap,
        )
        .await
        .expect_err("cancelled batch must return superseded error");
        trigger_task.await.expect("trigger task");
        assert!(err.to_string().contains("superseded"));
        assert!(
            !old_cached.exists(),
            "old cache entry must be evicted when a cancelled batch committed a download"
        );
        let bytes_after_cancel = cached_bin_bytes(&dir_cancel);
        assert!(
            bytes_after_cancel <= cap,
            "cancelled batch cache bytes {bytes_after_cancel} must not exceed cap {cap}"
        );

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
