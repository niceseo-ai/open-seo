export type OrganicSiteItem = {
  domain?: string | null;
  url?: string | null;
  breadcrumb?: string | null;
};

export function normalizedHost(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith("//")) host = `https:${host}`;
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname;
    } catch {
      return "";
    }
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  // A pasted origin can still carry :443. Leave bracketed IPv6 alone.
  if (!host.startsWith("[")) {
    const colon = host.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) {
      host = host.slice(0, colon);
    }
  }
  if (host.startsWith("www.")) {
    const rest = host.slice(4);
    if (rest.includes(".")) host = rest;
  }
  return host;
}

export function hostMatchesTarget(host: string, target: string): boolean {
  const domain = normalizedHost(host);
  const site = normalizedHost(target);
  if (!domain || !site) return false;
  return domain === site || domain.endsWith(`.${site}`);
}

function firstBreadcrumbToken(breadcrumb: string | null | undefined): string {
  return breadcrumb?.trim().split(/\s+/)[0] ?? "";
}

// Google's breadcrumb is sometimes a full URL and sometimes `www.site.ca › page`
// with no scheme. `URL.canParse` rejects the schemeless form, which used to
// leave the row as google.com and drop a real ranking.
function parseBreadcrumbUrl(token: string): { url: URL; raw: string } | null {
  if (!token || !token.includes(".")) return null;
  if (URL.canParse(token)) return { url: new URL(token), raw: token };
  const withScheme = `https://${token}`;
  if (URL.canParse(withScheme)) {
    return { url: new URL(withScheme), raw: withScheme };
  }
  return null;
}

// Since Dec 2026 DataForSEO reports organic results as domain "google.com" with
// a google.com/goto?url=<token> link; the real site is only in breadcrumb
// ("https://www.site.ca › page"), so unwrap it before matching the client.
export function organicSite(item: OrganicSiteItem): {
  domain: string | null | undefined;
  url: string | null | undefined;
} {
  if (normalizedHost(item.domain ?? "") === "google.com") {
    const parsed = parseBreadcrumbUrl(firstBreadcrumbToken(item.breadcrumb));
    if (parsed && normalizedHost(parsed.url.hostname) !== "google.com") {
      return { domain: parsed.url.hostname, url: parsed.raw };
    }
  }
  return { domain: item.domain, url: item.url };
}
