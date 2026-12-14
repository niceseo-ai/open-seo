/**
 * URL normalization and utility functions for the site audit crawler.
 */

/**
 * Normalize a URL for deduplication:
 * - Resolve relative URLs against a base
 * - Strip fragments (#...) and userinfo (so passwords never become crawl keys)
 * - Sort query parameters
 * - Lowercase the hostname and drop a trailing DNS root dot
 * - Preserve trailing slashes. A trailing slash is the canonical form on most
 *   CMS platforms (WordPress etc.), which 301-redirect the non-slash version to
 *   it. Stripping it here would rewrite the canonical URL into its own redirect
 *   source, so the crawler would follow /path -> /path/ and strip back to /path
 *   forever — a 508 loop. Keeping /path and /path/ distinct lets the redirect
 *   resolve normally.
 */
export function normalizeUrl(url: string, base?: string): string | null {
  try {
    const parsed = new URL(url, base);

    // Only crawl HTTP(S)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }

    // Strip fragment and any userinfo so a link cannot keep a password in the
    // crawl key or be stored as a different page from the public URL.
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";

    // Sort query params for consistent dedup
    parsed.searchParams.sort();

    // Lowercase the hostname and drop a trailing DNS root dot. `example.com.`
    // is the same host as `example.com`; keeping the dot split one page into two.
    // An all-dot host (`https://./a`, `https://../a`) strips to empty. Assigning
    // that empty string is a no-op in the URL parser, so reject it here.
    const host = hostnameIdentity(parsed.hostname);
    if (!host) return null;
    parsed.hostname = host;

    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * A canonical key for URL equality checks that should survive the common
 * redirect patterns a site uses to reach its canonical form:
 *   - trailing-slash redirects   (/services -> /services/)
 *   - www <-> non-www            (www.example.com -> example.com)
 *   - http -> https upgrades
 *
 * Forces https, drops a leading "www." and a trailing DNS root dot, lowercases
 * the hostname, sorts query params, strips userinfo, and strips the fragment.
 * An http URL explicitly on port 443 is left as http, because forcing https
 * would drop that port (443 is https's default) and collide with the real
 * https site. Trailing slashes are intentionally left
 * intact so two genuinely different paths never collapse together; this key is
 * only for "is this effectively the same page as the start URL" comparisons
 * (e.g. picking the homepage for the Lighthouse sample), not for crawl dedup.
 */
export function canonicalUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    // WHATWG drops port 443 once the scheme is https, so an http URL that was
    // explicitly on 443 cannot be rewritten to https without becoming the
    // default https origin. Leave that one scheme alone. Every other http URL
    // still upgrades, which is what makes http:// and https:// the same key.
    if (!(parsed.protocol === "http:" && parsed.port === "443")) {
      parsed.protocol = "https:";
    }
    parsed.hostname = hostnameIdentity(parsed.hostname).replace(/^www\./, "");
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";
    parsed.searchParams.sort();
    return parsed.toString();
  } catch {
    return url.toLowerCase();
  }
}

/** Lowercase a hostname and drop a trailing DNS root dot (`example.com.`). */
function hostnameIdentity(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function getEffectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port;
  return parsed.protocol === "https:" ? "443" : "80";
}

function areEquivalentHostnames(a: string, b: string): boolean {
  const hostA = hostnameIdentity(a);
  const hostB = hostnameIdentity(b);
  // All-dot hosts strip to empty and must not compare equal to each other.
  if (!hostA || !hostB) return false;
  if (hostA === hostB) return true;
  return hostA === `www.${hostB}` || hostB === `www.${hostA}`;
}

/**
 * Check if a URL belongs to the same crawl boundary as the crawl target.
 *
 * Rules:
 * - Hostname must match exactly.
 * - Same protocol/port is always allowed.
 * - http -> https upgrade on default ports is allowed.
 */
export function isSameOrigin(url: string, origin: string): boolean {
  try {
    const parsedUrl = new URL(url);
    const parsedOrigin = new URL(origin);

    if (!areEquivalentHostnames(parsedUrl.hostname, parsedOrigin.hostname)) {
      return false;
    }

    const originProtocol = parsedOrigin.protocol.toLowerCase();
    const urlProtocol = parsedUrl.protocol.toLowerCase();

    const originPort = getEffectivePort(parsedOrigin);
    const urlPort = getEffectivePort(parsedUrl);

    if (originProtocol === urlProtocol) {
      return originPort === urlPort;
    }

    const isHttpToHttpsUpgrade =
      originProtocol === "http:" &&
      urlProtocol === "https:" &&
      originPort === "80" &&
      urlPort === "443";

    return isHttpToHttpsUpgrade;
  } catch {
    return false;
  }
}

/**
 * Detect a URL template pattern by replacing path segments that look like
 * dynamic values (IDs, slugs, dates) with `:param`.
 *
 * Examples:
 *   /blog/my-great-post      → /blog/:slug
 *   /products/12345           → /products/:id
 *   /users/john-doe/settings  → /users/:slug/settings
 */
export function detectUrlTemplate(pathname: string): string {
  const segments = pathname.split("/").filter(Boolean);

  const normalized = segments.map((segment) => {
    // Pure numeric IDs
    if (/^\d+$/.test(segment)) return ":id";
    // UUIDs
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        segment,
      )
    )
      return ":uuid";
    // Date-like segments (2024-01-15)
    if (/^\d{4}-\d{2}-\d{2}$/.test(segment)) return ":date";
    // Slug-like: contains hyphens and is more than 2 segments (to avoid short
    // path parts like "my-account" that are likely fixed routes)
    if (segment.includes("-") && segment.split("-").length > 2) return ":slug";

    return segment;
  });

  return "/" + normalized.join("/");
}

/**
 * Extract the origin (protocol + hostname + port) from a URL string.
 *
 * The hostname is normalized the same way as `normalizeUrl` (lowercase, no
 * trailing DNS root dot). `robots-parser` keys rules off this origin; a
 * leftover dot (`https://example.com.`) would not match the crawled host
 * (`https://example.com`) and every Disallow would be skipped.
 * An all-dot host strips to empty. The URL parser ignores that assignment,
 * so this throws the same way an invalid URL does.
 */
export function getOrigin(url: string): string {
  const parsed = new URL(url);
  const host = hostnameIdentity(parsed.hostname);
  if (!host) {
    throw new TypeError("Invalid URL");
  }
  parsed.hostname = host;
  return parsed.origin;
}
