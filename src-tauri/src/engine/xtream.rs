//! Xtream Codes API client.
//!
//! Server URL normalization, endpoint/URL builders, account-info retrieval,
//! and a JSON-API fallback that builds an M3U playlist when /get.php fails.

use crate::engine::parser::{push_escaped_extinf_value, push_flattened_extinf_title};
use crate::engine::remote_cache::{
    PLAYLIST_DOWNLOAD_CONNECT_TIMEOUT, PLAYLIST_DOWNLOAD_USER_AGENT, parse_http_url,
    unreachable_reason,
};
use crate::error::AppError;
use crate::models::channel::{Channel, ChannelResult, ContentType};
use crate::models::playlist::{XtreamAccountInfo, XtreamAccountState};
use regex::Regex;
use serde::Deserialize;
use serde::de::{self, DeserializeOwned, IgnoredAny, Visitor};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt::Write as FmtWrite;
use std::sync::OnceLock;
use std::time::Duration;
use url::Url;

pub(crate) const XTREAM_PLAYER_API_TIMEOUT: Duration = Duration::from_secs(8);

/// Timeout for the (potentially large) JSON stream list downloads.
pub(crate) const XTREAM_JSON_API_TIMEOUT: Duration = Duration::from_secs(60);

/// "host:port" (or bare host) display label for an Xtream server URL.
pub(crate) fn xtream_host_label(server: &str) -> String {
    let Ok(parsed) = Url::parse(server) else {
        return server.to_string();
    };
    match (parsed.host_str(), parsed.port()) {
        (Some(host), Some(port)) => format!("{}:{}", host, port),
        (Some(host), None) => host.to_string(),
        _ => server.to_string(),
    }
}

pub(crate) fn normalize_xtream_server(server: &str) -> Result<Url, AppError> {
    let mut parsed = parse_http_url(server, "Invalid Xtream server URL")?;
    if parsed.host_str().is_none() {
        return Err(AppError::Parse(
            "Invalid Xtream server URL: missing host".to_string(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::Parse(
            "Xtream server URL must not include credentials".to_string(),
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(AppError::Parse(
            "Xtream server URL must not include query parameters or fragments".to_string(),
        ));
    }

    let path = parsed.path().trim_end_matches('/');
    let normalized_path = if path.is_empty() || path == "/get.php" {
        "/".to_string()
    } else if path.to_ascii_lowercase().ends_with("/get.php") {
        let base = &path[..path.len() - "/get.php".len()];
        if base.is_empty() {
            "/".to_string()
        } else {
            base.to_string()
        }
    } else {
        path.to_string()
    };
    parsed.set_path(&normalized_path);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed)
}

fn xtream_server_identity(server: &Url) -> String {
    let mut cleaned = server.clone();
    let _ = cleaned.set_username("");
    let _ = cleaned.set_password(None);
    cleaned.set_query(None);
    cleaned.set_fragment(None);
    cleaned.to_string().trim_end_matches('/').to_string()
}

pub(crate) fn build_xtream_download_url(server: &Url, username: &str, password: &str) -> Url {
    let mut playlist_url = server.clone();
    let mut endpoint_path = playlist_url.path().trim_end_matches('/').to_string();
    if endpoint_path.is_empty() || endpoint_path == "/" {
        endpoint_path = "/get.php".to_string();
    } else {
        endpoint_path.push_str("/get.php");
    }
    playlist_url.set_path(&endpoint_path);
    playlist_url.set_query(None);
    playlist_url.set_fragment(None);
    playlist_url
        .query_pairs_mut()
        .append_pair("username", username)
        .append_pair("password", password)
        .append_pair("type", "m3u_plus")
        .append_pair("output", "ts");
    playlist_url
}

/// XMLTV guide endpoint. Xtream serves the EPG separately from the playlist
/// (`xmltv.php`), and few panels advertise it in the M3U header.
pub(crate) fn build_xtream_xmltv_url(server: &Url, username: &str, password: &str) -> Url {
    let mut xmltv_url = server.clone();
    let mut endpoint_path = xmltv_url.path().trim_end_matches('/').to_string();
    if endpoint_path.is_empty() || endpoint_path == "/" {
        endpoint_path = "/xmltv.php".to_string();
    } else {
        endpoint_path.push_str("/xmltv.php");
    }
    xmltv_url.set_path(&endpoint_path);
    xmltv_url.set_query(None);
    xmltv_url.set_fragment(None);
    xmltv_url
        .query_pairs_mut()
        .append_pair("username", username)
        .append_pair("password", password);
    xmltv_url
}

pub(crate) fn build_xtream_player_api_url(server: &Url, username: &str, password: &str) -> Url {
    let mut api_url = server.clone();
    let mut endpoint_path = api_url.path().trim_end_matches('/').to_string();
    if endpoint_path.is_empty() || endpoint_path == "/" {
        endpoint_path = "/player_api.php".to_string();
    } else {
        endpoint_path.push_str("/player_api.php");
    }
    api_url.set_path(&endpoint_path);
    api_url.set_query(None);
    api_url.set_fragment(None);
    api_url
        .query_pairs_mut()
        .append_pair("username", username)
        .append_pair("password", password);
    api_url
}

pub(crate) fn build_xtream_player_api_action_url(
    server: &Url,
    username: &str,
    password: &str,
    action: &str,
) -> Url {
    let mut api_url = build_xtream_player_api_url(server, username, password);
    api_url.query_pairs_mut().append_pair("action", action);
    api_url
}

pub(crate) fn build_xtream_source_key(server: &Url, username: &str) -> String {
    format!(
        "xtream:{}|{}|m3u_plus|ts",
        xtream_server_identity(server),
        username
    )
}

/// Direct live stream URL for a given stream id (used by the server tester).
pub(crate) fn build_xtream_stream_url(
    server: &Url,
    username: &str,
    password: &str,
    stream_id: &str,
) -> String {
    let mut base = server.clone();
    let mut path = base.path().trim_end_matches('/').to_string();
    path.push_str(&format!("/live/{}/{}/{}.ts", username, password, stream_id));
    base.set_path(&path);
    base.set_query(None);
    base.set_fragment(None);
    base.to_string()
}

fn parse_max_connections_value(value: &serde_json::Value) -> Option<u32> {
    match value {
        serde_json::Value::Number(number) => number.as_u64().and_then(|value| {
            if value == 0 {
                None
            } else {
                u32::try_from(value).ok()
            }
        }),
        serde_json::Value::String(raw) => {
            let parsed = raw.trim().parse::<u32>().ok()?;
            (parsed > 0).then_some(parsed)
        }
        _ => None,
    }
}

fn parse_bool_like(value: &serde_json::Value) -> Option<bool> {
    match value {
        serde_json::Value::Bool(flag) => Some(*flag),
        serde_json::Value::Number(number) => number.as_i64().map(|raw| raw != 0),
        serde_json::Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Ok(parsed) = trimmed.parse::<i64>() {
                return Some(parsed != 0);
            }
            match trimmed.to_ascii_lowercase().as_str() {
                "true" | "yes" | "active" => Some(true),
                "false" | "no" | "inactive" => Some(false),
                _ => None,
            }
        }
        _ => None,
    }
}

fn parse_epoch_value(value: &serde_json::Value) -> Option<u64> {
    match value {
        serde_json::Value::Number(number) => number.as_u64().filter(|epoch| *epoch > 0),
        serde_json::Value::String(raw) => raw.trim().parse::<u64>().ok().filter(|epoch| *epoch > 0),
        _ => None,
    }
}

fn parse_optional_string(value: Option<&serde_json::Value>) -> Option<String> {
    value
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
        .map(ToString::to_string)
}

/// How long before the end date an account counts as expiring soon.
const XTREAM_EXPIRY_WARNING_SECS: u64 = 7 * 24 * 60 * 60;

pub(crate) fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

/// Judge the account from what the panel reported. Unknown status words
/// never raise an alarm on their own; only the ones Xtream panels use for
/// unusable accounts do.
fn classify_xtream_account(info: &XtreamAccountInfo, now_epoch: u64) -> XtreamAccountState {
    if info.auth == Some(false) {
        return XtreamAccountState::Rejected;
    }
    let status = info.status.as_deref().map(str::to_ascii_lowercase);
    match status.as_deref() {
        Some("expired") => return XtreamAccountState::Expired,
        Some("banned" | "disabled") => return XtreamAccountState::Disabled,
        _ => {}
    }
    match info.expires_at_epoch {
        Some(expires) if expires <= now_epoch => XtreamAccountState::Expired,
        Some(expires) if expires - now_epoch <= XTREAM_EXPIRY_WARNING_SECS => {
            XtreamAccountState::ExpiringSoon
        }
        _ => XtreamAccountState::Ok,
    }
}

/// The error to report when an Xtream account can't be used. Its messages
/// are fixed English that `src/i18n/reasons.ts` translates.
pub(crate) fn xtream_account_error(info: &XtreamAccountInfo) -> Option<AppError> {
    let message = match info.state {
        XtreamAccountState::Ok | XtreamAccountState::ExpiringSoon => return None,
        XtreamAccountState::Rejected => {
            "Xtream server rejected the username or password".to_string()
        }
        XtreamAccountState::Expired => match info
            .expires_at_epoch
            .and_then(|epoch| chrono::DateTime::from_timestamp(i64::try_from(epoch).ok()?, 0))
        {
            Some(expired_at) => format!(
                "Xtream subscription expired on {}",
                expired_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            ),
            None => "Xtream subscription expired".to_string(),
        },
        XtreamAccountState::Disabled => format!(
            "Xtream account is {}",
            info.status.as_deref().unwrap_or("disabled")
        ),
    };
    Some(AppError::XtreamAccount(message))
}

pub(crate) fn extract_xtream_account_info(
    payload: &serde_json::Value,
    now_epoch: u64,
) -> Option<XtreamAccountInfo> {
    let user = payload.get("user_info").unwrap_or(payload);
    let mut info = XtreamAccountInfo {
        state: XtreamAccountState::Ok,
        auth: user.get("auth").and_then(parse_bool_like),
        status: parse_optional_string(user.get("status")),
        expires_at_epoch: user
            .get("exp_date")
            .and_then(parse_epoch_value)
            .or_else(|| user.get("expiration").and_then(parse_epoch_value)),
        created_at_epoch: user.get("created_at").and_then(parse_epoch_value),
        is_trial: user.get("is_trial").and_then(parse_bool_like),
        active_connections: user
            .get("active_cons")
            .and_then(parse_max_connections_value),
        max_connections: user
            .get("max_connections")
            .and_then(parse_max_connections_value),
        timezone: payload
            .get("server_info")
            .and_then(|server| parse_optional_string(server.get("timezone"))),
    };

    let has_any = info.auth.is_some()
        || info.status.is_some()
        || info.timezone.is_some()
        || info.expires_at_epoch.is_some()
        || info.created_at_epoch.is_some()
        || info.is_trial.is_some()
        || info.active_connections.is_some()
        || info.max_connections.is_some();
    info.state = classify_xtream_account(&info, now_epoch);
    has_any.then_some(info)
}

#[cfg(test)]
fn extract_xtream_max_connections(payload: &serde_json::Value) -> Option<u32> {
    extract_xtream_account_info(payload, 0)
        .and_then(|account| account.max_connections)
        .or_else(|| {
            payload
                .get("max_connections")
                .and_then(parse_max_connections_value)
        })
}

fn describe_read_capped_error(error: crate::engine::proxy_common::ReadCappedError) -> String {
    match error {
        crate::engine::proxy_common::ReadCappedError::TooLarge => {
            "response exceeded the size limit".to_string()
        }
        crate::engine::proxy_common::ReadCappedError::Read(error) => {
            error.without_url().to_string()
        }
    }
}

/// Compact stream/category identifier that avoids heap allocations for the
/// common integer case during deserialization.
#[derive(Debug, Clone)]
pub(crate) enum XtreamId {
    Int(i64),
    Str(String),
}

impl XtreamId {
    fn trimmed_non_empty(&self) -> Option<String> {
        match self {
            Self::Int(n) => Some(n.to_string()),
            Self::Str(s) => {
                let trimmed = s.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            }
        }
    }

    fn lookup_category<'a>(&self, cat_map: &'a HashMap<String, String>) -> &'a str {
        match self {
            Self::Str(s) => cat_map.get(s.as_str()).map(String::as_str).unwrap_or(""),
            Self::Int(n) => {
                let mut buf = [0u8; 24];
                let key = format_i64_stack(*n, &mut buf);
                cat_map.get(key).map(String::as_str).unwrap_or("")
            }
        }
    }

    fn push_to(&self, out: &mut String) {
        match self {
            Self::Int(n) => {
                let _ = write!(out, "{n}");
            }
            Self::Str(s) => out.push_str(s),
        }
    }
}

fn format_i64_stack(value: i64, buf: &mut [u8; 24]) -> &str {
    use std::io::Write as _;
    let mut cursor = std::io::Cursor::new(&mut buf[..]);
    let _ = write!(cursor, "{value}");
    let len = cursor.position() as usize;
    std::str::from_utf8(&buf[..len]).expect("integer digits are ASCII")
}

fn de_opt_str_lossy<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: de::Deserializer<'de>,
{
    struct OptStrVisitor;

    impl<'de> Visitor<'de> for OptStrVisitor {
        type Value = Option<String>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an optional string or ignored value")
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
            Ok(Some(v.to_string()))
        }

        fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
            Ok(Some(v))
        }

        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_bool<E: de::Error>(self, _v: bool) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_i64<E: de::Error>(self, _v: i64) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_u64<E: de::Error>(self, _v: u64) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_f64<E: de::Error>(self, _v: f64) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }

        fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }

    deserializer.deserialize_any(OptStrVisitor)
}

fn de_opt_id<'de, D>(deserializer: D) -> Result<Option<XtreamId>, D::Error>
where
    D: de::Deserializer<'de>,
{
    struct OptIdVisitor;

    impl<'de> Visitor<'de> for OptIdVisitor {
        type Value = Option<XtreamId>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an optional string or integer identifier")
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(XtreamId::Int(v)))
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
            if let Ok(signed) = i64::try_from(v) {
                Ok(Some(XtreamId::Int(signed)))
            } else {
                Ok(Some(XtreamId::Str(v.to_string())))
            }
        }

        fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
            Ok(serde_json::Number::from_f64(v).map(|n| XtreamId::Str(n.to_string())))
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
            Ok(Some(XtreamId::Str(v.to_string())))
        }

        fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
            Ok(Some(XtreamId::Str(v)))
        }

        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_bool<E: de::Error>(self, _v: bool) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }

        fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }

    deserializer.deserialize_any(OptIdVisitor)
}

fn de_opt_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: de::Deserializer<'de>,
{
    struct OptI64Visitor;

    impl<'de> Visitor<'de> for OptI64Visitor {
        type Value = Option<i64>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an optional integer or numeric string")
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(v))
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
            Ok(i64::try_from(v).ok())
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
            Ok(v.trim().parse::<i64>().ok())
        }

        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_bool<E: de::Error>(self, _v: bool) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_f64<E: de::Error>(self, _v: f64) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }

        fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }

    deserializer.deserialize_any(OptI64Visitor)
}

struct LossyOptStr(Option<String>);

impl<'de> Deserialize<'de> for LossyOptStr {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        de_opt_str_lossy(deserializer).map(Self)
    }
}

struct LossyOptId(Option<XtreamId>);

impl<'de> Deserialize<'de> for LossyOptId {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        de_opt_id(deserializer).map(Self)
    }
}

struct LossyOptI64(Option<i64>);

impl<'de> Deserialize<'de> for LossyOptI64 {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        de_opt_i64(deserializer).map(Self)
    }
}

/// Typed Xtream stream catalog entry (`get_live_streams` / `get_vod_streams`).
/// Skips unused fields during deserialization instead of building untyped JSON
/// maps for every stream, and preserves last-value-wins on duplicate keys.
#[derive(Debug, Clone, Default)]
pub(crate) struct XtreamStreamEntry {
    pub name: Option<String>,
    pub stream_id: Option<XtreamId>,
    pub epg_channel_id: Option<String>,
    pub stream_icon: Option<String>,
    pub category_id: Option<XtreamId>,
    pub container_extension: Option<String>,
    pub tv_archive: Option<i64>,
    pub tv_archive_duration: Option<i64>,
}

impl<'de> Deserialize<'de> for XtreamStreamEntry {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(field_identifier, rename_all = "snake_case")]
        enum StreamField {
            Name,
            StreamId,
            EpgChannelId,
            StreamIcon,
            CategoryId,
            ContainerExtension,
            TvArchive,
            TvArchiveDuration,
            #[serde(other)]
            Ignore,
        }

        struct EntryVisitor;

        impl<'de> Visitor<'de> for EntryVisitor {
            type Value = XtreamStreamEntry;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an Xtream stream JSON object")
            }

            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entry = XtreamStreamEntry::default();
                while let Some(key) = map.next_key::<StreamField>()? {
                    match key {
                        StreamField::Name => entry.name = map.next_value::<LossyOptStr>()?.0,
                        StreamField::StreamId => {
                            entry.stream_id = map.next_value::<LossyOptId>()?.0;
                        }
                        StreamField::EpgChannelId => {
                            entry.epg_channel_id = map.next_value::<LossyOptStr>()?.0;
                        }
                        StreamField::StreamIcon => {
                            entry.stream_icon = map.next_value::<LossyOptStr>()?.0;
                        }
                        StreamField::CategoryId => {
                            entry.category_id = map.next_value::<LossyOptId>()?.0;
                        }
                        StreamField::ContainerExtension => {
                            entry.container_extension = map.next_value::<LossyOptStr>()?.0;
                        }
                        StreamField::TvArchive => {
                            entry.tv_archive = map.next_value::<LossyOptI64>()?.0;
                        }
                        StreamField::TvArchiveDuration => {
                            entry.tv_archive_duration = map.next_value::<LossyOptI64>()?.0;
                        }
                        StreamField::Ignore => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(entry)
            }
        }

        deserializer.deserialize_map(EntryVisitor)
    }
}

#[derive(Debug, Default)]
struct XtreamCategoryEntry {
    category_id: Option<String>,
    category_name: Option<String>,
}

impl<'de> Deserialize<'de> for XtreamCategoryEntry {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(field_identifier, rename_all = "snake_case")]
        enum CategoryField {
            CategoryId,
            CategoryName,
            #[serde(other)]
            Ignore,
        }

        struct CategoryVisitor;

        impl<'de> Visitor<'de> for CategoryVisitor {
            type Value = XtreamCategoryEntry;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an Xtream category JSON object")
            }

            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entry = XtreamCategoryEntry::default();
                while let Some(key) = map.next_key::<CategoryField>()? {
                    match key {
                        CategoryField::CategoryId => {
                            entry.category_id = map.next_value::<LossyOptStr>()?.0;
                        }
                        CategoryField::CategoryName => {
                            entry.category_name = map.next_value::<LossyOptStr>()?.0;
                        }
                        CategoryField::Ignore => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(entry)
            }
        }

        deserializer.deserialize_map(CategoryVisitor)
    }
}

/// Deserializes a JSON array of object entries while silently skipping any
/// non-object elements (`null`, primitives, nested arrays) instead of aborting
/// the whole catalog fetch.
fn parse_tolerant_json_array<T: DeserializeOwned>(
    bytes: &[u8],
) -> Result<Vec<T>, serde_json::Error> {
    use serde::Deserializer as _;

    struct TolerantEntry<T>(Option<T>);

    impl<'de, T: DeserializeOwned> Deserialize<'de> for TolerantEntry<T> {
        fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct EntryVisitor<T>(std::marker::PhantomData<T>);

            impl<'de, T: DeserializeOwned> Visitor<'de> for EntryVisitor<T> {
                type Value = TolerantEntry<T>;

                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("a JSON object or ignored non-object element")
                }

                fn visit_map<A: de::MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                    T::deserialize(de::value::MapAccessDeserializer::new(map))
                        .map(Some)
                        .map(TolerantEntry)
                }

                fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_bool<E: de::Error>(self, _v: bool) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_i64<E: de::Error>(self, _v: i64) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_u64<E: de::Error>(self, _v: u64) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_f64<E: de::Error>(self, _v: f64) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_str<E: de::Error>(self, _v: &str) -> Result<Self::Value, E> {
                    Ok(TolerantEntry(None))
                }

                fn visit_seq<A: de::SeqAccess<'de>>(
                    self,
                    mut seq: A,
                ) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(TolerantEntry(None))
                }
            }

            deserializer.deserialize_any(EntryVisitor(std::marker::PhantomData))
        }
    }

    struct ArrayVisitor<T>(std::marker::PhantomData<T>);

    impl<'de, T: DeserializeOwned> Visitor<'de> for ArrayVisitor<T> {
        type Value = Vec<T>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a JSON array")
        }

        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0));
            while let Some(TolerantEntry(entry)) = seq.next_element::<TolerantEntry<T>>()? {
                if let Some(entry) = entry {
                    items.push(entry);
                }
            }
            Ok(items)
        }
    }

    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let items = deserializer.deserialize_seq(ArrayVisitor(std::marker::PhantomData))?;
    deserializer.end()?;
    Ok(items)
}

/// Fetch a single Xtream JSON API endpoint, returning a parsed JSON array.
/// Returns `None` on non-2xx or parse failures so callers can distinguish a
/// failed request from a successful empty catalog.
async fn fetch_xtream_json_array<T: DeserializeOwned>(
    client: &reqwest::Client,
    url: reqwest::Url,
    label: &str,
) -> Option<Vec<T>> {
    match client
        .get(url)
        .header(reqwest::header::USER_AGENT, PLAYLIST_DOWNLOAD_USER_AGENT)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            match crate::engine::proxy_common::read_capped(
                resp,
                crate::engine::proxy_common::MAX_JSON_API_BYTES,
            )
            .await
            {
                Ok(bytes) => match parse_tolerant_json_array(&bytes) {
                    Ok(entries) => Some(entries),
                    Err(e) => {
                        log::warn!("Failed to parse Xtream {} JSON response: {}", label, e);
                        None
                    }
                },
                Err(e) => {
                    let detail = describe_read_capped_error(e);
                    log::warn!("Failed to read Xtream {} response: {}", label, detail);
                    None
                }
            }
        }
        Ok(resp) => {
            log::warn!("Xtream {} API returned HTTP {}", label, resp.status());
            None
        }
        Err(e) => {
            log::warn!("Failed to fetch Xtream {}: {}", label, e.without_url());
            None
        }
    }
}

/// Build category_id -> category_name lookup from a JSON categories array.
fn build_category_map(categories: Vec<XtreamCategoryEntry>) -> HashMap<String, String> {
    let mut map = HashMap::with_capacity(categories.len());
    for cat in categories {
        if let (Some(id), Some(name)) = (cat.category_id, cat.category_name) {
            map.insert(id, name);
        }
    }
    map
}

/// Build base stream URL for a given content type path segment.
fn build_xtream_stream_base(server: &Url, segment: &str, username: &str, password: &str) -> String {
    let mut base = server.clone();
    let mut path = base.path().trim_end_matches('/').to_string();
    path.push_str(&format!("/{}/{}/{}/", segment, username, password));
    base.set_path(&path);
    base.set_query(None);
    base.set_fragment(None);
    base.to_string()
}

/// Stream catch-up attributes for a stream entry directly into `m3u`.
/// Xtream advertises archives via `tv_archive` / `tv_archive_duration` (days).
fn push_xtream_catchup_attrs(m3u: &mut String, entry: &XtreamStreamEntry) {
    if entry.tv_archive != Some(1) {
        return;
    }
    m3u.push_str(" catchup=\"xc\"");
    if let Some(days) = entry.tv_archive_duration.filter(|days| *days > 0) {
        let _ = write!(m3u, " catchup-days=\"{days}\"");
    }
}

pub(crate) async fn fetch_xtream_live_streams(
    server: &Url,
    username: &str,
    password: &str,
    accept_invalid_certs: bool,
) -> Option<Vec<XtreamStreamEntry>> {
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(PLAYLIST_DOWNLOAD_CONNECT_TIMEOUT)
        .timeout(XTREAM_JSON_API_TIMEOUT)
        .danger_accept_invalid_certs(accept_invalid_certs)
        .build()
    else {
        return None;
    };
    let url = build_xtream_player_api_action_url(server, username, password, "get_live_streams");

    fetch_xtream_json_array(&client, url, "live streams").await
}

pub(crate) fn xtream_archive_flags(
    live_streams: &[XtreamStreamEntry],
) -> HashMap<String, Option<u32>> {
    live_streams
        .iter()
        .filter(|entry| entry.tv_archive == Some(1))
        .filter_map(|entry| {
            let stream_id = entry.stream_id.as_ref()?.trimmed_non_empty()?;
            let days = entry
                .tv_archive_duration
                .filter(|days| *days > 0)
                .and_then(|days| u32::try_from(days).ok());
            Some((stream_id, days))
        })
        .collect()
}

pub fn parse_xtream_archive_flags_json(
    bytes: &[u8],
) -> Result<HashMap<String, Option<u32>>, AppError> {
    let entries: Vec<XtreamStreamEntry> = parse_tolerant_json_array(bytes)
        .map_err(|e| AppError::Parse(format!("Failed to parse Xtream live streams JSON: {e}")))?;
    Ok(xtream_archive_flags(&entries))
}

pub fn apply_xtream_archive_flags(
    channels: &mut [Channel],
    archive_flags: &HashMap<String, Option<u32>>,
) {
    apply_archive_flags(channels, archive_flags);
}

pub(crate) fn apply_xtream_archive_flags_to_results(
    results: &mut [ChannelResult],
    archive_flags: &HashMap<String, Option<u32>>,
) {
    apply_archive_flags(results, archive_flags);
}

trait XtreamArchiveTarget {
    fn archive_fields(
        &mut self,
    ) -> (
        ContentType,
        &str,
        &mut Option<String>,
        &mut Option<u32>,
        &mut String,
    );
}

impl XtreamArchiveTarget for Channel {
    fn archive_fields(
        &mut self,
    ) -> (
        ContentType,
        &str,
        &mut Option<String>,
        &mut Option<u32>,
        &mut String,
    ) {
        (
            self.content_type,
            &self.url,
            &mut self.catchup,
            &mut self.catchup_days,
            &mut self.extinf_line,
        )
    }
}

impl XtreamArchiveTarget for ChannelResult {
    fn archive_fields(
        &mut self,
    ) -> (
        ContentType,
        &str,
        &mut Option<String>,
        &mut Option<u32>,
        &mut String,
    ) {
        (
            self.content_type,
            &self.url,
            &mut self.catchup,
            &mut self.catchup_days,
            &mut self.extinf_line,
        )
    }
}

fn contains_ascii_ci(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let nlen = needle_lower.len();
    if nlen == 0 {
        return true;
    }
    if haystack.len() < nlen {
        return false;
    }
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let end = haystack.len() - nlen + 1;
    let mut i = 0;
    while i < end {
        let b = haystack[i];
        if (b == first_lo || b == first_hi)
            && haystack[i + 1..i + nlen].eq_ignore_ascii_case(&needle_lower[1..])
        {
            return true;
        }
        i += 1;
    }
    false
}

fn apply_archive_flags<T: XtreamArchiveTarget>(
    targets: &mut [T],
    archive_flags: &HashMap<String, Option<u32>>,
) {
    if archive_flags.is_empty() {
        return;
    }
    for target in targets {
        let (content_type, url, catchup, catchup_days, extinf_line) = target.archive_fields();
        apply_xtream_archive_fields(
            content_type,
            url,
            catchup,
            catchup_days,
            extinf_line,
            archive_flags,
        );
    }
}

pub(crate) fn apply_xtream_archive_fields(
    content_type: ContentType,
    url: &str,
    catchup: &mut Option<String>,
    catchup_days: &mut Option<u32>,
    extinf_line: &mut String,
    archive_flags: &HashMap<String, Option<u32>>,
) -> bool {
    if content_type != ContentType::Live
        || archive_flags.is_empty()
        || (catchup.is_some() && catchup_days.is_some())
    {
        return false;
    }
    let Some(stream_id) = xtream_stream_id_from_url(url) else {
        return false;
    };
    let Some(&days) = archive_flags.get(stream_id.as_ref()) else {
        return false;
    };

    let added_catchup = catchup.is_none();
    let added_days = catchup_days.is_none().then_some(days).flatten();
    if !added_catchup && added_days.is_none() {
        return false;
    }
    if extinf_explicitly_disables_catchup(extinf_line) {
        return false;
    }

    if added_catchup {
        *catchup = Some("xc".to_string());
    }
    if catchup_days.is_none() {
        *catchup_days = days;
    }
    append_xtream_archive_attrs(extinf_line, added_catchup, added_days);
    true
}

fn xtream_stream_id_from_url(url: &str) -> Option<Cow<'_, str>> {
    if let Some((path, _)) = crate::models::channel::fast_split_http_path_query(url) {
        let path_str = std::str::from_utf8(path).ok()?;
        let file_name = path_str.rsplit('/').next()?;
        let stem = file_name
            .rsplit_once('.')
            .map_or(file_name, |(stem, _)| stem);
        return Some(Cow::Borrowed(stem));
    }
    let parsed = Url::parse(url).ok()?;
    let file_name = parsed.path_segments()?.next_back()?;
    Some(Cow::Owned(
        file_name
            .rsplit_once('.')
            .map_or(file_name, |(stem, _)| stem)
            .to_string(),
    ))
}

fn extinf_explicitly_disables_catchup(extinf_line: &str) -> bool {
    if !contains_ascii_ci(extinf_line.as_bytes(), b"catchup") {
        return false;
    }
    let attrs = crate::engine::parser::parse_extinf_attributes(extinf_line);
    let catchup = attrs
        .iter()
        .find(|(key, _)| key == "catchup")
        .or_else(|| attrs.iter().find(|(key, _)| key == "catchup-type"))
        .map(|(_, value)| value.trim());

    catchup.is_some_and(|value| {
        value.eq_ignore_ascii_case("none")
            || value.eq_ignore_ascii_case("no")
            || value.eq_ignore_ascii_case("false")
            || value.eq_ignore_ascii_case("off")
            || value == "0"
            || value.eq_ignore_ascii_case("disabled")
    })
}

fn append_xtream_archive_attrs(
    extinf_line: &mut String,
    add_catchup: bool,
    catchup_days: Option<u32>,
) {
    if !add_catchup && catchup_days.is_none() {
        return;
    }
    let Some(mut comma) = crate::engine::parser::find_unquoted_comma(extinf_line) else {
        return;
    };

    if catchup_days.is_some()
        && (!extinf_line[..comma].is_ascii()
            || contains_ascii_ci(&extinf_line.as_bytes()[..comma], b"catchup-days"))
    {
        static CATCHUP_DAYS_ATTR: OnceLock<Regex> = OnceLock::new();
        let pattern = CATCHUP_DAYS_ATTR.get_or_init(|| {
            Regex::new(
                r#"(?i)\s+catchup-days\s*=\s*(?:\"(?:\\.|[^\"])*\"|'(?:\\.|[^'])*'|[^\s,]*)"#,
            )
            .expect("valid catchup-days attribute regex")
        });
        let header = pattern.replace_all(&extinf_line[..comma], "");
        if let Cow::Owned(cleaned) = header {
            extinf_line.replace_range(..comma, &cleaned);
            comma = cleaned.len();
        }
    }

    use std::io::Write as _;
    let mut buf = [0u8; 48];
    let mut cursor = std::io::Cursor::new(&mut buf[..]);
    if add_catchup {
        let _ = cursor.write_all(b" catchup=\"xc\"");
    }
    if let Some(days) = catchup_days {
        let _ = write!(cursor, " catchup-days=\"{days}\"");
    }
    let len = cursor.position() as usize;
    let attrs = std::str::from_utf8(&buf[..len]).expect("catchup attrs are ASCII");
    extinf_line.insert_str(comma, attrs);
}

/// Append M3U entries for a list of Xtream streams.
fn append_xtream_streams_to_m3u(
    m3u: &mut String,
    streams: &[XtreamStreamEntry],
    cat_map: &HashMap<String, String>,
    stream_base: &str,
    extension: &str,
) -> usize {
    let mut count = 0;
    for entry in streams {
        let Some(ref stream_id) = entry.stream_id else {
            continue;
        };
        let name = entry.name.as_deref().unwrap_or("Unknown");
        let tvg_id = entry.epg_channel_id.as_deref().unwrap_or("");
        let tvg_logo = entry.stream_icon.as_deref().unwrap_or("");
        let group = entry
            .category_id
            .as_ref()
            .map(|id| id.lookup_category(cat_map))
            .unwrap_or("");

        m3u.push_str("#EXTINF:-1 tvg-id=\"");
        push_escaped_extinf_value(m3u, tvg_id);
        m3u.push_str("\" tvg-logo=\"");
        push_escaped_extinf_value(m3u, tvg_logo);
        m3u.push_str("\" group-title=\"");
        push_escaped_extinf_value(m3u, group);
        m3u.push('"');
        push_xtream_catchup_attrs(m3u, entry);
        m3u.push(',');
        push_flattened_extinf_title(m3u, name);
        m3u.push('\n');
        m3u.push_str(stream_base);
        stream_id.push_to(m3u);
        m3u.push('.');
        m3u.push_str(extension);
        m3u.push('\n');
        count += 1;
    }
    count
}

/// Build an M3U playlist from the Xtream JSON API. Series catalogs are omitted:
/// their IDs identify metadata records, not playable episodes, and resolving
/// every series into episodes would turn this fallback into an unbounded burst
/// of provider requests.
pub(crate) async fn fetch_xtream_playlist_via_json_api(
    server: &Url,
    username: &str,
    password: &str,
    accept_invalid_certs: bool,
    live_streams: Option<Vec<XtreamStreamEntry>>,
) -> Result<Vec<u8>, AppError> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(PLAYLIST_DOWNLOAD_CONNECT_TIMEOUT)
        .timeout(XTREAM_JSON_API_TIMEOUT)
        .danger_accept_invalid_certs(accept_invalid_certs)
        .build()
        .map_err(|e| AppError::Other(format!("Failed to build HTTP client: {}", e)))?;

    // Fetch the remaining content types in parallel. The live catalog request
    // already completed while /get.php was downloading, so reuse its outcome.
    let live_cats_url =
        build_xtream_player_api_action_url(server, username, password, "get_live_categories");
    let vod_cats_url =
        build_xtream_player_api_action_url(server, username, password, "get_vod_categories");
    let vod_streams_url =
        build_xtream_player_api_action_url(server, username, password, "get_vod_streams");
    let (live_cats, vod_cats, vod_streams) = tokio::join!(
        async {
            fetch_xtream_json_array::<XtreamCategoryEntry>(
                &client,
                live_cats_url,
                "live categories",
            )
            .await
            .unwrap_or_default()
        },
        async {
            fetch_xtream_json_array::<XtreamCategoryEntry>(&client, vod_cats_url, "VOD categories")
                .await
                .unwrap_or_default()
        },
        async {
            fetch_xtream_json_array::<XtreamStreamEntry>(&client, vod_streams_url, "VOD streams")
                .await
                .unwrap_or_default()
        },
    );
    let live_streams = live_streams.unwrap_or_default();

    if live_streams.is_empty() && vod_streams.is_empty() {
        return Err(AppError::Other(
            "Xtream server returned no live or VOD content".to_string(),
        ));
    }

    // Build category lookups
    let live_cat_map = build_category_map(live_cats);
    let vod_cat_map = build_category_map(vod_cats);

    // Build base URLs for each content type
    let live_base = build_xtream_stream_base(server, "live", username, password);
    let movie_base = build_xtream_stream_base(server, "movie", username, password);

    let estimated_total = live_streams.len() + vod_streams.len();
    let mut m3u = String::with_capacity(estimated_total * 200);
    let xmltv_url = build_xtream_xmltv_url(server, username, password);
    m3u.push_str("#EXTM3U x-tvg-url=\"");
    push_escaped_extinf_value(&mut m3u, xmltv_url.as_str());
    m3u.push_str("\"\n");

    // Live streams → .ts extension
    let live_count =
        append_xtream_streams_to_m3u(&mut m3u, &live_streams, &live_cat_map, &live_base, "ts");

    // VOD streams → container extension from API or default .mp4
    let mut vod_count = 0;
    for entry in &vod_streams {
        let Some(ref stream_id) = entry.stream_id else {
            continue;
        };
        let name = entry.name.as_deref().unwrap_or("Unknown");
        let tvg_logo = entry.stream_icon.as_deref().unwrap_or("");
        let container_extension = entry.container_extension.as_deref().unwrap_or("mp4");
        let group = entry
            .category_id
            .as_ref()
            .map(|id| id.lookup_category(&vod_cat_map))
            .unwrap_or("");

        m3u.push_str("#EXTINF:-1 tvg-logo=\"");
        push_escaped_extinf_value(&mut m3u, tvg_logo);
        m3u.push_str("\" group-title=\"VOD: ");
        push_escaped_extinf_value(&mut m3u, group);
        m3u.push_str("\",");
        push_flattened_extinf_title(&mut m3u, name);
        m3u.push('\n');
        m3u.push_str(&movie_base);
        stream_id.push_to(&mut m3u);
        m3u.push('.');
        m3u.push_str(container_extension);
        m3u.push('\n');
        vod_count += 1;
    }

    log::info!(
        "Built M3U from Xtream JSON API: {} live, {} VOD ({} total)",
        live_count,
        vod_count,
        live_count + vod_count
    );

    Ok(m3u.into_bytes())
}

pub(crate) async fn fetch_xtream_account_info(
    server: &Url,
    username: &str,
    password: &str,
    accept_invalid_certs: bool,
) -> Result<Option<XtreamAccountInfo>, AppError> {
    let api_url = build_xtream_player_api_url(server, username, password);
    let account_info_url =
        build_xtream_player_api_action_url(server, username, password, "get_account_info");
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(PLAYLIST_DOWNLOAD_CONNECT_TIMEOUT)
        .timeout(XTREAM_PLAYER_API_TIMEOUT)
        .danger_accept_invalid_certs(accept_invalid_certs)
        .build()
        .map_err(|err| AppError::Other(format!("Failed to build HTTP client: {err}")))?;

    // Errors on one endpoint must not abort the loop — the plain player_api.php
    // fallback exists precisely for servers where get_account_info misbehaves.
    // A rejected login is kept only until the other endpoint has had its say.
    let mut rejected = None;
    let mut all_unreachable = true;
    let mut connection_error = None;
    for endpoint in [account_info_url, api_url.clone()] {
        // Never log the raw endpoint — player_api URLs carry the username and
        // password as query parameters.
        let safe_endpoint = crate::engine::stream_proxy::redact_url(endpoint.as_str());
        let response = match client
            .get(endpoint.clone())
            .header(reqwest::header::USER_AGENT, PLAYLIST_DOWNLOAD_USER_AGENT)
            .send()
            .await
        {
            Ok(response) => response,
            Err(err) => {
                if let Some(reason) = unreachable_reason(&err) {
                    connection_error = Some(reason);
                } else {
                    all_unreachable = false;
                }
                log::debug!(
                    "Xtream player_api request failed for {safe_endpoint}: {}",
                    err.without_url()
                );
                continue;
            }
        };
        all_unreachable = false;

        if !response.status().is_success() {
            log::debug!(
                "Xtream player_api request returned HTTP {} for {}",
                response.status(),
                safe_endpoint
            );
            continue;
        }

        let payload = match crate::engine::proxy_common::read_capped(
            response,
            crate::engine::proxy_common::MAX_JSON_API_BYTES,
        )
        .await
        {
            Ok(bytes) => match serde_json::from_slice::<serde_json::Value>(&bytes) {
                Ok(payload) => payload,
                Err(err) => {
                    log::debug!(
                        "Xtream player_api returned invalid JSON for {safe_endpoint}: {err}"
                    );
                    continue;
                }
            },
            Err(err) => {
                let detail = describe_read_capped_error(err);
                log::debug!("Xtream player_api body read failed for {safe_endpoint}: {detail}");
                continue;
            }
        };
        match extract_xtream_account_info(&payload, unix_now_secs()) {
            Some(info) if info.state == XtreamAccountState::Rejected => rejected = Some(info),
            Some(info) => return Ok(Some(info)),
            None => {}
        }
    }

    if all_unreachable && let Some(reason) = connection_error {
        return Err(AppError::Unreachable(reason));
    }
    Ok(rejected)
}

#[cfg(test)]
mod tests {
    use super::{
        append_xtream_streams_to_m3u, apply_xtream_archive_flags,
        apply_xtream_archive_flags_to_results, build_xtream_download_url,
        build_xtream_player_api_action_url, build_xtream_player_api_url, build_xtream_source_key,
        build_xtream_xmltv_url, extract_xtream_account_info, extract_xtream_max_connections,
        fetch_xtream_account_info, normalize_xtream_server, xtream_account_error,
    };
    use crate::error::AppError;
    use crate::models::playlist::XtreamAccountState;
    use std::collections::HashMap;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use url::Url;

    #[tokio::test]
    async fn account_metadata_failures_do_not_imply_unreachable_api() {
        for (status, body) in [
            ("404 Not Found", "unsupported"),
            ("200 OK", "not json"),
            ("200 OK", "{}"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
            let task = tokio::spawn(async move {
                for _ in 0..2 {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut request = [0u8; 4096];
                    let _ = socket.read(&mut request).await.unwrap();
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    socket.write_all(response.as_bytes()).await.unwrap();
                }
            });
            assert!(matches!(
                fetch_xtream_account_info(&server, "test", "test", false).await,
                Ok(None)
            ));
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn account_endpoints_report_connection_failure() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        assert!(matches!(
            fetch_xtream_account_info(&server, "test", "test", false).await,
            Err(AppError::Unreachable("Connection refused"))
        ));
    }

    #[test]
    fn epg_url_targets_xmltv_endpoint_with_credentials() {
        let server = Url::parse("https://provider.example.com/panel").expect("url");
        let url = build_xtream_xmltv_url(&server, "alice", "s3cret");
        assert_eq!(
            url.as_str(),
            "https://provider.example.com/panel/xmltv.php?username=alice&password=s3cret"
        );
        let root = Url::parse("https://provider.example.com").expect("url");
        assert_eq!(
            build_xtream_xmltv_url(&root, "alice", "s3cret").path(),
            "/xmltv.php"
        );
    }

    #[test]
    fn generated_xtream_entries_carry_catchup_attributes() {
        let streams: Vec<super::XtreamStreamEntry> = serde_json::from_value(serde_json::json!([
            {
                "name": "Archive One",
                "stream_id": 1,
                "tv_archive": 1,
                "tv_archive_duration": 7
            },
            {
                "name": "Archive Two",
                "stream_id": 2,
                "tv_archive": "1",
                "tv_archive_duration": "3"
            },
            {
                "name": "Live Only",
                "stream_id": 3,
                "tv_archive": 0
            }
        ]))
        .expect("typed streams should deserialize");
        let mut m3u = String::new();

        append_xtream_streams_to_m3u(
            &mut m3u,
            &streams,
            &HashMap::new(),
            "https://example.com/live/user/pass/",
            "ts",
        );

        let lines: Vec<&str> = m3u.lines().collect();
        assert!(lines[0].contains("catchup=\"xc\" catchup-days=\"7\""));
        assert!(lines[2].contains("catchup=\"xc\" catchup-days=\"3\""));
        assert!(!lines[4].contains("catchup"));
    }

    #[test]
    fn archive_flags_enrich_missing_m3u_metadata_without_overwriting_it() {
        let mut channels = vec![
            crate::models::channel::Channel {
                index: 0,
                playlist: "fixture.m3u".to_string(),
                name: "Missing metadata".to_string(),
                group: String::new(),
                language: None,
                tvg_id: None,
                tvg_name: None,
                tvg_logo: None,
                tvg_chno: None,
                catchup: None,
                catchup_days: None,
                catchup_source: None,
                url: "https://example.com/live/user/pass/42.ts".to_string(),
                content_type: crate::models::channel::ContentType::Live,
                extinf_line: "#EXTINF:-1,Missing metadata".to_string(),
                metadata_lines: Vec::new(),
            },
            crate::models::channel::Channel {
                index: 1,
                playlist: "fixture.m3u".to_string(),
                name: "Existing metadata".to_string(),
                group: String::new(),
                language: None,
                tvg_id: None,
                tvg_name: None,
                tvg_logo: None,
                tvg_chno: None,
                catchup: Some("append".to_string()),
                catchup_days: Some(14),
                catchup_source: None,
                url: "https://example.com/live/user/pass/43.m3u8?token=secret".to_string(),
                content_type: crate::models::channel::ContentType::Live,
                extinf_line: "#EXTINF:-1 catchup=\"append\" catchup-days=\"14\",Existing metadata"
                    .to_string(),
                metadata_lines: Vec::new(),
            },
        ];
        let flags = HashMap::from([("42".to_string(), Some(7)), ("43".to_string(), Some(3))]);

        apply_xtream_archive_flags(&mut channels, &flags);

        assert_eq!(channels[0].catchup.as_deref(), Some("xc"));
        assert_eq!(channels[0].catchup_days, Some(7));
        assert_eq!(
            channels[0].extinf_line,
            "#EXTINF:-1 catchup=\"xc\" catchup-days=\"7\",Missing metadata"
        );
        assert_eq!(channels[1].catchup.as_deref(), Some("append"));
        assert_eq!(channels[1].catchup_days, Some(14));
        assert_eq!(
            channels[1].extinf_line,
            "#EXTINF:-1 catchup=\"append\" catchup-days=\"14\",Existing metadata"
        );
    }

    #[test]
    fn archive_flags_replace_invalid_catchup_days_attributes() {
        let mut channels = vec![crate::models::channel::Channel {
            index: 0,
            playlist: "fixture.m3u".to_string(),
            name: "Invalid depth".to_string(),
            group: String::new(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: Some("xc".to_string()),
            catchup_days: None,
            catchup_source: None,
            url: "https://example.com/live/user/pass/42.ts".to_string(),
            content_type: crate::models::channel::ContentType::Live,
            extinf_line:
                "#EXTINF:-1 catchup=\"xc\" catchup-days=\"0\" catchup-days='invalid',Invalid depth"
                    .to_string(),
            metadata_lines: Vec::new(),
        }];
        let flags = HashMap::from([("42".to_string(), Some(7))]);

        apply_xtream_archive_flags(&mut channels, &flags);

        assert_eq!(channels[0].catchup_days, Some(7));
        assert_eq!(
            channels[0].extinf_line,
            "#EXTINF:-1 catchup=\"xc\" catchup-days=\"7\",Invalid depth"
        );
    }

    #[test]
    fn archive_flags_enrich_persisted_scan_results() {
        let mut result = crate::models::channel::ChannelResult {
            index: 0,
            playlist: "fixture.m3u".to_string(),
            name: "News".to_string(),
            group: String::new(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: "https://example.com/live/user/pass/42.ts".to_string(),
            content_type: crate::models::channel::ContentType::Live,
            status: crate::models::channel::ChannelStatus::Alive,
            codec: None,
            resolution: None,
            width: None,
            height: None,
            fps: None,
            latency_ms: None,
            hdr_format: None,
            video_bitrate: None,
            audio_bitrate: None,
            audio_codec: None,
            audio_channel_layout: None,
            audio_only: false,
            screenshot_path: None,
            screenshot_error_reason: None,
            probe_error_reason: None,
            sample_clip_path: None,
            sample_clip_format: None,
            label_mismatches: Vec::new(),
            low_framerate: false,
            frozen_video: false,
            low_bitrate: false,
            error_message: None,
            channel_id: "42".to_string(),
            extinf_line: "#EXTINF:-1,News".to_string(),
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: None,
            error_reason: None,
            drm_system: None,
        };
        let flags = HashMap::from([("42".to_string(), Some(7))]);

        apply_xtream_archive_flags_to_results(std::slice::from_mut(&mut result), &flags);

        assert_eq!(result.catchup.as_deref(), Some("xc"));
        assert_eq!(result.catchup_days, Some(7));
        assert_eq!(
            result.extinf_line,
            "#EXTINF:-1 catchup=\"xc\" catchup-days=\"7\",News"
        );
    }

    #[test]
    fn archive_flags_only_enrich_live_channels() {
        let mut channels = vec![crate::models::channel::Channel {
            index: 0,
            playlist: "fixture.m3u".to_string(),
            name: "Movie".to_string(),
            group: String::new(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: "https://example.com/movie/user/pass/42.mp4".to_string(),
            content_type: crate::models::channel::ContentType::Movie,
            extinf_line: "#EXTINF:-1,Movie".to_string(),
            metadata_lines: Vec::new(),
        }];
        let flags = HashMap::from([("42".to_string(), Some(7))]);

        apply_xtream_archive_flags(&mut channels, &flags);

        assert_eq!(channels[0].catchup, None);
        assert_eq!(channels[0].catchup_days, None);
        assert_eq!(channels[0].extinf_line, "#EXTINF:-1,Movie");
    }

    #[test]
    fn archive_flags_preserve_explicitly_disabled_catchup() {
        let mut channels = vec![crate::models::channel::Channel {
            index: 0,
            playlist: "fixture.m3u".to_string(),
            name: "No archive".to_string(),
            group: String::new(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: "https://example.com/live/user/pass/42.ts".to_string(),
            content_type: crate::models::channel::ContentType::Live,
            extinf_line: "#EXTINF:-1 catchup=\"false\",No archive".to_string(),
            metadata_lines: Vec::new(),
        }];
        let flags = HashMap::from([("42".to_string(), Some(7))]);

        apply_xtream_archive_flags(&mut channels, &flags);

        assert_eq!(channels[0].catchup, None);
        assert_eq!(channels[0].catchup_days, None);
        assert_eq!(
            channels[0].extinf_line,
            "#EXTINF:-1 catchup=\"false\",No archive"
        );
    }

    #[test]
    fn generated_xtream_entries_escape_provider_supplied_extinf_values() {
        let streams: Vec<super::XtreamStreamEntry> = serde_json::from_value(serde_json::json!([
            {
                "name": "News \"HD\"\n#EXT-X-KEY",
                "stream_id": 42,
                "epg_channel_id": "news\"id",
                "stream_icon": "https://example.com/logo\".png",
                "category_id": "1"
            }
        ]))
        .expect("typed stream should deserialize");
        let categories = HashMap::from([("1".to_string(), "World\nInjected".to_string())]);
        let mut m3u = String::new();

        let count = append_xtream_streams_to_m3u(
            &mut m3u,
            &streams,
            &categories,
            "https://example.com/live/user/pass/",
            "ts",
        );

        assert_eq!(count, 1);
        assert_eq!(m3u.lines().count(), 2);
        assert!(m3u.contains("tvg-id=\"news\\\"id\""));
        assert!(m3u.contains("tvg-logo=\"https://example.com/logo\\\".png\""));
        assert!(m3u.contains("group-title=\"World Injected\""));
        assert!(m3u.contains(",News \"HD\" #EXT-X-KEY"));
    }

    #[test]
    fn normalize_xtream_server_trims_get_php_and_trailing_slash() {
        let server = normalize_xtream_server("https://demo.example.com:8080/get.php/")
            .expect("server should normalize");
        assert_eq!(server.to_string(), "https://demo.example.com:8080/");
    }

    #[test]
    fn builds_xtream_xmltv_url_with_encoded_credentials() {
        let server = Url::parse("https://demo.example.com/provider/").expect("server URL");
        let url = build_xtream_xmltv_url(&server, "user@example.com", "p&ss");

        assert_eq!(
            url.as_str(),
            "https://demo.example.com/provider/xmltv.php?username=user%40example.com&password=p%26ss"
        );
    }

    #[test]
    fn normalize_xtream_server_rejects_invalid_scheme() {
        let error = normalize_xtream_server("ftp://demo.example.com")
            .expect_err("invalid scheme should fail");
        assert!(error.to_string().contains("must use http:// or https://"));
    }

    #[test]
    fn normalize_xtream_server_accepts_http() {
        let server = normalize_xtream_server("http://demo.example.com")
            .expect("HTTP Xtream servers should remain supported");
        assert_eq!(server.to_string(), "http://demo.example.com/");
    }

    #[test]
    fn build_xtream_download_url_uses_expected_query() {
        let server =
            normalize_xtream_server("https://demo.example.com:8080/").expect("valid server");
        let url = build_xtream_download_url(&server, "demo_user", "demo_pass");
        assert_eq!(
            url.as_str(),
            "https://demo.example.com:8080/get.php?username=demo_user&password=demo_pass&type=m3u_plus&output=ts"
        );
    }

    #[test]
    fn build_xtream_player_api_url_uses_expected_query() {
        let server =
            normalize_xtream_server("https://demo.example.com:8080/").expect("valid server");
        let url = build_xtream_player_api_url(&server, "demo_user", "demo_pass");
        assert_eq!(
            url.as_str(),
            "https://demo.example.com:8080/player_api.php?username=demo_user&password=demo_pass"
        );
    }

    #[test]
    fn build_xtream_player_api_action_url_appends_action_query() {
        let server =
            normalize_xtream_server("https://demo.example.com:8080/").expect("valid server");
        let url = build_xtream_player_api_action_url(
            &server,
            "demo_user",
            "demo_pass",
            "get_account_info",
        );
        assert_eq!(
            url.as_str(),
            "https://demo.example.com:8080/player_api.php?username=demo_user&password=demo_pass&action=get_account_info"
        );
    }

    #[test]
    fn build_xtream_source_key_excludes_password() {
        let server =
            normalize_xtream_server("https://demo.example.com:8080/").expect("valid server");
        let key = build_xtream_source_key(&server, "demo_user");
        assert_eq!(
            key,
            "xtream:https://demo.example.com:8080|demo_user|m3u_plus|ts"
        );
        assert!(!key.contains("demo_pass"));
    }

    #[test]
    fn extract_xtream_max_connections_parses_user_info_string() {
        let payload = serde_json::json!({
            "user_info": {
                "max_connections": "4"
            }
        });
        assert_eq!(extract_xtream_max_connections(&payload), Some(4));
    }

    #[test]
    fn extract_xtream_max_connections_parses_numeric_fallback() {
        let payload = serde_json::json!({
            "max_connections": 2
        });
        assert_eq!(extract_xtream_max_connections(&payload), Some(2));
    }

    #[test]
    fn extract_xtream_account_info_parses_subscription_fields() {
        let payload = serde_json::json!({
            "user_info": {
                "status": "Active",
                "exp_date": "1735689600",
                "created_at": "1704067200",
                "is_trial": "1",
                "active_cons": "2",
                "max_connections": "4"
            },
            "server_info": {
                "timezone": "Europe/Ljubljana"
            }
        });
        let info = extract_xtream_account_info(&payload, 1_704_067_200)
            .expect("account info should parse");
        assert_eq!(info.state, XtreamAccountState::Ok);
        assert_eq!(info.timezone.as_deref(), Some("Europe/Ljubljana"));
        assert_eq!(info.status.as_deref(), Some("Active"));
        assert_eq!(info.expires_at_epoch, Some(1_735_689_600));
        assert_eq!(info.created_at_epoch, Some(1_704_067_200));
        assert_eq!(info.is_trial, Some(true));
        assert_eq!(info.active_connections, Some(2));
        assert_eq!(info.max_connections, Some(4));
    }

    #[test]
    fn xtream_account_state_flags_unusable_and_expiring_accounts() {
        const NOW: u64 = 1_735_689_600;
        const DAY: u64 = 24 * 60 * 60;
        let cases = [
            (
                serde_json::json!({ "auth": 0 }),
                XtreamAccountState::Rejected,
            ),
            (
                serde_json::json!({ "auth": 1, "status": "Expired" }),
                XtreamAccountState::Expired,
            ),
            (
                serde_json::json!({ "status": "Active", "exp_date": (NOW - 1).to_string() }),
                XtreamAccountState::Expired,
            ),
            (
                serde_json::json!({ "status": "Banned", "exp_date": NOW + 90 * DAY }),
                XtreamAccountState::Disabled,
            ),
            (
                serde_json::json!({ "status": "Active", "exp_date": NOW + 3 * DAY }),
                XtreamAccountState::ExpiringSoon,
            ),
            (
                serde_json::json!({ "status": "Active", "exp_date": NOW + 30 * DAY }),
                XtreamAccountState::Ok,
            ),
            // No end date means an unlimited subscription; unknown words stay quiet.
            (
                serde_json::json!({ "status": "Active", "exp_date": null }),
                XtreamAccountState::Ok,
            ),
            (
                serde_json::json!({ "status": "Paused" }),
                XtreamAccountState::Ok,
            ),
        ];
        for (user_info, expected) in cases {
            let payload = serde_json::json!({ "user_info": user_info });
            let info = extract_xtream_account_info(&payload, NOW).expect("account info");
            assert_eq!(info.state, expected, "{user_info}");
        }
    }

    #[test]
    fn xtream_account_error_names_the_problem() {
        let message = |user_info: serde_json::Value| {
            let payload = serde_json::json!({ "user_info": user_info });
            let info = extract_xtream_account_info(&payload, 1_735_689_600).expect("account info");
            xtream_account_error(&info).map(|error| error.to_string())
        };
        assert_eq!(
            message(serde_json::json!({ "status": "Expired", "exp_date": "1733011200" }))
                .as_deref(),
            Some("Xtream subscription expired on 2024-12-01T00:00:00Z")
        );
        assert_eq!(
            message(serde_json::json!({ "status": "Expired" })).as_deref(),
            Some("Xtream subscription expired")
        );
        assert_eq!(
            message(serde_json::json!({ "status": "Banned" })).as_deref(),
            Some("Xtream account is Banned")
        );
        assert_eq!(
            message(serde_json::json!({ "auth": "0" })).as_deref(),
            Some("Xtream server rejected the username or password")
        );
        assert_eq!(message(serde_json::json!({ "status": "Active" })), None);
    }

    #[test]
    fn typed_xtream_deserialization_tolerates_mixed_and_unexpected_json_types() {
        let payload = br#"[
            {"stream_id": 101, "name": "Numeric ID", "tv_archive": 1, "tv_archive_duration": 7, "category_id": 5, "extra_nested": {"a": [1, 2]}},
            null,
            "unexpected-string",
            [1, 2, 3],
            {"stream_id": " 202 ", "name": 999, "tv_archive": "1", "tv_archive_duration": "3", "category_id": null},
            {"stream_id": true, "name": null, "tv_archive": false, "tv_archive_duration": []},
            {"stream_id": "303", "tv_archive": 1, "tv_archive_duration": 0},
            {"stream_id": 123.0, "tv_archive": 1, "tv_archive_duration": 5},
            {"stream_id": 404, "stream_id": 405, "tv_archive": 0, "tv_archive": 1, "tv_archive_duration": 2, "tv_archive_duration": 9}
        ]"#;
        let flags = super::parse_xtream_archive_flags_json(payload)
            .expect("tolerant typed deserialization should succeed");
        assert_eq!(flags.len(), 5);
        assert_eq!(flags.get("101"), Some(&Some(7)));
        assert_eq!(flags.get("202"), Some(&Some(3)));
        assert_eq!(flags.get("303"), Some(&None));
        assert_eq!(flags.get("123.0"), Some(&Some(5)));
        assert_eq!(flags.get("404"), None);
        assert_eq!(flags.get("405"), Some(&Some(9)));

        // Non-ASCII Unicode case-folding attribute `catchup-dayſ` is still stripped by the regex.
        let mut extinf = "#EXTINF:-1 catchup-day\u{017f}=\"3\",Unicode Days".to_string();
        super::append_xtream_archive_attrs(&mut extinf, true, Some(7));
        assert_eq!(
            extinf,
            "#EXTINF:-1 catchup=\"xc\" catchup-days=\"7\",Unicode Days"
        );
    }

    #[test]
    fn xtream_stream_id_fast_path_matches_url_parse_on_edge_cases() {
        assert_eq!(
            super::xtream_stream_id_from_url("http://example.com:8080/live/u/p/42.ts").as_deref(),
            Some("42")
        );
        assert_eq!(
            super::xtream_stream_id_from_url("https://example.com/live/u/p/43.m3u8?token=abc#f")
                .as_deref(),
            Some("43")
        );
        assert_eq!(
            super::xtream_stream_id_from_url("http://example.com/a/../44.ts").as_deref(),
            Some("44")
        );
        assert_eq!(
            super::xtream_stream_id_from_url("http://999.1.1.1/live/45.ts"),
            None
        );
    }
}
