import { describe, expect, it } from "bun:test";
import {
  canonicalizeUrl,
  findDuplicateChannelIndices,
  findDuplicateChannelIndicesChunked,
  isAlreadyCanonicalHttpUrl,
} from "../src/lib/duplicates";
import type { ChannelResult } from "../src/lib/types";

function makeResult(index: number, url: string): ChannelResult {
  return {
    index,
    playlist: "fixture.m3u",
    name: `Channel ${index}`,
    group: "Group",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url,
    content_type: "live",
    status: "pending",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
    hdr_format: null,
    video_bitrate: null,
    audio_bitrate: null,
    audio_codec: null,
    audio_channel_layout: null,
    audio_only: false,
    screenshot_path: null,
    screenshot_error_reason: null,
    label_mismatches: [],
    low_framerate: false,
    frozen_video: false,
    low_bitrate: false,
    error_message: null,
    channel_id: `id-${index}`,
    extinf_line: "#EXTINF:-1,Channel",
    metadata_lines: [],
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
  };
}

describe("findDuplicateChannelIndices", () => {
  it("matches duplicates across default ports, hash, query order, and trailing slash", () => {
    const results = [
      makeResult(0, "HTTP://Example.com:80/live/stream.m3u8/?b=2&a=1#section"),
      makeResult(1, "http://example.com/live/stream.m3u8?a=1&b=2"),
      makeResult(2, "https://example.com/live/stream.m3u8?a=1&b=2"),
    ];

    expect(Array.from(findDuplicateChannelIndices(results)).sort((a, b) => a - b)).toEqual([0, 1]);
  });

  it("normalizes unreserved percent encoding in path and query", () => {
    const results = [
      makeResult(0, "https://cdn.example.com/%7Euser/live%41.m3u8?token=%7eabc"),
      makeResult(1, "https://cdn.example.com/~user/liveA.m3u8?token=~abc"),
    ];

    expect(Array.from(findDuplicateChannelIndices(results))).toEqual([0, 1]);
  });

  it("keeps reserved encoding differences distinct", () => {
    const results = [
      makeResult(0, "https://example.com/channel%2Fhd.m3u8"),
      makeResult(1, "https://example.com/channel/hd.m3u8"),
    ];

    expect(findDuplicateChannelIndices(results).size).toBe(0);
  });

  it("still detects duplicates for trimmed non-URL strings", () => {
    const results = [makeResult(0, " not a url "), makeResult(1, "not a url")];

    expect(Array.from(findDuplicateChannelIndices(results))).toEqual([0, 1]);
  });

  it("matches the synchronous duplicate set when chunked", async () => {
    const results = [
      makeResult(0, "http://example.com/live/stream.ts?b=2&a=1"),
      makeResult(1, "http://example.com/live/stream.ts?a=1&b=2"),
      makeResult(2, "http://example.com/live/other.ts"),
      makeResult(3, "http://example.com/live/stream.ts?a=1&b=2#frag"),
    ];

    const chunked = await findDuplicateChannelIndicesChunked(results, {
      batchSize: 1,
    });

    expect(Array.from(chunked ?? []).sort((a, b) => a - b)).toEqual([0, 1, 3]);
  });

  it("matches WHATWG URL canonicalization across edge cases and strict fast-path guards", () => {
    const referenceCanonicalize = (raw: string): string => {
      const trimmed = raw.trim();
      if (!trimmed) return "";
      try {
        const parsed = new URL(trimmed);
        parsed.hash = "";
        if (
          (parsed.protocol === "http:" && parsed.port === "80") ||
          (parsed.protocol === "https:" && parsed.port === "443")
        ) {
          parsed.port = "";
        }
        const decode = (v: string) =>
          v.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => {
            const ch = String.fromCharCode(Number.parseInt(hex, 16));
            return /^[A-Za-z0-9\-._~]$/u.test(ch) ? ch : `%${hex.toUpperCase()}`;
          });
        parsed.pathname = decode(
          parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/u, "") : parsed.pathname,
        );
        const sorted = Array.from(parsed.searchParams.entries())
          .map(([k, v]) => ({ key: decode(k), value: decode(v) }))
          .sort((a, b) =>
            a.key !== b.key
              ? a.key < b.key
                ? -1
                : 1
              : a.value < b.value
                ? -1
                : a.value > b.value
                  ? 1
                  : 0,
          );
        const params = new URLSearchParams();
        for (const e of sorted) params.append(e.key, e.value);
        const q = params.toString();
        parsed.search = q.length > 0 ? `?${q}` : "";
        return parsed.toString();
      } catch {
        return trimmed;
      }
    };

    const canonicalInputs = [
      "http://example.com/",
      "https://cdn.example.com:8443/live/user/pass/123.ts",
      "http://sub-1.stream.example.invalid:8080/live/stream_01.m3u8",
      "https://example.com/a/b/c",
    ];
    for (const url of canonicalInputs) {
      expect(isAlreadyCanonicalHttpUrl(url)).toBe(true);
      expect(canonicalizeUrl(url)).toBe(referenceCanonicalize(url));
    }

    const nonCanonicalEdgeCases = [
      "http://example.com",
      "http://example.com/live/",
      "HTTP://example.com/live",
      "http://Example.com/live",
      "http://example.com:80/live",
      "https://example.com:443/live",
      "http://example.com:080/live",
      "http://example.com:008080/live",
      "http://example.com:/live",
      "http://127.0.0.1/live/1.ts",
      "http://010.0.0.1/live/1.ts",
      "http://0x7f.1/live/1.ts",
      "http://2130706433/live/1.ts",
      "http://[::1]/live/1.ts",
      "http://user:pass@example.com/live/1.ts",
      "http://example.com/a/./b",
      "http://example.com/a/../b",
      "http://example.com/a/.",
      "http://example.com/a/..",
      "http://example.com/a/%2E%2E/b",
      "http://example.com/a\\b",
      "http://example.com/live?",
      "http://example.com/live#",
      "http://example.com/live?token=~abc&b=2&a=1",
      "http://example.com/live?flag&a=1=2&",
      "http://example.com/live?k=a+b&c=%2f",
      "http://example.com/path with spaces",
      "http://example.com/café/stream.ts",
      "http://xn--bcher-kva.example/stream.ts",
      "http://example.com//",
      "http://example.com///?b=2&a=1",
      "rtsp://example.invalid//",
      "rtsp://example.invalid///",
      "rtsp://example.invalid/",
      "rtsp://example.invalid",
    ];
    for (const url of nonCanonicalEdgeCases) {
      expect(isAlreadyCanonicalHttpUrl(url)).toBe(false);
      expect(canonicalizeUrl(url)).toBe(referenceCanonicalize(url));
    }

    // Non-special multi-trailing-slash URLs collapse to empty path, matching bare host
    // while keeping single-slash root distinct.
    expect(canonicalizeUrl("rtsp://example.invalid//")).toBe("rtsp://example.invalid");
    expect(canonicalizeUrl("rtsp://example.invalid/")).toBe("rtsp://example.invalid/");
    expect(canonicalizeUrl("http://example.com//")).toBe("http://example.com/");
    expect(
      Array.from(
        findDuplicateChannelIndices([
          makeResult(0, "rtsp://example.invalid//"),
          makeResult(1, "rtsp://example.invalid"),
          makeResult(2, "rtsp://example.invalid/"),
        ]),
      ).sort((a, b) => a - b),
    ).toEqual([0, 1]);
  });
});
