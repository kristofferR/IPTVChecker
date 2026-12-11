use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::models::channel::ChannelResult;
use crate::models::settings::{MIN_SAMPLE_CLIP_DURATION_SECS, validate_sample_clip_duration};

pub const MIN_TIMEOUT_SECS: f64 = 0.5;
pub const MAX_TIMEOUT_SECS: f64 = 300.0;
pub const MIN_EXTENDED_TIMEOUT_SECS: f64 = 1.0;
pub const MAX_EXTENDED_TIMEOUT_SECS: f64 = 600.0;
pub const MIN_FFPROBE_TIMEOUT_SECS: f64 = 1.0;
pub const MAX_FFPROBE_TIMEOUT_SECS: f64 = 300.0;
pub const MIN_FFMPEG_BITRATE_TIMEOUT_SECS: f64 = 5.0;
pub const MAX_FFMPEG_BITRATE_TIMEOUT_SECS: f64 = 300.0;
pub const MIN_CONCURRENCY: u32 = 1;
pub const MAX_CONCURRENCY: u32 = 20;
pub const MIN_RETRIES: u32 = 0;
pub const MAX_RETRIES: u32 = 10;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
#[derive(Default)]
pub enum RetryBackoff {
    #[default]
    None,
    Linear,
    Exponential,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ScanConfig {
    pub file_path: String,
    pub source_identity: Option<String>,
    #[serde(default)]
    pub playlist_display_name: Option<String>,
    pub group_filter: Option<String>,
    pub channel_search: Option<String>,
    pub selected_indices: Option<Vec<usize>>,
    #[serde(default)]
    pub hide_vod_content: bool,
    pub timeout: f64,
    pub extended_timeout: Option<f64>,
    pub concurrency: u32,
    pub retries: u32,
    pub retry_backoff: RetryBackoff,
    pub user_agent: String,
    pub skip_screenshots: bool,
    pub profile_bitrate: bool,
    pub ffprobe_timeout_secs: f64,
    pub ffmpeg_bitrate_timeout_secs: f64,
    #[serde(default)]
    pub accept_invalid_certs: bool,
    pub proxy_file: Option<String>,
    pub test_geoblock: bool,
    pub screenshots_dir: Option<String>,
    #[serde(default)]
    pub auto_capture_sample_clips: bool,
    #[serde(default = "default_sample_clip_duration_secs")]
    pub sample_clip_duration_secs: u32,
    pub client_capabilities: Option<ScanClientCapabilities>,
}

fn default_sample_clip_duration_secs() -> u32 {
    MIN_SAMPLE_CLIP_DURATION_SECS
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, ts_rs::TS)]
#[ts(export)]
pub struct ScanClientCapabilities {
    #[serde(default)]
    pub event_batch_v1: bool,
}

impl ScanConfig {
    pub fn validate(&self) -> Result<(), AppError> {
        if !self.timeout.is_finite()
            || self.timeout < MIN_TIMEOUT_SECS
            || self.timeout > MAX_TIMEOUT_SECS
        {
            return Err(AppError::Validation(format!(
                "Invalid timeout: must be between {} and {} seconds",
                MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS
            )));
        }

        if let Some(ext) = self.extended_timeout
            && (!ext.is_finite()
                || !(MIN_EXTENDED_TIMEOUT_SECS..=MAX_EXTENDED_TIMEOUT_SECS).contains(&ext))
        {
            return Err(AppError::Validation(format!(
                "Invalid extended timeout: must be between {} and {} seconds",
                MIN_EXTENDED_TIMEOUT_SECS, MAX_EXTENDED_TIMEOUT_SECS
            )));
        }

        if self.concurrency < MIN_CONCURRENCY || self.concurrency > MAX_CONCURRENCY {
            return Err(AppError::Validation(format!(
                "Invalid concurrency: must be between {} and {}",
                MIN_CONCURRENCY, MAX_CONCURRENCY
            )));
        }

        // No lower-bound check: MIN_RETRIES is 0, which u32 already enforces.
        if self.retries > MAX_RETRIES {
            return Err(AppError::Validation(format!(
                "Invalid retries: must be between {} and {}",
                MIN_RETRIES, MAX_RETRIES
            )));
        }

        if !self.ffprobe_timeout_secs.is_finite()
            || self.ffprobe_timeout_secs < MIN_FFPROBE_TIMEOUT_SECS
            || self.ffprobe_timeout_secs > MAX_FFPROBE_TIMEOUT_SECS
        {
            return Err(AppError::Validation(format!(
                "Invalid ffprobe timeout: must be between {} and {} seconds",
                MIN_FFPROBE_TIMEOUT_SECS, MAX_FFPROBE_TIMEOUT_SECS
            )));
        }

        if !self.ffmpeg_bitrate_timeout_secs.is_finite()
            || self.ffmpeg_bitrate_timeout_secs < MIN_FFMPEG_BITRATE_TIMEOUT_SECS
            || self.ffmpeg_bitrate_timeout_secs > MAX_FFMPEG_BITRATE_TIMEOUT_SECS
        {
            return Err(AppError::Validation(format!(
                "Invalid ffmpeg bitrate timeout: must be between {} and {} seconds",
                MIN_FFMPEG_BITRATE_TIMEOUT_SECS, MAX_FFMPEG_BITRATE_TIMEOUT_SECS
            )));
        }

        validate_sample_clip_duration(self.sample_clip_duration_secs)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ScanProgress {
    pub completed: usize,
    pub total: usize,
    pub alive: usize,
    pub dead: usize,
    #[serde(default)]
    pub placeholder: usize,
    pub geoblocked: usize,
    #[serde(default)]
    pub drm: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ScanSummary {
    pub total: usize,
    pub alive: usize,
    pub dead: usize,
    #[serde(default)]
    pub placeholder: usize,
    pub geoblocked: usize,
    #[serde(default)]
    pub drm: usize,
    pub low_framerate: usize,
    pub mislabeled: usize,
    #[serde(default)]
    pub playlist_score: Option<PlaylistScore>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, ts_rs::TS)]
#[ts(export)]
pub struct PlaylistScore {
    pub overall: f64,
    pub ping: f64,
    pub content: f64,
    pub quality: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ScanEvent<T> {
    pub run_id: String,
    pub payload: T,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ScanResultBatchPayload {
    pub items: Vec<ChannelResult>,
    pub progress: ScanProgress,
}

/// Payload contract for `scan://error`.
#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ScanErrorPayload {
    pub message: String,
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn valid_config() -> ScanConfig {
        ScanConfig {
            file_path: "/tmp/test.m3u8".to_string(),
            source_identity: None,
            playlist_display_name: None,
            group_filter: None,
            channel_search: None,
            selected_indices: None,
            hide_vod_content: false,
            timeout: 10.0,
            extended_timeout: Some(20.0),
            concurrency: 1,
            retries: 1,
            retry_backoff: RetryBackoff::None,
            user_agent: "TiviMate/5.1.6 (Android 12)".to_string(),
            skip_screenshots: false,
            profile_bitrate: false,
            ffprobe_timeout_secs: 30.0,
            ffmpeg_bitrate_timeout_secs: 60.0,
            accept_invalid_certs: false,
            proxy_file: None,
            test_geoblock: false,
            screenshots_dir: None,
            auto_capture_sample_clips: false,
            sample_clip_duration_secs: 5,
            client_capabilities: None,
        }
    }

    #[test]
    fn validate_accepts_valid_ranges() {
        let config = valid_config();
        assert!(config.validate().is_ok());
    }

    #[test]
    fn validate_rejects_invalid_timeout_values() {
        let mut config = valid_config();
        config.timeout = 0.0;
        assert!(config.validate().is_err());

        config.timeout = f64::NAN;
        assert!(config.validate().is_err());

        config.timeout = MAX_TIMEOUT_SECS + 1.0;
        assert!(config.validate().is_err());
    }

    #[test]
    fn validate_rejects_invalid_extended_timeout_values() {
        let mut config = valid_config();
        config.extended_timeout = Some(0.0);
        assert!(config.validate().is_err());

        config.extended_timeout = Some(f64::INFINITY);
        assert!(config.validate().is_err());

        config.extended_timeout = Some(MAX_EXTENDED_TIMEOUT_SECS + 1.0);
        assert!(config.validate().is_err());
    }

    #[test]
    fn validate_rejects_invalid_retries_and_concurrency() {
        let mut config = valid_config();
        config.concurrency = 0;
        assert!(config.validate().is_err());

        config.concurrency = MAX_CONCURRENCY + 1;
        assert!(config.validate().is_err());

        config.concurrency = 1;
        config.retries = MIN_RETRIES;
        assert!(config.validate().is_ok());

        config.retries = MAX_RETRIES;
        assert!(config.validate().is_ok());

        config.retries = MAX_RETRIES + 1;
        assert!(config.validate().is_err());
    }

    #[test]
    fn validate_rejects_invalid_ffprobe_timeout() {
        let mut config = valid_config();
        config.ffprobe_timeout_secs = 0.0;
        assert!(config.validate().is_err());

        config.ffprobe_timeout_secs = f64::INFINITY;
        assert!(config.validate().is_err());

        config.ffprobe_timeout_secs = MAX_FFPROBE_TIMEOUT_SECS + 1.0;
        assert!(config.validate().is_err());
    }

    #[test]
    fn older_clients_scan_without_sample_clips() {
        let mut value = serde_json::to_value(valid_config()).expect("config serializes");
        let object = value.as_object_mut().expect("config is an object");
        object.remove("auto_capture_sample_clips");
        object.remove("sample_clip_duration_secs");

        let config: ScanConfig = serde_json::from_value(value).expect("config deserializes");
        assert!(!config.auto_capture_sample_clips);
        assert!(config.validate().is_ok());
    }

    #[test]
    fn validate_rejects_invalid_ffmpeg_bitrate_timeout() {
        let mut config = valid_config();
        config.ffmpeg_bitrate_timeout_secs = 0.0;
        assert!(config.validate().is_err());

        config.ffmpeg_bitrate_timeout_secs = f64::NAN;
        assert!(config.validate().is_err());

        config.ffmpeg_bitrate_timeout_secs = MAX_FFMPEG_BITRATE_TIMEOUT_SECS + 1.0;
        assert!(config.validate().is_err());
    }

    #[test]
    fn deserialize_missing_accept_invalid_certs_defaults_to_false() {
        let mut value =
            serde_json::to_value(valid_config()).expect("config should serialize to value");
        value
            .as_object_mut()
            .expect("config JSON should be an object")
            .remove("accept_invalid_certs");

        let config: ScanConfig =
            serde_json::from_value(value).expect("config should deserialize without field");
        assert!(!config.accept_invalid_certs);
    }
}
