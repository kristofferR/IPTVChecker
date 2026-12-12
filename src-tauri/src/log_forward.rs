//! Forwards log records to the webviews as `log://log`, the event
//! `@tauri-apps/plugin-log`'s `attachLogger` listens for.
//!
//! This replaces tauri-plugin-log's Webview target, which clones the
//! `AppHandle` for every record and drops the clone in a spawned task. On
//! Linux an `AppHandle` shares tao's window set through a non-atomic `Rc`, so
//! clones and drops racing across scan workers corrupt the heap and abort the
//! app. Here the logger only queues records, and one thread emits them through
//! a single handle; `emit` borrows the webviews without cloning the handle.

use std::sync::{Mutex, OnceLock, mpsc};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_log::{LogLevel, Target, TargetKind, fern};

const LOG_EVENT: &str = "log://log";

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
/// [`start`] runs are kept and delivered once it does.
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
            for payload in rx {
                let _ = app.emit(LOG_EVENT, payload);
            }
        });
    if let Err(error) = spawned {
        eprintln!("Could not start log forwarding to the webview: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // `attachLogger` and the Log window read `{ message, level }` with the
    // plugin's numeric levels, as the replaced Webview target sent them.
    #[test]
    fn payload_matches_the_plugin_event_shape() {
        let payload = LogPayload {
            message: "scan finished".into(),
            level: log::Level::Warn.into(),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({ "message": "scan finished", "level": 4 })
        );
    }
}
