import { getAuth } from "@/lib/auth";
import { GSC_OAUTH_PROVIDER_ID, type GscSearchScope } from "@/shared/gsc";
import { GscApiError, GscTokenError } from "./gscErrors";

export { GscApiError, GscTokenError } from "./gscErrors";

const GSC_API_BASE = "https://www.googleapis.com/webmasters/v3";
const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
/** A hung Google endpoint must not stall MCP tools, score exports or crons. */
const GSC_REQUEST_TIMEOUT_MS = 30_000;
/** Error pages are only used for a short message. Don't buffer the rest. */
const MAX_ERROR_BODY_BYTES = 8_000;

/** A GSC REST call returned a non-2xx status. `status` drives user-facing messaging. */
export type GscSite = {
  siteUrl: string;
  permissionLevel: string;
  platformProperty?: { platform?: string; handle?: string };
};

export type GscSearchAnalyticsRow = {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  /** Omitted by Google for `discover`, `googleNews`, and `scope: "generativeAi"`. */
  position?: number;
};

export type GscDimensionFilter = {
  dimension: string;
  operator: string;
  expression: string;
};

export type GscSearchAnalyticsRequest = {
  startDate: string;
  endDate: string;
  dimensions?: string[];
  dimensionFilterGroups?: Array<{
    groupType: "and" | "or";
    filters: GscDimensionFilter[];
  }>;
  rowLimit?: number;
  startRow?: number;
  type?: string;
  scope?: GscSearchScope;
  dataState?: string;
  aggregationType?: string;
};

/** Subset of the URL Inspection API `inspectionResult` we surface. The wire
 *  shape is richer; extra fields are ignored. */
export type UrlInspectionResult = {
  indexStatusResult?: {
    verdict?: string;
    coverageState?: string;
    robotsTxtState?: string;
    indexingState?: string;
    lastCrawlTime?: string;
    pageFetchState?: string;
    googleCanonical?: string;
    userCanonical?: string;
    crawledAs?: string;
    sitemap?: string[];
    referringUrls?: string[];
  };
  mobileUsabilityResult?: { verdict?: string };
  richResultsResult?: { verdict?: string };
  inspectionResultLink?: string;
};

function messageForStatus(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return "Search Console denied access to this property (no verified permission, or the connection was revoked).";
  }
  if (status === 429) {
    return "Search Console rate limit reached. Retry shortly.";
  }
  if (status === 404) {
    return "Search Console property not found. It may have been removed in Search Console.";
  }
  return `Search Console API error (${status}): ${body.slice(0, 300)}`;
}

/** Read at most maxBytes, then cancel. Copies each chunk before the next read. */
async function readLimitedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const room = maxBytes - total;
      const piece = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(piece.slice());
      total += piece.byteLength;
      if (piece.byteLength < value.byteLength) break;
    }
    // A body that lands exactly on the cap can still have unread bytes.
    // A late cancel error must not discard the prefix already captured.
    if (total >= maxBytes) await reader.cancel().catch(() => undefined);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // cancel() can release the lock before we get here.
    }
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/** Free Google Search Console client. Unlike the DataForSEO client it does NOT
 *  meter credits — GSC is first-party data with no per-call cost. Access tokens
 *  are minted (and auto-refreshed) by Better Auth from the connector's stored
 *  google-search-console grant. */
export function createGscClient(opts: {
  userId: string;
  gscAccountId?: string;
}) {
  async function getToken(): Promise<string> {
    let result: { accessToken?: string } | undefined;
    try {
      // Headerless call: getAccessToken trusts body.userId when no request
      // session is present, and auto-refreshes via the genericOAuth provider.
      // Works in every auth mode — self-hosted builds the same Better Auth
      // instance once BETTER_AUTH_SECRET is set.
      result = await getAuth().api.getAccessToken({
        body: {
          providerId: GSC_OAUTH_PROVIDER_ID,
          userId: opts.userId,
          ...(opts.gscAccountId ? { accountId: opts.gscAccountId } : {}),
        },
      });
    } catch (error) {
      throw new GscTokenError(
        "Could not mint a Search Console access token (grant revoked or expired).",
        error,
      );
    }
    if (!result?.accessToken) {
      throw new GscTokenError(
        "Search Console returned no access token (grant revoked or expired).",
      );
    }
    return result.accessToken;
  }

  async function request<T>(
    url: string,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const token = await getToken();
    const hasBody = init?.body !== undefined;
    // The body read stays inside the try: the timeout signal also aborts a
    // body that stalls after prompt headers, and that must map the same way.
    try {
      const response = await fetch(url, {
        method: init?.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
        },
        body: hasBody ? JSON.stringify(init?.body) : undefined,
        signal: AbortSignal.timeout(GSC_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        // Swallow only a non-timeout read failure: a timed-out error body
        // must reach the catch below and map to status 0, not to this status.
        let body = "";
        try {
          body = await readLimitedText(response, MAX_ERROR_BODY_BYTES);
        } catch (error: unknown) {
          const name = error instanceof Error ? error.name : "";
          if (name === "TimeoutError" || name === "AbortError") throw error;
          body = "";
        }
        throw new GscApiError(
          response.status,
          messageForStatus(response.status, body),
          body,
        );
      }
      return (await response.json()) as T;
    } catch (error) {
      // Status 0 = no HTTP response (same convention as the GA4 clients).
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new GscApiError(
          0,
          "Search Console did not respond in time. Retry shortly.",
        );
      }
      throw error;
    }
  }

  return {
    async getUserInfoEmail(): Promise<string | null> {
      const data = await request<{ email?: unknown }>(GOOGLE_USERINFO_URL);
      return typeof data.email === "string" ? data.email : null;
    },

    /** Webmasters API `sites.list` — the verified properties on the grant. */
    async listSites(): Promise<GscSite[]> {
      const data = await request<{ siteEntry?: GscSite[] }>(
        `${GSC_API_BASE}/sites`,
      );
      return (data.siteEntry ?? []).map(
        ({ siteUrl, permissionLevel, platformProperty }) => ({
          siteUrl,
          permissionLevel,
          ...(platformProperty && {
            platformProperty: {
              platform:
                typeof platformProperty.platform === "string"
                  ? platformProperty.platform
                  : undefined,
              handle:
                typeof platformProperty.handle === "string"
                  ? platformProperty.handle
                  : undefined,
            },
          }),
        }),
      );
    },

    /** Webmasters API `searchAnalytics.query`. siteUrl is used verbatim. */
    async querySearchAnalytics(
      siteUrl: string,
      body: GscSearchAnalyticsRequest,
    ): Promise<GscSearchAnalyticsRow[]> {
      const data = await request<{ rows?: GscSearchAnalyticsRow[] }>(
        `${GSC_API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
        { method: "POST", body },
      );
      return data.rows ?? [];
    },

    /** URL Inspection API `urlInspection.index.inspect`. This lives on a
     *  different host than the Webmasters v3 base, so the full URL is passed to
     *  the request helper. Same `webmasters.readonly` scope. */
    async inspectUrl(
      siteUrl: string,
      inspectionUrl: string,
      languageCode?: string,
    ): Promise<UrlInspectionResult | null> {
      const data = await request<{ inspectionResult?: UrlInspectionResult }>(
        "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
        {
          method: "POST",
          body: {
            siteUrl,
            inspectionUrl,
            ...(languageCode ? { languageCode } : {}),
          },
        },
      );
      return data.inspectionResult ?? null;
    },
  };
}
