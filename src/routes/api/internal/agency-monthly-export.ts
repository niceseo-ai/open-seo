import { createFileRoute } from "@tanstack/react-router";
import {
  getAgencyMonthlyExportByDomain,
  getAgencyMonthlyExportIndex,
} from "@/server/features/agency/AgencyMonthlyExportService";
import { requireInternalBearer } from "@/server/lib/internal-bearer";

const MONTH_RE = /^(\d{4})-(\d{2})$/;
const NO_STORE = { "cache-control": "no-store" } as const;

function parseMonth(raw: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const match = MONTH_RE.exec(trimmed);
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return trimmed;
}

export async function handleGet(request: Request): Promise<Response> {
  const denied = requireInternalBearer(request, "read");
  if (denied) return denied;

  const url = new URL(request.url);
  const month = parseMonth(url.searchParams.get("month"));
  if (!month) {
    return Response.json(
      { error: "invalid_month", hint: "YYYY-MM" },
      { status: 400, headers: NO_STORE },
    );
  }

  const domain = url.searchParams.get("domain")?.trim();
  const index = url.searchParams.get("index")?.trim();
  const hasDomain = Boolean(domain);
  const hasIndex = index === "1";

  if (hasDomain === hasIndex) {
    return Response.json(
      { error: "domain_or_index_required" },
      { status: 400, headers: NO_STORE },
    );
  }

  if (hasDomain) {
    const data = await getAgencyMonthlyExportByDomain(domain!, month);
    if (!data) {
      return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
    }
    return Response.json(data, { headers: NO_STORE });
  }

  const data = await getAgencyMonthlyExportIndex(month);
  if (!data) {
    return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  }
  return Response.json(data, { headers: NO_STORE });
}

export const Route = createFileRoute("/api/internal/agency-monthly-export")({
  server: {
    handlers: {
      GET: ({ request }) => handleGet(request),
    },
  },
});
