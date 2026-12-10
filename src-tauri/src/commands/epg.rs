use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::Manager;
use tokio::sync::{Mutex, OnceCell};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::engine::epg::{self, EpgIndex, EpgProgramme};
use crate::error::AppError;
use crate::state::AppState;

const MAX_EPG_SOURCES_PER_LOAD: usize = 32;
const EPG_LOAD_CONCURRENCY: usize = 4;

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

struct LoadedEpgBatch {
    index: EpgIndex,
    sources_loaded: usize,
    loaded_source_ids: HashSet<String>,
    failed_sources: Vec<String>,
    failed_source_ids: HashSet<String>,
}

struct EpgLoadContext {
    wanted: Arc<HashSet<String>>,
    cache_dir: PathBuf,
    client_slot: Arc<OnceCell<reqwest::Client>>,
    accept_invalid_certs: bool,
    force_refresh: bool,
    cancel: CancellationToken,
}

async fn load_one_epg_source(
    source: String,
    ctx: Arc<EpgLoadContext>,
    path_lock: Arc<Mutex<()>>,
) -> Result<(EpgIndex, PathBuf, bool), AppError> {
    let _path_guard = path_lock.lock().await;
    if ctx.cancel.is_cancelled() {
        return Err(superseded_error());
    }
    let (path, downloaded_fresh) = epg::download_epg_source_with_client(
        &source,
        &ctx.cache_dir,
        &ctx.client_slot,
        ctx.accept_invalid_certs,
        ctx.force_refresh,
        &ctx.cancel,
    )
    .await?;
    let source_identity = source;
    let parse_path = path.clone();
    let parse_cancel = ctx.cancel.clone();
    let wanted = Arc::clone(&ctx.wanted);
    let parse_result = match tokio::task::spawn_blocking(move || {
        let mut partial = EpgIndex::default();
        let reader = epg::open_guide_file(&parse_path)?;
        epg::parse_xmltv_into_with_source(
            CancellableReader {
                inner: reader,
                cancel: parse_cancel,
            },
            &wanted,
            &source_identity,
            &mut partial,
        )?;
        Ok::<EpgIndex, AppError>(partial)
    })
    .await
    {
        Ok(result) => result,
        Err(error) => Err(AppError::Other(format!("EPG parse task failed: {error}"))),
    };
    if ctx.cancel.is_cancelled() {
        return Err(superseded_error());
    }
    if parse_result.is_err() {
        let _ = tokio::fs::remove_file(&path).await;
    }
    parse_result.map(|partial| (partial, path, downloaded_fresh))
}

type SourceOutcome = Result<(EpgIndex, PathBuf, bool), AppError>;
type SourceLoadResult = (usize, String, SourceOutcome);

fn spawn_next_epg_source(
    join_set: &mut JoinSet<SourceLoadResult>,
    pending: &mut std::iter::Enumerate<std::vec::IntoIter<String>>,
    path_locks: &mut HashMap<PathBuf, Arc<Mutex<()>>>,
    ctx: &Arc<EpgLoadContext>,
) {
    if let Some((idx, source)) = pending.next() {
        let cache_path = epg::cache_path_for(&ctx.cache_dir, &source);
        let path_lock = Arc::clone(
            path_locks
                .entry(cache_path)
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        );
        let ctx = Arc::clone(ctx);
        let task_source = source.clone();
        join_set.spawn(async move {
            let outcome = load_one_epg_source(task_source, ctx, path_lock).await;
            (idx, source, outcome)
        });
    }
}

async fn load_epg_sources(
    sources: Vec<String>,
    wanted: Arc<HashSet<String>>,
    cache_dir: PathBuf,
    accept_invalid_certs: bool,
    force_refresh: bool,
    cancel: CancellationToken,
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

    let ctx = Arc::new(EpgLoadContext {
        wanted,
        cache_dir: cache_dir.clone(),
        client_slot: Arc::new(OnceCell::new()),
        accept_invalid_certs,
        force_refresh,
        cancel: cancel.clone(),
    });
    let mut path_locks: HashMap<PathBuf, Arc<Mutex<()>>> = HashMap::new();
    let total = sources.len();
    let mut pending = sources.into_iter().enumerate();
    let mut outcomes: Vec<Option<(String, SourceOutcome)>> = (0..total).map(|_| None).collect();
    let mut join_set = JoinSet::new();

    for _ in 0..EPG_LOAD_CONCURRENCY.min(total) {
        spawn_next_epg_source(&mut join_set, &mut pending, &mut path_locks, &ctx);
    }

    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok((idx, source, outcome)) => {
                outcomes[idx] = Some((source, outcome));
            }
            Err(error) => {
                return Err(AppError::Other(format!("EPG load task failed: {error}")));
            }
        }
        if !cancel.is_cancelled() {
            spawn_next_epg_source(&mut join_set, &mut pending, &mut path_locks, &ctx);
        }
    }

    if cancel.is_cancelled() {
        return Err(superseded_error());
    }

    let mut keep_paths = HashSet::new();
    let mut any_downloaded_fresh = false;

    for (source, outcome) in outcomes.into_iter().flatten() {
        match outcome {
            Ok((partial, path, downloaded_fresh)) => {
                index.merge(partial);
                loaded_source_ids.insert(source);
                sources_loaded += 1;
                if downloaded_fresh {
                    any_downloaded_fresh = true;
                }
                keep_paths.insert(path);
            }
            Err(error) => {
                failed_source_ids.insert(source.clone());
                let redacted_source = epg::redact_epg_source(&source);
                log::warn!("EPG source {redacted_source} failed: {error}");
                failed_sources.push(redacted_source);
            }
        }
    }

    if any_downloaded_fresh {
        epg::prune_epg_cache_async(&cache_dir, keep_paths).await;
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
    async fn loads_multiple_sources_concurrently_with_deterministic_order() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test server");
        let addr = listener.local_addr().expect("local addr");

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut req = vec![0u8; 1024];
                    let n = socket.read(&mut req).await.unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&req[..n]);
                    let path = req_str
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (status, body) = match path {
                        "/s1.xml" => (
                            "200 OK",
                            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>Source 1</title></programme></tv>",
                        ),
                        "/fail.xml" => ("500 Internal Server Error", "oops"),
                        "/s2.xml" => (
                            "200 OK",
                            "<tv><programme start=\"20260828200000\" stop=\"20260828210000\" channel=\"ch1\"><title>Source 2</title></programme></tv>",
                        ),
                        _ => ("404 Not Found", "missing"),
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "iptv-epg-concurrent-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let s1 = format!("http://{addr}/s1.xml");
        let fail = format!("http://{addr}/fail.xml");
        let s2 = format!("http://{addr}/s2.xml");
        let missing = format!("http://{addr}/missing.xml");
        let wanted = Arc::new(HashSet::from(["ch1".to_string()]));

        let batch = load_epg_sources(
            vec![
                s1.clone(),
                fail.clone(),
                s2.clone(),
                s1.clone(),
                missing.clone(),
            ],
            wanted,
            dir.clone(),
            false,
            true,
            CancellationToken::new(),
        )
        .await
        .expect("batch load should complete");

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(batch.sources_loaded, 3);
        assert_eq!(batch.failed_sources.len(), 2);
        assert!(batch.failed_source_ids.contains(&fail));
        assert!(batch.failed_source_ids.contains(&missing));
        assert_eq!(
            batch
                .index
                .programmes_for_sources(&[s1], "ch1", 0, i64::MAX)[0]
                .title,
            "Source 1"
        );
        assert_eq!(
            batch
                .index
                .programmes_for_sources(&[s2], "ch1", 0, i64::MAX)[0]
                .title,
            "Source 2"
        );
    }
}
