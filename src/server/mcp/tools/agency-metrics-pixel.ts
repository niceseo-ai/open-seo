import {
  AgencyFeedError,
  type AgencyFetch,
  fetchAgencyJsonDocument,
} from "@/server/mcp/tools/externalAgencyMetrics";

function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeOpsDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .split("?")[0];
}

export type AgencyPixelSlice = {
  status: string | null;
  events_7d: number | null;
  as_of: string | null;
  niceseo_pixel_status: string | null;
  served_fix_keys: string[];
  served_fix_paths: Record<string, string[]>;
  found: boolean;
};

/** Non-empty string entries only — the hermes export drops empty keys too. */
function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (k): k is string => typeof k === "string" && k.length > 0,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = record?.[key];
  return typeof value === "string" ? value : null;
}

function domainText(record: Record<string, unknown>): string {
  const domain = record.domain;
  if (typeof domain === "string") return domain;
  const host = record.host;
  return typeof host === "string" ? host : "";
}

function cleanFixPaths(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [path, keys] of Object.entries(value)) {
    if (!path) continue;
    const clean = cleanStringList(keys);
    if (clean.length) out[path] = clean;
  }
  return out;
}

/** Pure helper — pick pixel fields for a domain from agency-metrics JSON. */
export function pickPixelFromAgencyMetrics(
  payload: unknown,
  domain: string,
): AgencyPixelSlice {
  const want = normalizeOpsDomain(domain);
  const empty: AgencyPixelSlice = {
    status: null,
    events_7d: null,
    as_of: null,
    niceseo_pixel_status: null,
    served_fix_keys: [],
    served_fix_paths: {},
    found: false,
  };
  if (!isRecord(payload)) return empty;
  const clients = payload.clients;
  if (!Array.isArray(clients)) return empty;
  for (const row of clients) {
    if (!isRecord(row)) continue;
    const host = normalizeOpsDomain(domainText(row));
    if (!host || host !== want) continue;
    const pixel = isRecord(row.pixel) ? row.pixel : null;
    const status =
      stringField(pixel, "status") ??
      stringField(row, "niceseo_pixel_status") ??
      stringField(row, "pixel_status");
    // `0` is a real count. NaN and Infinity are not, and they break JSON later.
    const events =
      pixel && typeof pixel.events_7d === "number"
        ? finiteCount(pixel.events_7d)
        : finiteCount(row.events_7d);
    const asOf = stringField(pixel, "as_of") ?? stringField(row, "as_of");
    const servedFixKeysRaw =
      (pixel && Array.isArray(pixel.served_fix_keys)
        ? pixel.served_fix_keys
        : null) ??
      (Array.isArray(row.served_fix_keys) ? row.served_fix_keys : null);
    const servedFixKeys = cleanStringList(servedFixKeysRaw);
    const servedFixPaths = cleanFixPaths(
      isRecord(pixel?.served_fix_paths)
        ? pixel.served_fix_paths
        : row.served_fix_paths,
    );
    return {
      status,
      events_7d: events,
      as_of: asOf,
      niceseo_pixel_status: stringField(row, "niceseo_pixel_status"),
      served_fix_keys: servedFixKeys,
      served_fix_paths: servedFixPaths,
      found: true,
    };
  }
  return empty;
}

export async function fetchAgencyPixelStatus(
  domain: string,
  options?: {
    metricsUrl?: string;
    token?: string;
    fetchImpl?: AgencyFetch;
  },
): Promise<{
  configured: boolean;
  error: string | null;
  pixel: AgencyPixelSlice;
}> {
  const metricsUrl = options?.metricsUrl;
  const token = options?.token;
  if (!metricsUrl || !token) {
    return {
      configured: false,
      error:
        "pixel status not configured — set AGENCY_METRICS_URL and AGENCY_DASH_TOKEN on this deployment",
      pixel: {
        status: null,
        events_7d: null,
        as_of: null,
        niceseo_pixel_status: null,
        served_fix_keys: [],
        served_fix_paths: {},
        found: false,
      },
    };
  }

  const emptyPixel = {
    status: null,
    events_7d: null,
    as_of: null,
    niceseo_pixel_status: null,
    served_fix_keys: [],
    served_fix_paths: {},
    found: false,
  };
  try {
    const payload = await fetchAgencyJsonDocument(metricsUrl, token, {
      fetchImpl: options?.fetchImpl,
      userAgent: "OpenSEO-SAM/1.0 (+niceseo-ops-status)",
    });
    return {
      configured: true,
      error: null,
      pixel: pickPixelFromAgencyMetrics(payload, domain),
    };
  } catch (error) {
    const reason =
      error instanceof AgencyFeedError ? error.reason : "unreadable";
    const message =
      reason === "invalid_config"
        ? "pixel status unavailable: agency feed configuration is invalid"
        : reason === "request_failed"
          ? "pixel status unavailable: agency feed request failed"
          : "pixel status unavailable: agency feed timed out or could not be read";
    return {
      configured: true,
      error: message,
      pixel: emptyPixel,
    };
  }
}
