//! Canonical URL-identity helpers.
//!
//! Scan dedup keys, history identity keys, saved-playlist source keys, and
//! shared-URL result caching all rely on the same canonical form: fragment
//! stripped, default http/https ports dropped. Keep the logic here so those
//! keys can never drift apart.

use std::borrow::Cow;

use url::Url;

fn normalize_owned_url_identity(mut url: Url) -> String {
    url.set_fragment(None);
    if (url.scheme() == "http" && url.port() == Some(80))
        || (url.scheme() == "https" && url.port() == Some(443))
    {
        let _ = url.set_port(None);
    }
    url.into()
}

fn is_valid_strict_ipv4(host: &[u8]) -> bool {
    let mut parts = 0usize;
    let mut octet = 0u32;
    let mut digits = 0usize;
    let mut leading_zero = false;
    for &b in host {
        if b == b'.' {
            if digits == 0 || octet > 255 {
                return false;
            }
            parts += 1;
            if parts >= 4 {
                return false;
            }
            octet = 0;
            digits = 0;
            leading_zero = false;
        } else if b.is_ascii_digit() {
            if digits == 0 && b == b'0' {
                leading_zero = true;
            } else if leading_zero {
                return false;
            }
            digits += 1;
            if digits > 3 {
                return false;
            }
            octet = octet * 10 + u32::from(b - b'0');
        } else {
            return false;
        }
    }
    parts == 3 && digits > 0 && octet <= 255
}

const UNENCODED_PATH_BYTE: [bool; 256] = {
    let mut table = [false; 256];
    let mut b = 0usize;
    while b < 256 {
        let ch = b as u8;
        table[b] = ch.is_ascii_alphanumeric()
            || matches!(
                ch,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
                    | b':'
                    | b'@'
                    | b'/'
            );
        b += 1;
    }
    table
};

/// Validates an ASCII HTTP(S) host in one pass, returning `Some(has_uppercase)`
/// when guaranteed to match `url::Url::parse` (after lowercasing ASCII letters).
fn check_fast_ascii_host(host: &[u8]) -> Option<bool> {
    if host.is_empty() || host[0] == b'.' || host[host.len() - 1] == b'.' {
        return None;
    }
    let mut prev_dot = false;
    let mut has_upper = false;
    let mut label_has_alpha = false;
    let mut all_digits_or_dots = true;

    for (i, &b) in host.iter().enumerate() {
        if b.is_ascii_lowercase() {
            prev_dot = false;
            label_has_alpha = true;
            all_digits_or_dots = false;
            if b == b'x'
                && (i == 0 || host[i - 1] == b'.')
                && host.len() >= i + 4
                && host[i..i + 4].eq_ignore_ascii_case(b"xn--")
            {
                return None;
            }
        } else if b.is_ascii_uppercase() {
            prev_dot = false;
            has_upper = true;
            label_has_alpha = true;
            all_digits_or_dots = false;
            if b == b'X'
                && (i == 0 || host[i - 1] == b'.')
                && host.len() >= i + 4
                && host[i..i + 4].eq_ignore_ascii_case(b"xn--")
            {
                return None;
            }
        } else if b.is_ascii_digit() {
            // Defer `0x...`/`0X...` labels (WHATWG `ends_in_a_number` hex IPv4) to `Url::parse`.
            if b == b'0'
                && (i == 0 || host[i - 1] == b'.')
                && host.get(i + 1).is_some_and(|&n| n == b'x' || n == b'X')
            {
                return None;
            }
            prev_dot = false;
        } else if b == b'-' {
            prev_dot = false;
            all_digits_or_dots = false;
        } else if b == b'.' {
            if prev_dot {
                return None;
            }
            prev_dot = true;
            label_has_alpha = false;
        } else {
            return None;
        }
    }

    if label_has_alpha {
        return Some(has_upper);
    }
    (all_digits_or_dots && is_valid_strict_ipv4(host)).then_some(false)
}

/// Fast ASCII HTTP(S) canonicalizer:
/// - Returns `Some(Cow::Borrowed(trimmed))` when already canonical (0 allocs).
/// - Returns `Some(Cow::Owned(...))` when only scheme/host casing, default
///   port `:80`/`:443`, missing `/` path, or `#fragment` differ (1 alloc, no `Url::parse`).
/// - Returns `None` for any complex URL so the caller falls back to `Url::parse`.
fn fast_canonicalize_http_url(trimmed: &str) -> Option<Cow<'_, str>> {
    let bytes = trimmed.as_bytes();
    let (is_https, auth_start, scheme_needs_lower) = if bytes.starts_with(b"http://") {
        (false, 7, false)
    } else if bytes.starts_with(b"https://") {
        (true, 8, false)
    } else if bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"http://") {
        (false, 7, true)
    } else if bytes.len() >= 8 && bytes[..8].eq_ignore_ascii_case(b"https://") {
        (true, 8, true)
    } else {
        return None;
    };

    let mut auth_end = auth_start;
    let mut colon_pos: Option<usize> = None;
    while auth_end < bytes.len() {
        let b = bytes[auth_end];
        if b == b'/' || b == b'?' || b == b'#' {
            break;
        }
        if b == b':' {
            if colon_pos.is_some() {
                return None;
            }
            colon_pos = Some(auth_end);
        }
        auth_end += 1;
    }

    let host_end = colon_pos.unwrap_or(auth_end);
    let host_has_upper = check_fast_ascii_host(&bytes[auth_start..host_end])?;

    let mut drop_port = false;
    if let Some(colon) = colon_pos {
        let port_bytes = &bytes[colon + 1..auth_end];
        if port_bytes.is_empty() || port_bytes.len() > 5 || port_bytes[0] == b'0' {
            return None;
        }
        let mut port = 0u32;
        for &b in port_bytes {
            if !b.is_ascii_digit() {
                return None;
            }
            port = port * 10 + u32::from(b - b'0');
        }
        if port > u32::from(u16::MAX) {
            return None;
        }
        if (!is_https && port == 80) || (is_https && port == 443) {
            drop_port = true;
        }
    }

    let missing_root_slash = auth_end == bytes.len() || bytes[auth_end] != b'/';
    let mut tail_end = bytes.len();
    let mut in_query = false;
    let mut prev_slash = false;
    for (i, &b) in bytes.iter().enumerate().skip(auth_end) {
        if b == b'#' {
            tail_end = i;
            break;
        }
        if !in_query {
            if b == b'?' {
                in_query = true;
                continue;
            }
            if !UNENCODED_PATH_BYTE[usize::from(b)] {
                return None;
            }
            if prev_slash && b == b'.' {
                return None;
            }
            prev_slash = b == b'/';
        } else if !(UNENCODED_PATH_BYTE[usize::from(b)] || b == b'?') {
            return None;
        }
    }

    let has_fragment = tail_end < bytes.len();
    if !scheme_needs_lower && !host_has_upper && !drop_port && !missing_root_slash && !has_fragment
    {
        return Some(Cow::Borrowed(trimmed));
    }

    let mut out = String::with_capacity(tail_end + usize::from(missing_root_slash));
    out.push_str(if is_https { "https://" } else { "http://" });
    if host_has_upper {
        for &b in &bytes[auth_start..host_end] {
            out.push(b.to_ascii_lowercase() as char);
        }
    } else {
        out.push_str(&trimmed[auth_start..host_end]);
    }
    if !drop_port && let Some(colon) = colon_pos {
        out.push_str(&trimmed[colon..auth_end]);
    }
    if missing_root_slash {
        out.push('/');
    }
    out.push_str(&trimmed[auth_end..tail_end]);
    Some(Cow::Owned(out))
}

/// Canonical identity string for an already-parsed URL: drops the fragment
/// and the scheme's default port.
pub fn normalize_url_identity(url: &Url) -> String {
    let has_default_port = (url.scheme() == "http" && url.port() == Some(80))
        || (url.scheme() == "https" && url.port() == Some(443));
    if url.fragment().is_none() && !has_default_port {
        return url.as_str().to_string();
    }
    normalize_owned_url_identity(url.clone())
}

/// Borrowed-when-possible canonical identity for a raw stream URL string.
/// Unparseable input falls back to the trimmed original slice.
pub fn canonicalize_stream_url_cow(url: &str) -> Cow<'_, str> {
    let trimmed = url.trim();
    if let Some(canonical) = fast_canonicalize_http_url(trimmed) {
        return canonical;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return Cow::Borrowed(trimmed);
    };
    Cow::Owned(normalize_owned_url_identity(parsed))
}

/// Canonical identity for a raw stream URL string. Unparseable input falls
/// back to the trimmed original so it still forms a stable (if opaque) key.
pub fn canonicalize_stream_url(url: &str) -> String {
    canonicalize_stream_url_cow(url).into_owned()
}

/// Like [`canonicalize_stream_url`] but only accepts http/https URLs,
/// returning `None` for anything else (used for history identity keys).
pub fn normalize_http_url_identity(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(canonical) = fast_canonicalize_http_url(trimmed) {
        return Some(canonical.into_owned());
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(normalize_owned_url_identity(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference_canonicalize(url: &str) -> String {
        let trimmed = url.trim();
        let Ok(mut parsed) = Url::parse(trimmed) else {
            return trimmed.to_string();
        };
        parsed.set_fragment(None);
        if (parsed.scheme() == "http" && parsed.port() == Some(80))
            || (parsed.scheme() == "https" && parsed.port() == Some(443))
        {
            let _ = parsed.set_port(None);
        }
        parsed.to_string()
    }

    fn reference_http_identity(url: &str) -> Option<String> {
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return None;
        }
        let mut parsed = Url::parse(trimmed).ok()?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return None;
        }
        parsed.set_fragment(None);
        if (parsed.scheme() == "http" && parsed.port() == Some(80))
            || (parsed.scheme() == "https" && parsed.port() == Some(443))
        {
            let _ = parsed.set_port(None);
        }
        Some(parsed.to_string())
    }

    #[test]
    fn fast_path_borrows_canonical_urls_without_allocating() {
        let canonical_cases = [
            "http://example.com/",
            "http://example.com/live/user/pass/12345.ts",
            "https://cdn-01.example.com:8443/hls/ch1/index.m3u8?token=abc&sig=123",
            "http://192.168.1.50:8080/live/stream.ts",
            "http://0.0.0.0/stream",
            "https://example.com/path?",
            "http://example.com/a/b?x=1?y=2",
        ];
        for url in canonical_cases {
            let cow = canonicalize_stream_url_cow(url);
            assert!(
                matches!(cow, Cow::Borrowed(_)),
                "expected Borrowed fast-path for {url:?}"
            );
            assert_eq!(cow.as_ref(), reference_canonicalize(url));
        }
    }

    #[test]
    fn canonicalization_matches_url_parse_across_adversarial_inputs() {
        let cases = [
            "",
            "   ",
            "  http://example.com/live/1.ts  ",
            "HTTP://example.com/live/1.ts",
            "http://Example.COM/live/1.ts",
            "http://example.com:80/live/1.ts",
            "https://example.com:443/live/1.ts",
            "http://example.com:080/live/1.ts",
            "http://example.com:008080/live/1.ts",
            "http://example.com:0/live/1.ts",
            "http://example.com:/live/1.ts",
            "http://example.com:65536/live/1.ts",
            "http://example.com",
            "http://example.com?a=1",
            "http://example.com#frag",
            "http://example.com/live/1.ts#frag",
            "http://example.com/a\\b",
            "http://example.com/a/./b",
            "http://example.com/a/../b",
            "http://example.com/a/.",
            "http://example.com/a/..",
            "http://example.com/.well-known",
            "http://example.com/%2e%2e/b",
            "http://example.com/a%20b",
            "http://user:pass@example.com/live/1.ts",
            "http://example.com/live/1.ts?q='quoted'",
            "http://example.com/live/a b",
            "http://example.com/caf\u{00e9}",
            "http://example.com./live/1.ts",
            "http://12345/live/1.ts",
            "http://01.2.3.4/live/1.ts",
            "http://1.2.3/live/1.ts",
            "http://999.1.1.1/live/1.ts",
            "http://127.0.0.0x01/live/1.ts",
            "http://0x7f000001/live/1.ts",
            "http://foo.0x10/live/1.ts",
            "http://foo.0X/live/1.ts",
            "http://[::1]:8080/live/1.ts",
            "http://xn--bcher-kva.example/live/1.ts",
            "http://-a.example.com/live/1.ts",
            "http://a..b.com/live/1.ts",
            "rtsp://example.com:554/stream#frag",
            "ftp://example.com/file",
            "not-a-valid-url",
            "  not-a-valid-url  ",
        ];

        for case in cases {
            assert_eq!(
                canonicalize_stream_url(case),
                reference_canonicalize(case),
                "canonicalize_stream_url mismatch for {case:?}"
            );
            assert_eq!(
                canonicalize_stream_url_cow(case).as_ref(),
                reference_canonicalize(case),
                "canonicalize_stream_url_cow mismatch for {case:?}"
            );
            assert_eq!(
                normalize_http_url_identity(case),
                reference_http_identity(case),
                "normalize_http_url_identity mismatch for {case:?}"
            );
        }
    }
}
