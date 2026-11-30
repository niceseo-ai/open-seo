import { createFileRoute } from "@tanstack/react-router";
import {
  enqueueHomegrownOttoProposal,
  listHomegrownOttoProposals,
  markHomegrownOttoProposalsPulled,
} from "@/server/features/agency/AgencyOttoProposalsService";
import { ProjectRepository } from "@/server/features/projects/repositories/ProjectRepository";
import {
  getProposalRejections,
  rejectHomegrownOttoProposal,
  ProposalRejectionError,
} from "@/server/features/agency/ProposalRejectionService";
import { AppError } from "@/server/lib/errors";
import {
  ProposalInventoryError,
  readProposalInventoryPage,
} from "@/server/features/agency/ProposalInventoryService";
import { requireInternalBearer } from "@/server/lib/internal-bearer";

export async function handleGet(request: Request): Promise<Response> {
  const denied = requireInternalBearer(request, "read");
  if (denied) return denied;
  const url = new URL(request.url);
  if (url.searchParams.get("action") === "inventory_page") {
    if (
      [...url.searchParams.keys()].some(
        (key) => !["action", "cursor"].includes(key),
      ) ||
      url.searchParams.getAll("action").length !== 1 ||
      url.searchParams.getAll("cursor").length > 1
    )
      return Response.json(
        { error: "invalid_inventory_request" },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    try {
      return Response.json(
        await readProposalInventoryPage(url.searchParams.get("cursor")),
        { headers: { "cache-control": "no-store" } },
      );
    } catch (error) {
      const status =
        error instanceof ProposalInventoryError ? error.status : 503;
      return Response.json(
        {
          error:
            status === 400
              ? "invalid_inventory_request"
              : "proposal_inventory_unavailable",
        },
        { status, headers: { "cache-control": "no-store" } },
      );
    }
  }
  if (url.searchParams.get("action") === "rejection_status") {
    try {
      const rejections = await getProposalRejections(
        url.searchParams.getAll("id"),
      );
      return Response.json(
        { rejections },
        { headers: { "cache-control": "no-store" } },
      );
    } catch (error) {
      if (error instanceof ProposalRejectionError)
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      return Response.json(
        { error: "rejection_lookup_failed" },
        { status: 503 },
      );
    }
  }
  if (url.searchParams.has("action"))
    return Response.json({ error: "unknown_action" }, { status: 400 });
  const status = url.searchParams.get("status") as
    | "pending"
    | "pulled"
    | "rejected"
    | null;
  const domain = url.searchParams.get("domain")?.trim();
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw ? Number(limitRaw) : 50;
  const proposals = await listHomegrownOttoProposals({
    status: status ?? "pending",
    domain: domain || undefined,
    limit: Number.isFinite(limit) ? limit : 50,
  });
  return Response.json(
    { proposals, count: proposals.length },
    { headers: { "cache-control": "no-store" } },
  );
}

export async function handlePost(request: Request): Promise<Response> {
  const denied = requireInternalBearer(request, "write");
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }

  const record = body as Record<string, unknown>;
  if (record.action === "reject") {
    try {
      const { action: _action, ...input } = record;
      const rejection = await rejectHomegrownOttoProposal(input);
      return Response.json(
        { rejection },
        { headers: { "cache-control": "no-store" } },
      );
    } catch (error) {
      if (error instanceof ProposalRejectionError)
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      // A transport/database failure may follow a committed insert. The caller
      // must reconcile with the read-only exact-ID lookup, never blind retry.
      return Response.json(
        { error: "rejection_outcome_unconfirmed" },
        { status: 503 },
      );
    }
  }
  if (record.action === "mark_pulled") {
    const ids = Array.isArray(record.ids)
      ? record.ids.filter((id): id is string => typeof id === "string")
      : [];
    if (ids.length > 200)
      return Response.json({ error: "mark_pulled_limit" }, { status: 400 });
    const marked = await markHomegrownOttoProposalsPulled(ids);
    return Response.json({ marked });
  }

  if ("action" in record)
    return Response.json({ error: "unknown_action" }, { status: 400 });

  // Bearer path (Hermes): attach the owner when the domain resolves to exactly
  // one project. Two projects on the domain → 409, nothing stored: an unowned
  // row would later be visible to every org that owns that domain. Only a
  // domain with NO project is stored unowned.
  // A caller-supplied projectId is ignored: the project is whatever the
  // domain resolves to, and an unowned row never carries a guessed id.
  const domain = typeof record.domain === "string" ? record.domain : "";
  let organizationId: string | null = null;
  let projectId: string | null = null;
  try {
    const project = await ProjectRepository.resolveProjectByDomain({
      domain,
      organizationId: null,
    });
    if (project) {
      organizationId = project.organizationId;
      projectId = project.id;
    }
  } catch (error) {
    if (error instanceof AppError && error.code === "CONFLICT") {
      return Response.json(
        { error: "ambiguous_project_domain", detail: error.message },
        { status: 409 },
      );
    }
    return Response.json({ error: "project_resolve_failed" }, { status: 500 });
  }

  try {
    const proposal = await enqueueHomegrownOttoProposal({
      domain,
      organizationId,
      projectId,
      path: typeof record.path === "string" ? record.path : "/",
      fixes:
        record.fixes && typeof record.fixes === "object"
          ? (record.fixes as Record<string, string>)
          : {},
      before:
        record.before && typeof record.before === "object"
          ? (record.before as Record<string, unknown>)
          : {},
      humanReview: Array.isArray(record.humanReview)
        ? record.humanReview.filter((x): x is string => typeof x === "string")
        : [],
      flags: Array.isArray(record.flags)
        ? record.flags.filter((x): x is string => typeof x === "string")
        : [],
      rationale: typeof record.rationale === "string" ? record.rationale : null,
      proposedBy: "api",
    });
    return Response.json({ proposal }, { status: 201 });
  } catch (error) {
    return Response.json(
      {
        error: error instanceof Error ? error.message : "enqueue_failed",
      },
      { status: 400 },
    );
  }
}

export const Route = createFileRoute("/api/internal/agency-otto-proposals")({
  server: {
    handlers: {
      GET: ({ request }) => handleGet(request),
      POST: ({ request }) => handlePost(request),
    },
  },
});
