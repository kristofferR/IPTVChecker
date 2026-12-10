export interface DuplicateChannelCandidate {
  index: number;
  url: string;
}

/** RFC 3986 unreserved characters: A-Z, a-z, 0-9, '-', '.', '_', '~'. */
const UNRESERVED_ASCII = new Uint8Array(128);
/**
 * Strict allowlist of ASCII path characters that WHATWG URL never percent-encodes
 * or rewrites in special (http/https) URLs: unreserved + safe sub-delims + '/' + ':' + '@'.
 */
const CANONICAL_PATH_ASCII = new Uint8Array(128);
/**
 * Characters left verbatim by WHATWG `application/x-www-form-urlencoded`
 * serialization: A-Z, a-z, 0-9, '-', '.', '_', '*' (note: '~' is percent-encoded).
 */
const FORM_URLENCODED_SAFE_ASCII = new Uint8Array(128);
/** ASCII hex digit value (0..15), or -1 if not hex. */
const HEX_VALUE = new Int8Array(128).fill(-1);
const HEX_UPPER = "0123456789ABCDEF";

for (let c = 48; c <= 57; c += 1) {
  UNRESERVED_ASCII[c] = 1;
  CANONICAL_PATH_ASCII[c] = 1;
  FORM_URLENCODED_SAFE_ASCII[c] = 1;
  HEX_VALUE[c] = c - 48;
}
for (let c = 65; c <= 90; c += 1) {
  UNRESERVED_ASCII[c] = 1;
  CANONICAL_PATH_ASCII[c] = 1;
  FORM_URLENCODED_SAFE_ASCII[c] = 1;
  if (c <= 70) HEX_VALUE[c] = c - 55;
}
for (let c = 97; c <= 122; c += 1) {
  UNRESERVED_ASCII[c] = 1;
  CANONICAL_PATH_ASCII[c] = 1;
  FORM_URLENCODED_SAFE_ASCII[c] = 1;
  if (c <= 102) HEX_VALUE[c] = c - 87;
}
for (const ch of "-._~") {
  const code = ch.charCodeAt(0);
  UNRESERVED_ASCII[code] = 1;
  CANONICAL_PATH_ASCII[code] = 1;
  if (code !== 126) FORM_URLENCODED_SAFE_ASCII[code] = 1;
}
FORM_URLENCODED_SAFE_ASCII[42] = 1; // '*'
for (const ch of "/:@!$&'()*+,;=") {
  CANONICAL_PATH_ASCII[ch.charCodeAt(0)] = 1;
}

function decodeUnreservedPercentEncoding(value: string): string {
  const firstPct = value.indexOf("%");
  if (firstPct === -1) return value;

  const len = value.length;
  let out = "";
  let sliceStart = 0;
  let changed = false;

  for (let i = firstPct; i + 2 < len; ) {
    if (value.charCodeAt(i) !== 37) {
      i += 1;
      continue;
    }
    const hiCode = value.charCodeAt(i + 1);
    const loCode = value.charCodeAt(i + 2);
    const hi = hiCode < 128 ? HEX_VALUE[hiCode] : -1;
    const lo = loCode < 128 ? HEX_VALUE[loCode] : -1;
    if (hi === -1 || lo === -1) {
      i += 1;
      continue;
    }

    const codePoint = (hi << 4) | lo;
    if (codePoint < 128 && UNRESERVED_ASCII[codePoint] === 1) {
      out += value.slice(sliceStart, i);
      out += String.fromCharCode(codePoint);
      sliceStart = i + 3;
      changed = true;
    } else if ((hiCode >= 97 && hiCode <= 102) || (loCode >= 97 && loCode <= 102)) {
      out += value.slice(sliceStart, i);
      out += `%${HEX_UPPER[hi]}${HEX_UPPER[lo]}`;
      sliceStart = i + 3;
      changed = true;
    }
    i += 3;
  }

  if (!changed) return value;
  return sliceStart < len ? out + value.slice(sliceStart) : out;
}

function normalizePathname(pathname: string): string {
  let withoutTrailingSlash = pathname;
  if (pathname.length > 1 && pathname.charCodeAt(pathname.length - 1) === 47) {
    let end = pathname.length - 1;
    while (end > 0 && pathname.charCodeAt(end - 1) === 47) {
      end -= 1;
    }
    withoutTrailingSlash = pathname.slice(0, end);
  }
  return decodeUnreservedPercentEncoding(withoutTrailingSlash);
}

function normalizeQuery(searchParams: URLSearchParams): string {
  const entries: Array<{ key: string; value: string }> = [];
  let alreadySorted = true;
  let prevKey = "";
  let prevValue = "";

  for (const [rawKey, rawValue] of searchParams) {
    const key = decodeUnreservedPercentEncoding(rawKey);
    const value = decodeUnreservedPercentEncoding(rawValue);
    if (alreadySorted && entries.length > 0) {
      if (key < prevKey || (key === prevKey && value < prevValue)) {
        alreadySorted = false;
      }
    }
    prevKey = key;
    prevValue = value;
    entries.push({ key, value });
  }

  if (entries.length === 0) return "";

  if (!alreadySorted) {
    entries.sort((a, b) => {
      if (a.key !== b.key) {
        return a.key < b.key ? -1 : 1;
      }
      if (a.value === b.value) {
        return 0;
      }
      return a.value < b.value ? -1 : 1;
    });
  }

  const normalized = new URLSearchParams();
  for (let i = 0; i < entries.length; i += 1) {
    normalized.append(entries[i].key, entries[i].value);
  }
  return normalized.toString();
}

/**
 * Strict fast check that guarantees `canonicalizeUrlSlow(trimmed) === trimmed`
 * with 100% WHATWG URL parity. Rejects any non-canonical or ambiguous shape
 * (uppercase scheme/host, IPv4/numeric last label, punycode `xn--`, default or
 * leading-zero ports, userinfo `@`, IPv6 `[...]`, empty path, trailing `/` on
 * non-root, dot-segments `/./`/`/../`, `%`, `?`, `#`, `\`, spaces, non-ASCII).
 */
export function isAlreadyCanonicalHttpUrl(trimmed: string): boolean {
  const len = trimmed.length;
  let schemeEnd: number;
  let isHttps: boolean;
  if (trimmed.startsWith("http://")) {
    schemeEnd = 7;
    isHttps = false;
  } else if (trimmed.startsWith("https://")) {
    schemeEnd = 8;
    isHttps = true;
  } else {
    return false;
  }

  const pathStart = trimmed.indexOf("/", schemeEnd);
  if (pathStart === -1 || pathStart === schemeEnd) {
    return false;
  }

  // Authority: lowercase ASCII host with optional valid non-default port.
  let portSep = -1;
  for (let i = schemeEnd; i < pathStart; i += 1) {
    if (trimmed.charCodeAt(i) === 58) {
      portSep = i;
      break;
    }
  }

  const hostEnd = portSep === -1 ? pathStart : portSep;
  if (hostEnd === schemeEnd) return false;
  if (trimmed.charCodeAt(schemeEnd) === 46 || trimmed.charCodeAt(hostEnd - 1) === 46) {
    return false;
  }

  let lastLabelStart = schemeEnd;
  for (let i = schemeEnd; i < hostEnd; i += 1) {
    const c = trimmed.charCodeAt(i);
    if (c === 46) {
      if (i === lastLabelStart) return false; // consecutive ".."
      lastLabelStart = i + 1;
    } else if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45) {
      if (
        i === lastLabelStart &&
        c === 120 &&
        i + 3 < hostEnd &&
        trimmed.charCodeAt(i + 1) === 110 &&
        trimmed.charCodeAt(i + 2) === 45 &&
        trimmed.charCodeAt(i + 3) === 45
      ) {
        return false; // defer punycode validation to WHATWG URL
      }
    } else {
      return false;
    }
  }

  // Last label must start with a-z so WHATWG IPv4 / numeric-host parsing never triggers.
  const lastLabelFirst = trimmed.charCodeAt(lastLabelStart);
  if (lastLabelFirst < 97 || lastLabelFirst > 122) {
    return false;
  }

  if (portSep !== -1) {
    const portStart = portSep + 1;
    if (portStart >= pathStart) return false;
    if (trimmed.charCodeAt(portStart) === 48) return false; // leading zero or :0
    let portNum = 0;
    for (let i = portStart; i < pathStart; i += 1) {
      const c = trimmed.charCodeAt(i);
      if (c < 48 || c > 57) return false;
      portNum = portNum * 10 + (c - 48);
      if (portNum > 65535) return false;
    }
    if ((!isHttps && portNum === 80) || (isHttps && portNum === 443)) {
      return false;
    }
  }

  // Path: must not have trailing slash unless root "/", no dot-segments,
  // and every byte in the strict WHATWG-unchanged ASCII allowlist.
  if (len - pathStart > 1 && trimmed.charCodeAt(len - 1) === 47) {
    return false;
  }

  for (let i = pathStart; i < len; i += 1) {
    const c = trimmed.charCodeAt(i);
    if (c >= 128 || CANONICAL_PATH_ASCII[c] === 0) {
      return false;
    }
    if (c === 47 && i + 1 < len && trimmed.charCodeAt(i + 1) === 46) {
      if (i + 2 === len) return false; // ends with "/."
      const c2 = trimmed.charCodeAt(i + 2);
      if (c2 === 47) return false; // contains "/./"
      if (c2 === 46 && (i + 3 === len || trimmed.charCodeAt(i + 3) === 47)) {
        return false; // ends with "/.." or contains "/../"
      }
    }
  }

  return true;
}

/**
 * Fast query normalizer for simple ASCII `k=v&...` queries whose keys and
 * values contain only verbatim `application/x-www-form-urlencoded` bytes
 * (no `%`, `+`, `~`, non-ASCII, empty segments, or bare keys without `=`).
 * Returns null to defer any complex query to `URLSearchParams`.
 */
function tryNormalizeSimpleQuery(search: string): string | null {
  const len = search.length;
  if (len <= 1) return "";

  const keys: string[] = [];
  const vals: string[] = [];
  const pairs: string[] = [];
  let alreadySorted = true;
  let start = 1; // skip leading '?'

  while (start < len) {
    let eq = -1;
    let end = start;
    while (end < len) {
      const c = search.charCodeAt(end);
      if (c === 38 /* '&' */) break;
      if (c === 61 /* '=' */) {
        if (eq === -1) eq = end;
        else return null; // multiple '=' -> defer to URLSearchParams
      } else if (c >= 128 || FORM_URLENCODED_SAFE_ASCII[c] === 0) {
        return null;
      }
      end += 1;
    }
    if (eq === -1 || end === start) return null; // bare key or empty '&' segment

    const key = search.slice(start, eq);
    const val = search.slice(eq + 1, end);
    const count = keys.length;
    if (alreadySorted && count > 0) {
      const prevKey = keys[count - 1];
      if (key < prevKey || (key === prevKey && val < vals[count - 1])) {
        alreadySorted = false;
      }
    }
    keys.push(key);
    vals.push(val);
    pairs.push(search.slice(start, end));
    if (end === len) break;
    start = end + 1;
    if (start === len) return null; // trailing '&'
  }

  if (alreadySorted) {
    return search.slice(1);
  }

  const count = keys.length;
  if (count === 2) {
    return `${pairs[1]}&${pairs[0]}`;
  }
  const order = new Array<number>(count);
  for (let i = 0; i < count; i += 1) order[i] = i;
  order.sort((a, b) => {
    if (keys[a] !== keys[b]) return keys[a] < keys[b] ? -1 : 1;
    if (vals[a] === vals[b]) return 0;
    return vals[a] < vals[b] ? -1 : 1;
  });
  let out = pairs[order[0]];
  for (let i = 1; i < count; i += 1) {
    out += `&${pairs[order[i]]}`;
  }
  return out;
}

export function canonicalizeUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";

  if (isAlreadyCanonicalHttpUrl(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const nextPathname = normalizePathname(parsed.pathname);
    let normalizedQuery = "";
    if (parsed.search.length > 0) {
      const simple = tryNormalizeSimpleQuery(parsed.search);
      normalizedQuery = simple !== null ? simple : normalizeQuery(parsed.searchParams);
    }

    // Fast serialization for http(s) URLs without credentials or newly decoded
    // dot-segments: avoids 4 native URL setter calls and re-parsing.
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username.length === 0 &&
      parsed.password.length === 0 &&
      (nextPathname === parsed.pathname || !nextPathname.includes("/."))
    ) {
      // WHATWG URL normalizes an empty pathname on special http(s) URLs to "/".
      const effectivePath = nextPathname.length > 0 ? nextPathname : "/";
      return normalizedQuery.length > 0
        ? `${parsed.origin}${effectivePath}?${normalizedQuery}`
        : `${parsed.origin}${effectivePath}`;
    }

    if (parsed.hash.length > 0 || trimmed.includes("#")) {
      parsed.hash = "";
    }
    if (
      (parsed.protocol === "http:" && parsed.port === "80") ||
      (parsed.protocol === "https:" && parsed.port === "443")
    ) {
      parsed.port = "";
    }
    if (nextPathname !== parsed.pathname) {
      parsed.pathname = nextPathname;
    }
    if (parsed.search.length > 0) {
      const nextSearch = normalizedQuery.length > 0 ? `?${normalizedQuery}` : "";
      if (nextSearch !== parsed.search) {
        parsed.search = nextSearch;
      }
    } else if (trimmed.includes("?")) {
      // Clear bare trailing "?" (e.g. "http://example.com/live?").
      parsed.search = "";
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function findDuplicateChannelIndices(
  results: Iterable<DuplicateChannelCandidate>,
): Set<number> {
  const firstByUrl = new Map<string, number>();
  const duplicates = new Set<number>();

  for (const result of results) {
    const key = canonicalizeUrl(result.url);
    if (!key) continue;

    const first = firstByUrl.get(key);
    if (first == null) {
      firstByUrl.set(key, result.index);
      continue;
    }

    duplicates.add(first);
    duplicates.add(result.index);
  }

  return duplicates;
}

const CHUNK_YIELD_BUDGET_MS = 8;

export async function findDuplicateChannelIndicesChunked(
  results: ReadonlyArray<DuplicateChannelCandidate>,
  options: {
    batchSize?: number;
    shouldCancel?: () => boolean;
  } = {},
): Promise<Set<number> | null> {
  const batchSize = Math.max(250, options.batchSize ?? 2_000);
  const shouldCancel = options.shouldCancel ?? (() => false);
  const firstByUrl = new Map<string, number>();
  const duplicates = new Set<number>();
  let sliceStartedAt = performance.now();

  for (let start = 0; start < results.length; start += batchSize) {
    if (shouldCancel()) {
      return null;
    }

    const end = Math.min(results.length, start + batchSize);
    for (let index = start; index < end; index += 1) {
      const result = results[index];
      const key = canonicalizeUrl(result.url);
      if (!key) continue;

      const first = firstByUrl.get(key);
      if (first == null) {
        firstByUrl.set(key, result.index);
        continue;
      }

      duplicates.add(first);
      duplicates.add(result.index);
    }

    if (end < results.length && performance.now() - sliceStartedAt >= CHUNK_YIELD_BUDGET_MS) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      sliceStartedAt = performance.now();
    }
  }

  return duplicates;
}
