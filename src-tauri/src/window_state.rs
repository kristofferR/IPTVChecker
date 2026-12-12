//! Window layouts the window-state plugin restores at the next start.
//!
//! Theater mode fullscreens the window only for a while, but the plugin cannot
//! tell that apart from a layout the user chose: if the app quits in theater
//! mode, it would reopen fullscreen at screen size. So the layout is saved
//! before theater mode starts and put back after the plugin's exit save.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

pub const FLAGS: StateFlags = StateFlags::SIZE
    .union(StateFlags::POSITION)
    .union(StateFlags::MAXIMIZED)
    .union(StateFlags::FULLSCREEN);

/// Saves every window's layout to disk and returns the entry for `label`.
pub fn save_layout(app: &AppHandle, label: &str) -> Option<Value> {
    if let Err(error) = app.save_window_state(FLAGS) {
        log::warn!("Failed to save window state: {error}");
        return None;
    }
    read_layouts(&state_file(app)?)?.remove(label)
}

/// Writes saved layouts back over the ones the plugin has just saved.
pub fn put_back_layouts(app: &AppHandle, layouts: HashMap<String, Value>) {
    if layouts.is_empty() {
        return;
    }
    let Some(path) = state_file(app) else {
        return;
    };
    let mut saved = read_layouts(&path).unwrap_or_default();
    saved.extend(layouts);
    let written = serde_json::to_vec_pretty(&saved)
        .map_err(|error| error.to_string())
        .and_then(|json| std::fs::write(&path, json).map_err(|error| error.to_string()));
    if let Err(error) = written {
        log::warn!("Failed to restore window layout: {error}");
    }
}

fn state_file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_config_dir().ok()?.join(app.filename()))
}

fn read_layouts(path: &Path) -> Option<Map<String, Value>> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}
