use std::sync::Arc;

use tauri::Manager;
use tokio_util::sync::CancellationToken;

use crate::engine::cast_proxy;
use crate::error::AppError;
use crate::state::{AppState, LocalPlaybackState};

#[tauri::command]
pub async fn start_local_playback(
    window: tauri::WebviewWindow,
    url: String,
    request_id: String,
) -> Result<String, AppError> {
    let parsed =
        url::Url::parse(&url).map_err(|_| AppError::Other("Invalid playback URL".into()))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(AppError::Other(
            "Playback requires an HTTP or HTTPS URL".into(),
        ));
    }
    let state = window.state::<Arc<AppState>>();
    let cancel = CancellationToken::new();
    let reservation = state.reserve_backend_playback();
    let finished = reservation.finished.clone();
    state
        .local_playback
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(
            window.label().to_string(),
            LocalPlaybackState {
                request_id: request_id.clone(),
                cancel: cancel.clone(),
                proxy: None,
                finished: finished.clone(),
            },
        );

    reservation.ready().await;
    let result = cast_proxy::start_local_playback(
        window.app_handle().clone(),
        url,
        cancel.clone(),
        reservation,
    )
    .await;
    let outcome = {
        let mut sessions = state
            .local_playback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match sessions
            .get_mut(window.label())
            .filter(|s| s.request_id == request_id)
        {
            Some(session) => match result {
                Ok(proxy) if !cancel.is_cancelled() => {
                    let url = proxy.url.clone();
                    session.proxy = Some(proxy);
                    Ok(url)
                }
                result => Err(result
                    .err()
                    .unwrap_or_else(|| AppError::Other("Playback cancelled".into()))),
            },
            None => Err(AppError::Other("Playback cancelled".into())),
        }
    };
    if outcome.is_err() {
        cancel.cancel();
        finished.cancelled().await;
        let mut sessions = state
            .local_playback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if sessions
            .get(window.label())
            .is_some_and(|s| s.request_id == request_id)
        {
            sessions.remove(window.label());
        }
    }
    outcome
}

#[tauri::command]
pub async fn stop_local_playback(window: tauri::WebviewWindow, request_id: String) {
    let state = window.state::<Arc<AppState>>();
    let finished = {
        let sessions = state
            .local_playback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        sessions
            .get(window.label())
            .filter(|session| session.request_id == request_id)
            .map(|session| {
                session.cancel.cancel();
                session.finished.clone()
            })
    };
    if let Some(finished) = finished {
        finished.cancelled().await;
        let mut sessions = state
            .local_playback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if sessions
            .get(window.label())
            .is_some_and(|s| s.request_id == request_id)
        {
            sessions.remove(window.label());
        }
    }
}

/// Theater mode: fills the screen with the player. Windows and Linux draw the
/// menu bar inside the window, where it would stay on top of the video, so it
/// is hidden while fullscreen. macOS hides its global menu bar by itself.
///
/// The layout from before is kept so quitting in theater mode does not reopen
/// the app fullscreen.
#[tauri::command]
pub fn set_player_fullscreen(window: tauri::Window, fullscreen: bool) -> Result<(), String> {
    let state = window.state::<Arc<AppState>>();
    let mut layouts = state
        .theater_layouts
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let result = if fullscreen {
        if !layouts.contains_key(window.label())
            && let Some(layout) =
                crate::window_state::save_layout(window.app_handle(), window.label())
        {
            layouts.insert(window.label().to_string(), layout);
        }
        window
            .hide_menu()
            .and_then(|()| window.set_fullscreen(true))
    } else {
        layouts.remove(window.label());
        window
            .set_fullscreen(false)
            .and_then(|()| window.show_menu())
    };
    result.map_err(|error| error.to_string())
}
