import { createFileRoute } from "@tanstack/react-router";
import { AgencyOpsArtifactsService } from "@/server/features/agency/AgencyOpsArtifactsService";
import { requireInternalBearer } from "@/server/lib/internal-bearer";

const NO_STORE = { "cache-control": "no-store" } as const;

export async function handlePost(request: Request): Promise<Response> {
  const denied = requireInternalBearer(request, "write");
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400, headers: NO_STORE });
  }
  if (!body || typeof body !== "object") {
    return Response.json({ error: "invalid_body" }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await AgencyOpsArtifactsService.ingest(
      body as Record<string, unknown>,
    );
    if (result.deduped) {
      return Response.json(
        { id: result.id, deduped: true },
        { status: 200, headers: NO_STORE },
      );
    }
    return Response.json({ id: result.id }, { status: 201, headers: NO_STORE });
  } catch (error) {
    // Only the contract's validation errors map to 400. Anything else (DB
    // unavailable, repository race) is a retryable server failure — a 400
    // here would make the box-side pusher drop the artifact permanently.
    const message = error instanceof Error ? error.message : "";
    if (/^[a-zA-Z]+_invalid$/.test(message)) {
      return Response.json({ error: message }, { status: 400, headers: NO_STORE });
    }
    return Response.json(
      { error: "ingest_failed" },
      { status: 500, headers: NO_STORE },
    );
  }
}

export const Route = createFileRoute("/api/internal/agency-ops-artifacts")({
  server: {
    handlers: {
      POST: ({ request }) => handlePost(request),
    },
  },
});
