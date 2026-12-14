const CONTROL_CHAR_CLASS = `${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}`;
const CONTROL_CHARS = new RegExp(`[${CONTROL_CHAR_CLASS}]`);
const HAS_HTTP_SCHEME = /^https?:\/\//i;

/**
 * Absolute http(s) URL safe to put in an href, or null.
 * Rejects other schemes, slash-less forms (`http:example.com`, `http+evil:`),
 * embedded credentials, control characters, and anything the URL parser refuses.
 * The returned string is the parser's canonical href, never the raw input.
 */
export function getSafeExternalUrl(value: string): string | null {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) return null;
  const trimmed = value.trim();
  if (!HAS_HTTP_SCHEME.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.hostname === "") return null;
    return parsed.href;
  } catch {
    return null;
  }
}
