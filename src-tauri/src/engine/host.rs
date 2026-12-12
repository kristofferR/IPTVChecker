//! The seam between the engine and the process hosting it.
//!
//! Engine code reports events and finds its state, directories and stored
//! values through [`Host`], so the same scan runs under the Tauri app, which
//! forwards events to the webview, and under the headless CLI, which has no
//! window at all.

use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::{Emitter, Manager};
use tauri_plugin_store::StoreExt;

use crate::error::AppError;
use crate::state::AppState;

/// The app's `settings.json` store: settings, saved playlists, presets.
pub const SETTINGS_STORE_FILE: &str = "settings.json";

pub trait Host: Send + Sync + 'static {
    fn app_state(&self) -> &Arc<AppState>;

    /// Whether this host consumes events named `event`. Returning `false`
    /// lets [`emit`](dyn Host::emit) skip serializing unused payloads.
    fn wants_event(&self, _event: &str) -> bool {
        true
    }

    /// Deliver an event whose payload is already JSON. Call
    /// [`emit`](dyn Host::emit) instead.
    fn emit_json(&self, event: &str, payload: String);

    fn app_data_dir(&self) -> Result<PathBuf, AppError>;

    fn temp_dir(&self) -> PathBuf;

    /// Where bundled resources live, for hosts that have such a place.
    fn resource_dir(&self) -> Option<PathBuf>;

    /// A value from the persisted settings store.
    fn stored(&self, key: &str) -> Option<serde_json::Value>;

    /// An owned handle, for tasks that outlive the caller's borrow.
    fn share(&self) -> Arc<dyn Host>;
}

impl dyn Host {
    /// Report an event to whoever is watching: the webview's listeners, or
    /// the CLI's progress output.
    pub fn emit<S: Serialize>(&self, event: &str, payload: S) {
        if !self.wants_event(event) {
            return;
        }
        match serde_json::to_string(&payload) {
            Ok(json) => self.emit_json(event, json),
            Err(error) => log::warn!("Failed to serialize `{event}` event: {error}"),
        }
    }
}

impl Host for tauri::AppHandle {
    fn app_state(&self) -> &Arc<AppState> {
        self.state::<Arc<AppState>>().inner()
    }

    fn emit_json(&self, event: &str, payload: String) {
        let _ = self.emit_str(event, payload);
    }

    fn app_data_dir(&self) -> Result<PathBuf, AppError> {
        self.path().app_data_dir().map_err(|error| {
            AppError::Other(format!("Failed to resolve app data directory: {error}"))
        })
    }

    fn temp_dir(&self) -> PathBuf {
        self.path()
            .temp_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
    }

    fn resource_dir(&self) -> Option<PathBuf> {
        self.path().resource_dir().ok()
    }

    fn stored(&self, key: &str) -> Option<serde_json::Value> {
        self.store(SETTINGS_STORE_FILE).ok()?.get(key)
    }

    fn share(&self) -> Arc<dyn Host> {
        Arc::new(self.clone())
    }
}

/// A host with no window: the CLI's, and what tests run the engine under.
/// Its store is a snapshot and is never written back, so a running app's
/// settings are not overwritten.
#[derive(Clone)]
pub struct HeadlessHost(Arc<Headless>);

/// Receives an event's name and JSON payload.
type EventHandler = Box<dyn Fn(&str, &str) + Send + Sync>;
/// Filters which event names the headless host wants serialized.
type EventFilter = Box<dyn Fn(&str) -> bool + Send + Sync>;

struct Headless {
    state: Arc<AppState>,
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    store: serde_json::Map<String, serde_json::Value>,
    wants_event: Option<EventFilter>,
    on_event: EventHandler,
}

impl HeadlessHost {
    /// `store` is the settings store's content. Events arrive at `on_event`
    /// as their name and JSON payload.
    pub fn new(
        data_dir: PathBuf,
        store: serde_json::Map<String, serde_json::Value>,
        on_event: impl Fn(&str, &str) + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(Headless {
            state: AppState::new(),
            data_dir,
            resource_dir: None,
            store,
            wants_event: None,
            on_event: Box::new(on_event),
        }))
    }

    /// Like [`new`](Self::new), but also exposes a bundled resource directory
    /// (for benchmarks or harnesses locating sidecars in release builds).
    pub fn with_resource_dir(
        data_dir: PathBuf,
        resource_dir: PathBuf,
        store: serde_json::Map<String, serde_json::Value>,
        on_event: impl Fn(&str, &str) + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(Headless {
            state: AppState::new(),
            data_dir,
            resource_dir: Some(resource_dir),
            store,
            wants_event: None,
            on_event: Box::new(on_event),
        }))
    }

    /// Like [`new`](Self::new), but skips JSON serialization for events where
    /// `wants_event` returns `false`.
    pub fn with_event_filter(
        data_dir: PathBuf,
        store: serde_json::Map<String, serde_json::Value>,
        wants_event: impl Fn(&str) -> bool + Send + Sync + 'static,
        on_event: impl Fn(&str, &str) + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(Headless {
            state: AppState::new(),
            data_dir,
            resource_dir: None,
            store,
            wants_event: Some(Box::new(wants_event)),
            on_event: Box::new(on_event),
        }))
    }
}

impl Host for HeadlessHost {
    fn app_state(&self) -> &Arc<AppState> {
        &self.0.state
    }

    fn wants_event(&self, event: &str) -> bool {
        self.0.wants_event.as_ref().is_none_or(|f| f(event))
    }

    fn emit_json(&self, event: &str, payload: String) {
        (self.0.on_event)(event, &payload);
    }

    fn app_data_dir(&self) -> Result<PathBuf, AppError> {
        Ok(self.0.data_dir.clone())
    }

    fn temp_dir(&self) -> PathBuf {
        std::env::temp_dir()
    }

    fn resource_dir(&self) -> Option<PathBuf> {
        self.0.resource_dir.clone()
    }

    fn stored(&self, key: &str) -> Option<serde_json::Value> {
        self.0.store.get(key).cloned()
    }

    fn share(&self) -> Arc<dyn Host> {
        Arc::new(self.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct PanicOnSerialize;

    impl Serialize for PanicOnSerialize {
        fn serialize<S: serde::Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
            panic!("filtered event should not be serialized")
        }
    }

    #[test]
    fn headless_host_event_filter_skips_serializing_unwanted_events() {
        let received = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = Arc::clone(&received);
        let host = HeadlessHost::with_event_filter(
            std::env::temp_dir(),
            serde_json::Map::new(),
            |event| event == "scan://progress",
            move |event, _| {
                seen.lock().unwrap().push(event.to_string());
            },
        );
        let dyn_host: &dyn Host = &host;

        // Must NOT panic because `wants_event` short-circuits before `serde_json::to_string`.
        dyn_host.emit("scan://channel-results-batch", PanicOnSerialize);
        dyn_host.emit("scan://progress", serde_json::json!({"completed": 1}));

        assert_eq!(
            received.lock().unwrap().as_slice(),
            &["scan://progress".to_string()]
        );
    }
}
