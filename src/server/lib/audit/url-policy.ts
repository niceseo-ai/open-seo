import { AppError } from "@/server/lib/errors";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata",
  "169.254.169.254",
  "100.100.100.200",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
];

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

function normalizeHost(hostname: string): string {
  let host = hostname.toLowerCase().trim();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.includes("%")) {
    host = host.split("%", 1)[0];
  }
  if (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function isPrivateIpv4(host: string): boolean {
  const parts = normalizeHost(host)
    .split(".")
    .map((x) => Number(x));
  if (
    parts.length !== 4 ||
    parts.some((x) => !Number.isInteger(x) || x < 0 || x > 255)
  ) {
    return false;
  }

  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/** Expand an IPv6 literal to its 8 16-bit groups, or null when malformed. */
function parseIpv6Groups(value: string): number[] | null {
  let v = normalizeHost(value);
  // Dotted IPv4 tail (::ffff:10.0.0.5) becomes two hex groups.
  const dotted = v.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const o = dotted[2].split(".").map(Number);
    if (o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    v = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = v.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const groups = [
    ...head,
    ...Array<string>(Math.max(fill, 0)).fill("0"),
    ...tail,
  ];
  const parsed = groups.map((g) =>
    /^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN,
  );
  return parsed.some(Number.isNaN) ? null : parsed;
}

const groupsToIpv4 = (hi: number, lo: number) =>
  `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

/** Unparseable IPv6 is treated as private: fail safe. */
function isPrivateIpv6(host: string): boolean {
  const g = parseIpv6Groups(host);
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  if (g.slice(0, 7).every((x) => x === 0) && g7 <= 1) return true; // :: and ::1
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true; // link-local, site-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast

  const zeros5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zeros5 && (g5 === 0xffff || g5 === 0)) {
    return isPrivateIpv4(groupsToIpv4(g6, g7)); // ::ffff:a.b.c.d and ::a.b.c.d
  }
  if (
    g0 === 0x64 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    return isPrivateIpv4(groupsToIpv4(g6, g7)); // 64:ff9b::/96 NAT64
  }
  if (g0 === 0x2002) return isPrivateIpv4(groupsToIpv4(g1, g2)); // 6to4
  return false;
}

/** True for any loopback, private, CGNAT, link-local, metadata or reserved address. */
export function isBlockedIpAddress(address: string): boolean {
  return normalizeHost(address).includes(":")
    ? isPrivateIpv6(address)
    : isPrivateIpv4(address);
}

function isIpLiteral(host: string): boolean {
  const normalized = normalizeHost(host);
  return /^\d+\.\d+\.\d+\.\d+$/.test(normalized) || normalized.includes(":");
}

function isBlockedHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }

  if (isIpLiteral(host)) {
    return isBlockedIpAddress(host);
  }

  return false;
}

type DnsJsonAnswer = {
  type?: number;
  data?: string;
};

type DnsJsonResponse = {
  Status?: number;
  Answer?: DnsJsonAnswer[];
};

function isDnsJsonResponse(value: unknown): value is DnsJsonResponse {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True only for a parsed public IP. Hostnames, junk, and private or reserved
 * addresses are not proof the name is safe to fetch.
 */
function isProvenPublicAddress(address: string): boolean {
  const host = normalizeHost(address);
  if (!isIpLiteral(host)) return false;
  return !isBlockedIpAddress(host);
}

async function resolveAddressRecords(
  hostname: string,
  type: "A" | "AAAA",
): Promise<string[]> {
  const response = await fetch(
    `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${type}`,
    {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(2_500),
    },
  );

  if (!response.ok) {
    throw new Error(`DoH ${type} lookup failed: HTTP ${response.status}`);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new Error(`DoH ${type} lookup failed: malformed JSON`);
  }
  if (!isDnsJsonResponse(parsed)) {
    throw new Error(`DoH ${type} lookup failed: malformed JSON`);
  }

  // Anything other than NOERROR (0) — NXDOMAIN, SERVFAIL, REFUSED, or a
  // missing status — is not a proven public answer. NOERROR with no Answer
  // is a real empty family (an IPv4-only host's AAAA lookup).
  if (parsed.Status !== 0) {
    throw new Error(`DoH ${type} lookup failed: DNS status ${parsed.Status}`);
  }
  if (!Array.isArray(parsed.Answer)) return [];

  for (const answer of parsed.Answer) {
    if (answer.type !== 5 || typeof answer.data !== "string") continue;
    // isBlockedHost lowercases and strips one trailing dot, then applies the
    // blocked-host and private-IP checks. A blocked CNAME fails the lookup
    // even when this answer also carries a public A or AAAA record.
    if (isBlockedHost(answer.data)) {
      throw new Error(`DoH ${type} lookup failed: blocked CNAME target`);
    }
  }

  const expectedType = type === "A" ? 1 : 28;
  return parsed.Answer.filter(
    (answer): answer is Required<Pick<DnsJsonAnswer, "data" | "type">> =>
      answer.type === expectedType && typeof answer.data === "string",
  ).map((answer) => normalizeHost(answer.data));
}

/** Resolves a hostname to its A/AAAA addresses. Injectable so tests stay offline. */
type ResolveHostIps = (hostname: string) => Promise<string[]>;

/**
 * Default resolver: DNS-over-HTTPS via fetch, so it works on Cloudflare
 * Workers and Node alike (no node:dns). Both A and AAAA must answer. A
 * transport failure, abort, non-OK HTTP status, malformed JSON, blocked
 * CNAME, or any DNS status other than NOERROR fails the lookup. Only a
 * genuine NOERROR empty family counts as "no address" for that family.
 */
const resolveHostIpsViaDoh: ResolveHostIps = async (hostname) =>
  (
    await Promise.all([
      resolveAddressRecords(hostname, "A"),
      resolveAddressRecords(hostname, "AAAA"),
    ])
  ).flat();

/**
 * True unless the host is proven public: blocked when ANY resolved address is
 * non-public, and also (fail closed) when the lookup errors or returns no
 * addresses. The fetch that follows resolves the name again through the
 * runtime's own resolver, which can answer differently (split-horizon or
 * internal-only names), so "DoH could not resolve it" is never treated as safe.
 */
export async function hostnameResolvesToBlockedAddress(
  hostname: string,
  resolve: ResolveHostIps = resolveHostIpsViaDoh,
): Promise<boolean> {
  const host = normalizeHost(hostname);
  if (!host || isIpLiteral(host)) return false;

  try {
    const addresses = await resolve(host);
    // Fail closed unless every returned address is a proven public IP. An
    // empty result (no A/AAAA), a private address, or junk is not safe: the
    // fetch that follows resolves the name again on its own.
    return (
      addresses.length === 0 ||
      addresses.some((address) => !isProvenPublicAddress(address))
    );
  } catch {
    return true;
  }
}

/**
 * Fetch-time SSRF guard for crawled URLs. Returns a function that resolves to
 * true when the URL's host is safe to fetch: not a blocked name or private IP
 * literal, and (for names) resolving only to public addresses.
 *
 * No verdict is cached: every call re-resolves, so a host that flips to a
 * private address (DNS rebinding) is refused on its next fetch or redirect
 * hop instead of riding an earlier approval.
 *
 * Residual window: workerd's fetch() exposes no lookup hook or connected-IP,
 * so the runtime resolves the name again after this check. Only the runtime's
 * network policy closes that gap at connection time — workerd defaults to
 * public-only peers, but Miniflare (self-host `vite preview`) widens it to
 * private, so self-host needs a host-level egress rule as well.
 */
export function createCrawlHostGuard(
  resolve: ResolveHostIps = resolveHostIpsViaDoh,
): (url: string) => Promise<boolean> {
  return async (url) => {
    let host: string;
    try {
      host = normalizeHost(new URL(url).hostname);
    } catch {
      return false;
    }
    if (isBlockedHost(host)) return false;
    if (isIpLiteral(host)) return true;
    return !(await hostnameResolvesToBlockedAddress(host, resolve));
  };
}

const MAX_GUARDED_REDIRECTS = 5;

/**
 * fetch() whose redirects can never skip the SSRF guard. Redirects are
 * followed manually, and every hop (the first one included) must pass
 * isCrawlableUrl, `allowUrl` and a fresh DNS check BEFORE it is requested.
 * Returns null when a hop is refused or the chain is too long; network
 * errors propagate to the caller.
 */
export async function fetchWithSsrfGuard(
  url: string,
  init: RequestInit,
  opts: {
    allowUrl?: (url: string) => boolean;
    isHostAllowed?: (url: string) => Promise<boolean>;
  } = {},
): Promise<{ response: Response; url: string } | null> {
  const isHostAllowed = opts.isHostAllowed ?? createCrawlHostGuard();
  let current = url;
  for (let hop = 0; hop <= MAX_GUARDED_REDIRECTS; hop++) {
    if (
      !isCrawlableUrl(current) ||
      (opts.allowUrl && !opts.allowUrl(current)) ||
      !(await isHostAllowed(current))
    ) {
      return null;
    }
    const response = await fetch(current, { ...init, redirect: "manual" });
    const location =
      response.status >= 300 && response.status < 400
        ? response.headers.get("location")
        : null;
    if (!location) return { response, url: current };
    await response.body?.cancel();
    try {
      current = new URL(location, current).toString();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Synchronous SSRF check for URLs discovered mid-crawl (links, redirect
 * targets, sitemap entries). Blocks non-http(s) schemes, private/loopback IP
 * literals, and internal hostnames. It cannot resolve DNS: the DNS half runs
 * at fetch time through createCrawlHostGuard (see crawlPage), on every fetch.
 */
export function isCrawlableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  return !isBlockedHost(parsed.hostname);
}

export async function normalizeAndValidateStartUrl(
  input: string,
): Promise<string> {
  let raw = input.trim();
  if (!raw) throw new AppError("VALIDATION_ERROR");

  if (!raw.startsWith("http://") && !raw.startsWith("https://")) {
    raw = `https://${raw}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError("VALIDATION_ERROR");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError("VALIDATION_ERROR");
  }

  if (isBlockedHost(parsed.hostname)) {
    throw new AppError("CRAWL_TARGET_BLOCKED");
  }

  if (await hostnameResolvesToBlockedAddress(parsed.hostname)) {
    throw new AppError("CRAWL_TARGET_BLOCKED");
  }

  parsed.hash = "";
  return parsed.toString();
}

const START_URL_REDIRECT_HOPS = 5;
const START_URL_PROBE_TIMEOUT_MS = 10_000;

/**
 * Follow redirects on the audit's start URL so the audit anchors to the
 * site's real origin. Without this, auditing a domain that 301s elsewhere
 * (…net -> …com, apex -> www) dead-ends after one page: the redirect target
 * is a different origin, so the same-origin crawl policy can't follow it.
 *
 * Every hop re-runs the full start-URL validation (SSRF, blocked hosts), so
 * a redirect can't smuggle the audit somewhere the user couldn't have
 * pointed it directly. Probe failures (timeouts, HEAD rejected) fall back
 * to the last validated URL — the crawl records the real fetch result.
 */
export async function resolveStartUrlRedirects(
  startUrl: string,
): Promise<string> {
  let current = startUrl;
  for (let hop = 0; hop < START_URL_REDIRECT_HOPS; hop++) {
    let response: Response;
    try {
      response = await fetch(current, {
        method: "HEAD",
        redirect: "manual",
        headers: { "User-Agent": "OpenSEO-Audit/1.0" },
        signal: AbortSignal.timeout(START_URL_PROBE_TIMEOUT_MS),
      });
    } catch {
      return current;
    }
    if (response.status < 300 || response.status >= 400) return current;
    const location = response.headers.get("location");
    if (!location) return current;

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return current;
    }
    current = await normalizeAndValidateStartUrl(next.toString());
  }
  return current;
}
