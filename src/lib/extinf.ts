function findUnquotedComma(text: string): number {
  let quote = 0;
  let escaped = false;
  const len = text.length;

  for (let index = 0; index < len; index += 1) {
    const code = text.charCodeAt(index);

    if (quote !== 0) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (code === 92 /* '\\' */) {
        escaped = true;
        continue;
      }
      if (code === quote) {
        quote = 0;
      }
      continue;
    }

    if (code === 34 /* '"' */ || code === 39 /* "'" */) {
      quote = code;
      continue;
    }

    if (code === 44 /* ',' */) {
      return index;
    }
  }

  return -1;
}

/** Excludes the channel title, respecting quoted commas and escaped quotes. */
export function getExtinfHeader(extinfLine: string): string {
  const end = findUnquotedComma(extinfLine);
  return end < 0 ? extinfLine : extinfLine.slice(0, end);
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

const ATTRIBUTE_REGEX_CACHE_LIMIT = 256;
const attributeRegexCache = new Map<string, RegExp>();

function getExtinfAttributePattern(attribute: string): RegExp {
  let pattern = attributeRegexCache.get(attribute);
  if (!pattern) {
    const escapedAttribute = attribute.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    pattern = new RegExp(
      `\\b${escapedAttribute}=(?:"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"|'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'|([^\\s]+))`,
      "i",
    );
    if (attributeRegexCache.size >= ATTRIBUTE_REGEX_CACHE_LIMIT) {
      const oldest = attributeRegexCache.keys().next().value;
      if (oldest !== undefined) attributeRegexCache.delete(oldest);
    }
    attributeRegexCache.set(attribute, pattern);
  }
  return pattern;
}

export function getExtinfAttribute(extinfLine: string, attribute: string): string | null {
  if (!extinfLine.startsWith("#EXTINF")) return null;

  // Fast exact-case path for standard lowercase double-quoted attributes
  // appearing before any comma (avoids unquoted-comma scan, header slice, and regex).
  const eqNeedle = `${attribute}=`;
  const idx = extinfLine.indexOf(eqNeedle, 7);
  if (
    idx !== -1 &&
    extinfLine.charCodeAt(idx + eqNeedle.length) === 34 /* '"' */ &&
    !isWordCharCode(extinfLine.charCodeAt(idx - 1)) &&
    extinfLine.lastIndexOf(",", idx) === -1 &&
    attribute === attribute.toLowerCase()
  ) {
    let inDoubleQuote = false;
    let safeFastPath = true;
    for (let i = 7; i < idx; i += 1) {
      const code = extinfLine.charCodeAt(i);
      if (code === 34 /* '"' */) {
        inDoubleQuote = !inDoubleQuote;
      } else if (code === 92 /* '\\' */ || code === 39 /* "'" */) {
        safeFastPath = false;
        break;
      } else if (!inDoubleQuote && code >= 65 && code <= 90) {
        safeFastPath = false;
        break;
      }
    }
    if (safeFastPath && !inDoubleQuote) {
      const valStart = idx + eqNeedle.length + 1;
      const closeQuote = extinfLine.indexOf('"', valStart);
      if (closeQuote !== -1) {
        const backslash = extinfLine.indexOf("\\", valStart);
        if (backslash === -1 || backslash > closeQuote) {
          const trimmed = extinfLine.slice(valStart, closeQuote).trim();
          return trimmed.length > 0 ? trimmed : null;
        }
      }
    }
  }

  const header = getExtinfHeader(extinfLine);
  const match = getExtinfAttributePattern(attribute).exec(header);
  if (!match) return null;

  const raw = match[1] ?? match[2] ?? match[3] ?? "";
  const unescaped = raw.includes("\\") ? raw.replace(/\\(["'])/g, "$1") : raw;
  const value = unescaped.trim();
  return value.length > 0 ? value : null;
}

const LOGO_URL_CACHE_LIMIT = 4096;
const normalizedLogoUrlCache = new Map<string, string | null>();

export function normalizeTvgLogoUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;

  const cached = normalizedLogoUrlCache.get(raw);
  if (cached !== undefined) {
    return cached;
  }

  let result: string | null = null;
  const candidate = raw.trim();
  if (candidate.startsWith("//")) {
    result = `https:${candidate}`;
  } else {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        result = parsed.toString();
      }
    } catch {
      result = null;
    }
  }

  if (normalizedLogoUrlCache.size >= LOGO_URL_CACHE_LIMIT) {
    const oldest = normalizedLogoUrlCache.keys().next().value;
    if (oldest !== undefined) normalizedLogoUrlCache.delete(oldest);
  }
  normalizedLogoUrlCache.set(raw, result);
  return result;
}

export function extractTvgLogoUrl(extinfLine: string): string | null {
  return normalizeTvgLogoUrl(getExtinfAttribute(extinfLine, "tvg-logo"));
}
