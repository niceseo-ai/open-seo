import { GscService } from "@/server/features/gsc/services/GscService";
import { GscApiError, GscTokenError } from "@/server/lib/gscErrors";
import type {
  AgencyScoreInputs,
  GscTotalsStatus,
} from "./AgencyScoreInputsService";

export type GscTotalsResult = {
  totals: AgencyScoreInputs["gsc"];
  status: GscTotalsStatus;
  error: string | null;
};

/** Map a thrown GSC error to a status a human can act on. */
/** Unwrap nested `cause` chains so the provider's own words survive. Better
 *  Auth wraps Google's `invalid_grant` inside our GscTokenError, and without
 *  this the stored reason is only our own sentence — which cannot distinguish
 *  a revoked grant from a misconfigured client. */
function describeCause(error: unknown, depth = 0): string {
  if (depth > 4 || error == null) return "";
  const self =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown Search Console error";
  const inner =
    error instanceof Error && "cause" in error
      ? describeCause((error as { cause?: unknown }).cause, depth + 1)
      : "";
  return inner && !self.includes(inner) ? `${self} <- ${inner}` : self;
}

function classifyGscError(error: unknown): {
  status: GscTotalsStatus;
  error: string;
} {
  const message = describeCause(error);
  if (error instanceof GscTokenError) {
    return { status: "token_expired", error: message };
  }
  if (error instanceof GscApiError) {
    if (error.status === 401)
      return { status: "token_expired", error: message };
    if (error.status === 403) {
      return { status: "permission_denied", error: message };
    }
    return { status: "api_error", error: `${error.status}: ${message}` };
  }
  return { status: "api_error", error: message };
}

export async function loadGscTotals(
  projectId: string,
  connected: boolean,
): Promise<GscTotalsResult> {
  if (!connected) {
    return { totals: null, status: "not_connected", error: null };
  }
  try {
    // Per-day rows, then sum — the default GSC dimension is ["query"], whose
    // first row is the top query, not site totals.
    const result = await GscService.getPerformance({
      projectId,
      dateRange: "last_28_days",
      dimensions: ["date"],
    });
    if (result.rows.length === 0) {
      return { totals: null, status: "no_rows", error: null };
    }
    let clicks = 0;
    let impressions = 0;
    // Position is a per-row average; weight it by impressions so days with
    // no visibility don't drag the mean.
    let positionWeight = 0;
    let positionSum = 0;
    for (const row of result.rows) {
      if (Number.isFinite(row.clicks)) clicks += row.clicks;
      if (Number.isFinite(row.impressions)) {
        impressions += row.impressions;
        if (typeof row.position === "number" && Number.isFinite(row.position)) {
          positionSum += row.position * row.impressions;
          positionWeight += row.impressions;
        }
      }
    }
    const position = positionWeight > 0 ? positionSum / positionWeight : null;
    return {
      totals: {
        clicks,
        impressions,
        ctr: impressions > 0 ? clicks / impressions : null,
        position,
        windowStart: result.request.startDate ?? null,
        windowEnd: result.request.endDate ?? null,
        capturedAt: result.request.endDate ?? null,
        source: "google_search_console",
      },
      status: "ok",
      error: null,
    };
  } catch (error) {
    // Never a fake zero — but never a silent null either. The reason travels
    // with the null so the board can name it per client.
    const classified = classifyGscError(error);
    return { totals: null, ...classified };
  }
}

export async function loadGscTopQueries(
  projectId: string,
  connected: boolean,
): Promise<AgencyScoreInputs["gscTopQueries"]> {
  if (!connected) return null;
  try {
    const result = await GscService.getPerformance({
      projectId,
      dateRange: "last_28_days",
      dimensions: ["query"],
    });
    if (result.rows.length === 0) return null;
    const rows = result.rows
      .filter((row) => typeof row.keys?.[0] === "string")
      .map((row) => ({
        query: row.keys?.[0] ?? "",
        clicks: Number.isFinite(row.clicks) ? row.clicks : 0,
        impressions: Number.isFinite(row.impressions) ? row.impressions : 0,
        position:
          typeof row.position === "number" && Number.isFinite(row.position)
            ? row.position
            : null,
      }))
      .toSorted((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
      .slice(0, 25);
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}
