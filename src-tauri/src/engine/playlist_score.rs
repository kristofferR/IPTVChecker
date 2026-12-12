//! Playlist health scoring.
//!
//! Pure functions over finished scan results: no IO, no app state. Kept out of
//! the scan orchestrator so the weightings can be read and tested on their own.
//!
//! The score has three components, combined as
//! `0.25 * ping + 0.40 * content + 0.35 * quality`, each on a 0..10 scale.

use crate::models::channel::{ChannelResult, ChannelStatus};
use crate::models::scan::PlaylistScore;

const GROUP_DIVERSITY_TARGET: usize = 20;

fn clamp_01(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

fn clamp_score_10(value: f64) -> f64 {
    value.clamp(0.0, 10.0)
}

fn round_to_tenth(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn contains_ascii_ignore_case(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    if h.len() < n.len() {
        return false;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

fn median_u64_in_place(values: &mut [u64]) -> Option<f64> {
    let len = values.len();
    if len == 0 {
        return None;
    }
    let mid = len / 2;
    let (left, &mut upper, _) = values.select_nth_unstable(mid);
    if len % 2 == 1 {
        Some(upper as f64)
    } else {
        let lower = left.iter().copied().max().unwrap_or(upper);
        Some((lower as f64 + upper as f64) / 2.0)
    }
}

#[cfg(test)]
fn median_u64(values: &[u64]) -> Option<f64> {
    let mut copy = values.to_vec();
    median_u64_in_place(&mut copy)
}

fn is_hd_or_uhd(result: &ChannelResult) -> bool {
    if let (Some(width), Some(height)) = (result.width, result.height)
        && width >= 1280
        && height >= 720
    {
        return true;
    }
    if let Some(resolution) = result.resolution.as_deref() {
        return match resolution {
            "720p" | "1080p" | "1440p" | "2160p" | "4K" | "4k" | "UHD" | "uhd" => true,
            "SD" | "sd" | "576p" | "480p" | "360p" | "240p" => false,
            _ => {
                resolution.contains("720")
                    || resolution.contains("1080")
                    || resolution.contains("1440")
                    || resolution.contains("2160")
                    || contains_ascii_ignore_case(resolution, "4k")
                    || contains_ascii_ignore_case(resolution, "uhd")
            }
        };
    }
    false
}

fn codec_tier_score(codec: Option<&str>) -> f64 {
    let Some(codec) = codec else {
        return 0.4;
    };
    match codec {
        "h264" | "H264" | "h.264" | "H.264" | "avc" | "AVC" => return 0.8,
        "hevc" | "HEVC" | "h265" | "H265" | "h.265" | "H.265" | "av1" | "AV1" => return 1.0,
        "mpeg2video" | "mpeg4" | "vp9" | "VP9" => return 0.6,
        _ => {}
    }
    if contains_ascii_ignore_case(codec, "hevc")
        || contains_ascii_ignore_case(codec, "h265")
        || contains_ascii_ignore_case(codec, "h.265")
    {
        return 1.0;
    }
    if contains_ascii_ignore_case(codec, "av1") {
        return 1.0;
    }
    if contains_ascii_ignore_case(codec, "h264")
        || contains_ascii_ignore_case(codec, "h.264")
        || contains_ascii_ignore_case(codec, "avc")
    {
        return 0.8;
    }
    if contains_ascii_ignore_case(codec, "mpeg") || contains_ascii_ignore_case(codec, "vp9") {
        return 0.6;
    }
    0.5
}

#[inline]
fn has_non_empty_text(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if !bytes[0].is_ascii_whitespace() && bytes[0].is_ascii() {
        return true;
    }
    !value.trim().is_empty()
}

pub fn compute_playlist_score(
    results: &[ChannelResult],
    total_channels: usize,
) -> Option<PlaylistScore> {
    if total_channels == 0 {
        return None;
    }

    let mut alive_count = 0usize;
    let mut latencies = Vec::with_capacity(results.len());
    let mut unique_groups: Vec<&str> = Vec::with_capacity(GROUP_DIVERSITY_TARGET);
    let mut epg_covered = 0usize;
    let mut hd_count = 0usize;
    let mut codec_score_sum = 0.0f64;
    let mut fps_known = 0usize;
    let mut fps_good = 0usize;

    for result in results {
        if unique_groups.len() < GROUP_DIVERSITY_TARGET {
            let group = result.group.trim();
            if !group.is_empty()
                && !unique_groups
                    .iter()
                    .any(|existing| existing.eq_ignore_ascii_case(group))
            {
                unique_groups.push(group);
            }
        }

        if result.tvg_id.as_deref().is_some_and(has_non_empty_text) {
            epg_covered += 1;
        }

        if result.status == ChannelStatus::Alive {
            alive_count += 1;
            if let Some(latency) = result.latency_ms {
                latencies.push(latency);
            }
            if is_hd_or_uhd(result) {
                hd_count += 1;
            }
            codec_score_sum += codec_tier_score(result.codec.as_deref());
            if let Some(fps) = result.fps {
                fps_known += 1;
                if fps >= 25 {
                    fps_good += 1;
                }
            }
        }
    }

    let ping_score = {
        let p50 = median_u64_in_place(&mut latencies);
        let raw = if let Some(p50) = p50 {
            // 100ms ~= excellent (10), 1200ms ~= poor (0)
            (1200.0 - p50) / 1100.0 * 10.0
        } else {
            0.0
        };
        clamp_score_10(raw)
    };

    let content_score = {
        let alive_ratio = alive_count as f64 / total_channels as f64;
        let diversity_ratio = clamp_01(unique_groups.len() as f64 / GROUP_DIVERSITY_TARGET as f64);
        let epg_ratio = epg_covered as f64 / total_channels as f64;

        clamp_score_10((alive_ratio * 0.6 + diversity_ratio * 0.2 + epg_ratio * 0.2) * 10.0)
    };

    let quality_score = {
        if alive_count == 0 {
            0.0
        } else {
            let hd_ratio = hd_count as f64 / alive_count as f64;
            let codec_avg = codec_score_sum / alive_count as f64;
            let fps_ratio = if fps_known == 0 {
                0.0
            } else {
                fps_good as f64 / fps_known as f64
            };

            clamp_score_10((hd_ratio * 0.5 + codec_avg * 0.3 + fps_ratio * 0.2) * 10.0)
        }
    };

    let overall_score =
        clamp_score_10(ping_score * 0.25 + content_score * 0.40 + quality_score * 0.35);

    Some(PlaylistScore {
        overall: round_to_tenth(overall_score),
        ping: round_to_tenth(ping_score),
        content: round_to_tenth(content_score),
        quality: round_to_tenth(quality_score),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::channel::ContentType;

    /// Minimal alive/dead result; each test sets only the fields it scores on.
    fn result(index: usize, status: ChannelStatus, group: &str) -> ChannelResult {
        ChannelResult {
            index,
            playlist: "fixture.m3u8".to_string(),
            name: format!("Channel {index}"),
            group: group.to_string(),
            language: None,
            tvg_id: None,
            tvg_name: None,
            tvg_logo: None,
            tvg_chno: None,
            catchup: None,
            catchup_days: None,
            catchup_source: None,
            url: format!("http://example.com/{index}.m3u8"),
            content_type: ContentType::Live,
            status,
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
            channel_id: "id".to_string(),
            extinf_line: "#EXTINF:-1,Test".to_string(),
            metadata_lines: Vec::new(),
            stream_url: None,
            retry_count: None,
            error_reason: None,
            drm_system: None,
        }
    }

    #[test]
    fn returns_none_for_empty_scans() {
        assert!(compute_playlist_score(&[], 0).is_none());
    }

    #[test]
    fn builds_weighted_subscores() {
        let mut first = result(0, ChannelStatus::Alive, "Sports");
        first.latency_ms = Some(150);
        first.tvg_id = Some("epg-a".to_string());
        first.width = Some(1920);
        first.height = Some(1080);
        first.codec = Some("h264".to_string());
        first.fps = Some(30);

        let mut second = result(1, ChannelStatus::Alive, "Movies");
        second.latency_ms = Some(300);
        second.tvg_id = Some("epg-b".to_string());
        second.width = Some(3840);
        second.height = Some(2160);
        second.codec = Some("hevc".to_string());
        second.fps = Some(50);

        let third = result(2, ChannelStatus::Dead, "Kids");

        let score = compute_playlist_score(&[first, second, third], 3)
            .expect("score should be present for non-empty scans");

        // p50 latency of 150/300 is 225ms -> (1200-225)/1100*10.
        assert_eq!(score.ping, round_to_tenth((1200.0 - 225.0) / 1100.0 * 10.0));
        // 2/3 alive, 3 groups of the 20 needed for full diversity, 2/3 with EPG.
        let expected_content = ((2.0 / 3.0) * 0.6 + (3.0 / 20.0) * 0.2 + (2.0 / 3.0) * 0.2) * 10.0;
        assert_eq!(score.content, round_to_tenth(expected_content));
        // Both alive channels are HD+, h264 (0.8) and hevc (1.0), both >= 25fps.
        let expected_quality = (1.0 * 0.5 + 0.9 * 0.3 + 1.0 * 0.2) * 10.0;
        assert_eq!(score.quality, round_to_tenth(expected_quality));
        assert!(score.overall > 0.0 && score.overall <= 10.0);
    }

    #[test]
    fn dead_only_scans_score_zero_on_ping_and_quality() {
        let results = [result(0, ChannelStatus::Dead, "News")];
        let score = compute_playlist_score(&results, 1).expect("score for a non-empty scan");
        assert_eq!(score.ping, 0.0);
        assert_eq!(score.quality, 0.0);
    }

    #[test]
    fn resolution_text_stands_in_for_missing_dimensions() {
        let mut tagged = result(0, ChannelStatus::Alive, "News");
        tagged.resolution = Some("1080p".to_string());
        assert!(is_hd_or_uhd(&tagged));

        let mut sd = result(1, ChannelStatus::Alive, "News");
        sd.resolution = Some("480p".to_string());
        assert!(!is_hd_or_uhd(&sd));
    }

    #[test]
    fn codec_tiers_rank_modern_codecs_higher() {
        assert_eq!(codec_tier_score(Some("hevc")), 1.0);
        assert_eq!(codec_tier_score(Some("AV1")), 1.0);
        assert_eq!(codec_tier_score(Some("h.264")), 0.8);
        assert_eq!(codec_tier_score(Some("mpeg2video")), 0.6);
        assert_eq!(codec_tier_score(Some("something-else")), 0.5);
        // An unreported codec scores below every known one.
        assert_eq!(codec_tier_score(None), 0.4);
    }

    #[test]
    fn median_handles_even_and_odd_lengths() {
        assert_eq!(median_u64(&[]), None);
        assert_eq!(median_u64(&[5]), Some(5.0));
        assert_eq!(median_u64(&[10, 20]), Some(15.0));
        // Input order must not matter.
        assert_eq!(median_u64(&[30, 10, 20]), Some(20.0));
    }

    #[test]
    fn optimized_playlist_score_matches_reference_across_edge_cases() {
        fn reference_score(
            results: &[ChannelResult],
            total_channels: usize,
        ) -> Option<PlaylistScore> {
            if total_channels == 0 {
                return None;
            }
            let alive: Vec<&ChannelResult> = results
                .iter()
                .filter(|r| r.status == ChannelStatus::Alive)
                .collect();
            let mut latencies: Vec<u64> = alive.iter().filter_map(|r| r.latency_ms).collect();
            latencies.sort_unstable();
            let p50 = if latencies.is_empty() {
                None
            } else if latencies.len() % 2 == 1 {
                Some(latencies[latencies.len() / 2] as f64)
            } else {
                let mid = latencies.len() / 2;
                Some((latencies[mid - 1] as f64 + latencies[mid] as f64) / 2.0)
            };
            let ping = clamp_score_10(p50.map_or(0.0, |v| (1200.0 - v) / 1100.0 * 10.0));
            let unique_groups: std::collections::HashSet<String> = results
                .iter()
                .map(|r| r.group.trim().to_ascii_lowercase())
                .filter(|g| !g.is_empty())
                .collect();
            let epg_covered = results
                .iter()
                .filter(|r| r.tvg_id.as_deref().is_some_and(|v| !v.trim().is_empty()))
                .count();
            let content = clamp_score_10(
                ((alive.len() as f64 / total_channels as f64) * 0.6
                    + clamp_01(unique_groups.len() as f64 / GROUP_DIVERSITY_TARGET as f64) * 0.2
                    + (epg_covered as f64 / total_channels as f64) * 0.2)
                    * 10.0,
            );
            let quality = if alive.is_empty() {
                0.0
            } else {
                let hd =
                    alive.iter().filter(|r| is_hd_or_uhd(r)).count() as f64 / alive.len() as f64;
                let codec_avg = alive
                    .iter()
                    .map(|r| codec_tier_score(r.codec.as_deref()))
                    .sum::<f64>()
                    / alive.len() as f64;
                let fps_known = alive.iter().filter(|r| r.fps.is_some()).count();
                let fps_good = alive
                    .iter()
                    .filter(|r| r.fps.is_some_and(|f| f >= 25))
                    .count();
                let fps_ratio = if fps_known == 0 {
                    0.0
                } else {
                    fps_good as f64 / fps_known as f64
                };
                clamp_score_10((hd * 0.5 + codec_avg * 0.3 + fps_ratio * 0.2) * 10.0)
            };
            let overall = clamp_score_10(ping * 0.25 + content * 0.40 + quality * 0.35);
            Some(PlaylistScore {
                overall: round_to_tenth(overall),
                ping: round_to_tenth(ping),
                content: round_to_tenth(content),
                quality: round_to_tenth(quality),
            })
        }

        let codecs = [
            Some("h264"),
            Some("HEVC"),
            Some("AV1"),
            Some("mpeg2video"),
            Some("vp9"),
            Some("H.264 (High)"),
            Some("unknown"),
            None,
        ];
        let mut results = Vec::new();
        for i in 0usize..64 {
            let status = if i.is_multiple_of(4) {
                ChannelStatus::Dead
            } else {
                ChannelStatus::Alive
            };
            let group = match i % 27 {
                0 => "  ".to_string(),
                1 => "SPORTS".to_string(),
                2 => "sports".to_string(),
                n => format!("Group {n}"),
            };
            let mut r = result(i, status, &group);
            r.latency_ms = (!i.is_multiple_of(5)).then_some(80 + ((i * 53) % 950) as u64);
            r.tvg_id = match i % 3 {
                0 => Some("epg-id".to_string()),
                1 => Some("   ".to_string()),
                _ => None,
            };
            r.codec = codecs[i % codecs.len()].map(str::to_string);
            if i.is_multiple_of(3) {
                r.width = Some(1920);
                r.height = Some(1080);
            } else {
                r.resolution = Some(if i.is_multiple_of(2) { "UHD" } else { "480p" }.to_string());
            }
            r.fps = (i % 4 != 1).then_some(if i.is_multiple_of(2) { 50 } else { 20 });
            results.push(r);
        }

        for count in [1usize, 19, 25, results.len()] {
            let slice = &results[..count];
            let actual = compute_playlist_score(slice, count).unwrap();
            let expected = reference_score(slice, count).unwrap();
            assert_eq!(actual.overall, expected.overall);
            assert_eq!(actual.ping, expected.ping);
            assert_eq!(actual.content, expected.content);
            assert_eq!(actual.quality, expected.quality);
        }
    }
}
