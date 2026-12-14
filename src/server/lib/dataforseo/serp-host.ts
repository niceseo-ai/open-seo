// Host and breadcrumb parsing for Google organic rank checks.
// DataForSEO reports some organic rows as a Google wrapper domain and puts
// the real site only in breadcrumb ("https://www.site.ca › page" or
// "www.site.ca › page"). Unwrap that token before matching the client.

const HTTP_URL = /^https?:\/\//i;
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const SCHEMELESS_HOST_PORT = /^[a-z0-9.-]+:\d+(?:[/?#]|$)/i;
const HOST_LABELS = /^[^.]+(\.[^.]+)+$/;
const GOOGLE_WRAPPER_HOST =
  /^google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;

function hasNonAscii(value: string): boolean {
  for (const char of value) {
    if (char.charCodeAt(0) > 127) return true;
  }
  return false;
}

export function normalizedHost(value: string): string {
  let host = value.trim().toLowerCase().replace(/:\d+$/, "");
  if (hasNonAscii(host)) {
    try {
      host = new URL(`https://${host}`).hostname;
    } catch {
      // Keep the trimmed host. Callers fail closed when the labels are invalid.
    }
  }
  return host.replace(/\.+$/, "").replace(/^www\./, "");
}

function isMatchableHost(host: string): boolean {
  if (!host || host.startsWith(".") || host.includes("..")) return false;
  return HOST_LABELS.test(host);
}

export function hostMatchesTarget(host: string, target: string): boolean {
  const domain = normalizedHost(host);
  const site = normalizedHost(target);
  if (!isMatchableHost(domain) || !isMatchableHost(site)) return false;
  return domain === site || domain.endsWith(`.${site}`);
}

export function isGoogleWrapperDomain(
  domain: string | null | undefined,
): boolean {
  return GOOGLE_WRAPPER_HOST.test(normalizedHost(domain ?? ""));
}

export function unwrapGoogleBreadcrumb(breadcrumb: string | null | undefined): {
  domain: string;
  url: string;
} | null {
  const token = breadcrumb?.trim().split(/\s/)[0] ?? "";
  if (!token) return null;

  const hasHttpScheme = HTTP_URL.test(token);
  // `http:example.com` parses as http://example.com. Only http:// and https://
  // count as a scheme. Any other scheme prefix is rejected, except a
  // schemeless host:port such as www.example.com:8080.
  if (!hasHttpScheme) {
    if (token.startsWith("/") || token.startsWith(".")) return null;
    if (!token.includes(".")) return null;
    if (SCHEME_PREFIX.test(token) && !SCHEMELESS_HOST_PORT.test(token)) {
      return null;
    }
  }

  const candidate = hasHttpScheme ? token : `https://${token}`;
  try {
    if (!URL.canParse(candidate)) return null;
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.replace(/\.$/, "");
    if (!HOST_LABELS.test(hostname)) return null;
    return { domain: hostname, url: hasHttpScheme ? token : candidate };
  } catch {
    return null;
  }
}

export function organicSite(item: {
  domain?: string | null;
  url?: string | null;
  breadcrumb?: string | null;
}): { domain: string | null | undefined; url: string | null | undefined } {
  if (isGoogleWrapperDomain(item.domain)) {
    const unwrapped = unwrapGoogleBreadcrumb(item.breadcrumb);
    if (unwrapped) return unwrapped;
  }
  return { domain: item.domain, url: item.url };
}
