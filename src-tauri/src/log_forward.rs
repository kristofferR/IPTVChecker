//! Forwards log records to the webviews in batches as `log://log-batch`.
//!
//! This replaces tauri-plugin-log's Webview target, which clones the
//! `AppHandle` for every record and drops the clone in a spawned task. On
//! Linux an `AppHandle` shares tao's window set through a non-atomic `Rc`, so
//! clones and drops racing across scan workers corrupt the heap and abort the
//! app. Here the logger only queues records, and one thread drains and emits
//! them in batches through a single handle; `emit` borrows the webviews
//! without cloning the handle.

use std::sync::{Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_log::{LogLevel, Target, TargetKind, fern};

const LOG_BATCH_EVENT: &str = "log://log-batch";
const MAX_BATCH_SIZE: usize = 1000;
const MAX_BATCH_WAIT: Duration = Duration::from_millis(50);

#[derive(Clone, Serialize)]
struct LogPayload {
    message: String,
    level: LogLevel,
}

struct Queue {
    tx: mpsc::Sender<LogPayload>,
    rx: Mutex<Option<mpsc::Receiver<LogPayload>>>,
}

fn queue() -> &'static Queue {
    static QUEUE: OnceLock<Queue> = OnceLock::new();
    QUEUE.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        Queue {
            tx,
            rx: Mutex::new(Some(rx)),
        }
    })
}

/// A log target that queues records for the webviews. Records logged before
/// [`start`] runs are kept and emitted once it does; like any Tauri event,
/// they only reach webviews that are already listening.
pub fn target() -> Target {
    let tx = queue().tx.clone();
    Target::new(TargetKind::Dispatch(fern::Dispatch::new().chain(
        fern::Output::call(move |record| {
            let _ = tx.send(LogPayload {
                message: record.args().to_string(),
                level: record.level().into(),
            });
        }),
    )))
}

fn run_forward_loop<F>(
    rx: mpsc::Receiver<LogPayload>,
    max_batch_size: usize,
    max_wait: Duration,
    mut emit: F,
) where
    F: FnMut(&[LogPayload]),
{
    let max_batch_size = max_batch_size.max(1);
    let mut batch = Vec::with_capacity(max_batch_size.min(MAX_BATCH_SIZE));

    while let Ok(first) = rx.recv() {
        batch.push(first);
        let deadline = Instant::now() + max_wait;
        let mut disconnected = false;

        while batch.len() < max_batch_size {
            loop {
                if batch.len() >= max_batch_size {
                    break;
                }
                match rx.try_recv() {
                    Ok(payload) => batch.push(payload),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }

            if disconnected || batch.len() >= max_batch_size {
                break;
            }

            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if remaining.is_zero() {
                break;
            }

            match rx.recv_timeout(remaining) {
                Ok(payload) => batch.push(payload),
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }

        emit(&batch);
        batch.clear();

        if disconnected {
            break;
        }
    }
}

/// Starts delivering queued records. Call once, from the app's setup.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let Some(rx) = queue().rx.lock().ok().and_then(|mut rx| rx.take()) else {
        return;
    };
    // The only clone: made here on the main thread and owned by the
    // forwarding thread for the life of the process.
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("log-forward".into())
        .spawn(move || {
            run_forward_loop(rx, MAX_BATCH_SIZE, MAX_BATCH_WAIT, |batch| {
                let _ = app.emit(LOG_BATCH_EVENT, batch);
            });
        });
    if let Err(error) = spawned {
        eprintln!("Could not start log forwarding to the webview: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(message: &str, level: log::Level) -> LogPayload {
        LogPayload {
            message: message.into(),
            level: level.into(),
        }
    }

    // Frontend log consumers read a batch array of `{ message, level }` with
    // tauri-plugin-log's numeric levels (Trace=1..Error=5).
    #[test]
    fn batch_payload_matches_expected_event_shape() {
        let batch = vec![
            payload("attempt 1/2", log::Level::Debug),
            payload("scan finished", log::Level::Warn),
            payload("connection refused", log::Level::Error),
        ];
        assert_eq!(
            serde_json::to_value(&batch).unwrap(),
            serde_json::json!([
                { "message": "attempt 1/2", "level": 2 },
                { "message": "scan finished", "level": 4 },
                { "message": "connection refused", "level": 5 },
            ])
        );
    }

    #[test]
    fn drains_queued_records_in_order_and_respects_batch_size_cap() {
        let (tx, rx) = mpsc::channel();
        for index in 0..7 {
            tx.send(payload(&format!("line {index}"), log::Level::Debug))
                .unwrap();
        }
        drop(tx);

        let mut emitted: Vec<Vec<String>> = Vec::new();
        run_forward_loop(rx, 3, Duration::from_secs(5), |batch| {
            emitted.push(batch.iter().map(|entry| entry.message.clone()).collect());
        });

        assert_eq!(
            emitted,
            vec![
                vec!["line 0", "line 1", "line 2"],
                vec!["line 3", "line 4", "line 5"],
                vec!["line 6"],
            ]
        );
    }

    #[test]
    fn flushes_partial_batch_after_wait_window_while_sender_stays_open() {
        let (tx, rx) = mpsc::channel();
        let (emitted_tx, emitted_rx) = mpsc::channel();

        let worker = std::thread::spawn(move || {
            run_forward_loop(rx, 100, Duration::from_millis(20), |batch| {
                let messages: Vec<String> =
                    batch.iter().map(|entry| entry.message.clone()).collect();
                let _ = emitted_tx.send(messages);
            });
        });

        tx.send(payload("first", log::Level::Info)).unwrap();
        tx.send(payload("second", log::Level::Info)).unwrap();

        let first_batch = emitted_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("partial batch should flush after max_wait");
        assert_eq!(first_batch, vec!["first", "second"]);

        tx.send(payload("third", log::Level::Warn)).unwrap();
        drop(tx);

        let trailing_batch = emitted_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("trailing batch should flush on disconnect");
        assert_eq!(trailing_batch, vec!["third"]);

        worker.join().unwrap();
    }
}
