import { createFileRoute } from "@tanstack/react-router";
import { AppError } from "@/server/lib/errors";
import { getAgencyScoreInputsGlobal } from "@/server/features/agency/AgencyScoreInputsService";
import { requireInternalBearer } from "@/server/lib/internal-bearer";

async function handleGet(request: Request): Promise<Response> {
  const denied = requireInternalBearer(request, "read");
  if (denied) return denied;

  const url = new URL(request.url);
  const domain = url.searchParams.get("domain")?.trim();
  if (!domain) {
    return Response.json(
      { error: "domain_required", hint: "GET ?domain=example.com" },
      { status: 400 },
    );
  }

  let data: Awaited<ReturnType<typeof getAgencyScoreInputsGlobal>>;
  try {
    data = await getAgencyScoreInputsGlobal(domain);
  } catch (error) {
    // Two projects share this domain: say so instead of answering with a 500.
    if (error instanceof AppError && error.code === "CONFLICT") {
      return Response.json(
        { error: "ambiguous_project_domain", detail: error.message },
        { status: 409 },
      );
    }
    throw error;
  }
  return Response.json(data, {
    headers: {
      "cache-control": "no-store",
    },
  });
}

export const Route = createFileRoute("/api/internal/agency-score-inputs")({
  server: {
    handlers: {
      GET: ({ request }) => handleGet(request),
    },
  },
});
