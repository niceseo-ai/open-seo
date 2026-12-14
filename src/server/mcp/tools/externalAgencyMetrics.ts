import { getOptionalEnvValue } from "@/server/lib/runtime-env";

const MAX_FEED_BYTES = 8 * 1024 * 1024;

export type AgencyFeedFailure =
  | "invalid_config"
  | "request_failed"
  | "unreadable";

export type AgencyFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export class AgencyFeedError extends Error {
  readonly reason: AgencyFeedFailure;

  constructor(reason: AgencyFeedFailure) {
    super(reason);
    this.name = "AgencyFeedError";
    this.reason = reason;
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (
    !response.body ||
    (Number.isFinite(declared) && declared > MAX_FEED_BYTES)
  ) {
    await response.body?.cancel();
    throw new Error("Invalid feed size");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_FEED_BYTES) {
        await reader.cancel();
        throw new Error("Feed exceeds size limit");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

/**
 * HTTPS GET of the agency metrics document. Redirects are not followed.
 * Failures throw AgencyFeedError and never include the URL, token, or body.
 */
export async function fetchAgencyJsonDocument(
  metricsUrl: string,
  token: string,
  options?: { fetchImpl?: AgencyFetch; userAgent?: string },
): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(metricsUrl);
  } catch {
    throw new AgencyFeedError("invalid_config");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new AgencyFeedError("invalid_config");
  }
  // The agency board rejects any request carrying ?t= or ?token=; the token
  // goes in the header only.
  url.searchParams.delete("t");
  url.searchParams.delete("token");
  let response: Response;
  try {
    response = await (options?.fetchImpl ?? fetch)(url.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent":
          options?.userAgent ?? "OpenSEO-SAM/1.0 (+stored-observations)",
      },
    });
  } catch {
    throw new AgencyFeedError("unreadable");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AgencyFeedError("request_failed");
  }
  try {
    return await readBoundedJson(response);
  } catch {
    throw new AgencyFeedError("unreadable");
  }
}

function host(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const value = input
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)
    ? value
    : null;
}

function emptyObservations(error: string) {
  return { rank: null, ai: null, error };
}

function feedFailureMessage(error: unknown): string {
  if (error instanceof AgencyFeedError) {
    if (error.reason === "invalid_config") {
      return "External observations unavailable: invalid feed configuration.";
    }
    if (error.reason === "request_failed") {
      return "External observations unavailable: agency feed request failed.";
    }
  }
  return "External observations unavailable: agency feed timed out or could not be read.";
}

/** Read only the authorized project's row from the existing internal agency feed. */
export async function fetchExternalAgencyMetrics(
  domain: string | null,
  options?: {
    metricsUrl?: string;
    token?: string;
    fetchImpl?: AgencyFetch;
  },
): Promise<{ rank: unknown; ai: unknown; error: string | null }> {
  const wanted = host(domain);
  if (!wanted)
    return emptyObservations(
      "External observations unavailable: project domain is missing or invalid.",
    );
  const metricsUrl =
    options?.metricsUrl ?? (await getOptionalEnvValue("AGENCY_METRICS_URL"));
  const token =
    options?.token ?? (await getOptionalEnvValue("AGENCY_DASH_TOKEN"));
  if (!metricsUrl || !token)
    return emptyObservations(
      "External observations unavailable: agency feed is not configured.",
    );
  try {
    const payload = await fetchAgencyJsonDocument(metricsUrl, token, {
      fetchImpl: options?.fetchImpl,
    });
    if (
      !payload ||
      typeof payload !== "object" ||
      !("clients" in payload) ||
      !Array.isArray(payload.clients)
    ) {
      return emptyObservations(
        "External observations unavailable: invalid agency response.",
      );
    }
    const rows = payload.clients.filter(
      (row: unknown): row is Record<string, unknown> =>
        !!row &&
        typeof row === "object" &&
        "domain" in row &&
        host(row.domain) === wanted,
    );
    const row = rows[0];
    if (rows.length !== 1 || !row)
      return emptyObservations(
        "External observations unavailable: no unique project row in agency feed.",
      );
    return {
      rank: row.external_rank_observations ?? null,
      ai: row.external_ai_visibility ?? null,
      error: null,
    };
  } catch (error) {
    return emptyObservations(feedFailureMessage(error));
  }
}
