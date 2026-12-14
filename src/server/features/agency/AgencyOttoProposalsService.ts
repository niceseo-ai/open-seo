/**
 * HomeGrown OTTO fix proposals queued by SAM / MCP.
 * Stored in Workers KV. Hermes pulls them into OTTO pending/ — nothing deploys
 * from this layer. Jon's OTTO gate remains the only path to approved/.
 */
import { env } from "cloudflare:workers";
import { normalizeProjectDomain } from "@/server/features/projects/projectDomain";
import {
  assertClientFieldsAllowed,
  canonicalFixKey,
} from "./ClientFieldProtection";
import { ProposalRejectionsRepository } from "./repositories/ProposalRejectionsRepository";
import { proposalPayloadHash } from "./ProposalRejectionService";

const KEY_PREFIX = "homegrown-otto:proposal:";
const INDEX_KEY = "homegrown-otto:proposal-index";
const MAX_INDEX = 500;
const READ_BATCH = 25;

export type HomegrownOttoProposal = {
  id: string;
  domain: string;
  // Owner of the proposal. Null only on rows written before 2026-09-09 or by
  // the Hermes bearer route when the domain did not resolve to one project.
  organizationId: string | null;
  projectId: string | null;
  status: "pending" | "pulled" | "rejected";
  proposedAt: string;
  proposedBy: "sam" | "mcp" | "api";
  path: string;
  fixes: Record<string, string>;
  before: Record<string, unknown>;
  humanReview: string[];
  flags: string[];
  rationale: string | null;
  pulledAt: string | null;
};

function kv(): KVNamespace {
  return env.KV;
}

function proposalKey(id: string): string {
  return `${KEY_PREFIX}${id}`;
}

async function readIndex(): Promise<string[]> {
  const raw = await kv().get(INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

async function writeIndex(ids: string[]): Promise<void> {
  await kv().put(INDEX_KEY, JSON.stringify(ids.slice(0, MAX_INDEX)));
}

export async function enqueueHomegrownOttoProposal(input: {
  domain: string;
  // Owner. Required: pass `null` only on the explicit unowned path (Hermes
  // bearer route, domain with no project), never by omission.
  organizationId: string | null;
  projectId?: string | null;
  path?: string;
  fixes: Record<string, string>;
  before?: Record<string, unknown>;
  humanReview?: string[];
  flags?: string[];
  rationale?: string | null;
  proposedBy?: HomegrownOttoProposal["proposedBy"];
}): Promise<HomegrownOttoProposal> {
  const domain = normalizeProjectDomain(input.domain);
  if (!domain) {
    throw new Error("domain_required");
  }
  const fixes: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(input.fixes)) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    const key = canonicalFixKey(rawKey);
    if (!key) continue;
    // `Title` and `title` are one field. Keeping both would drop one silently
    // and, on a protected host, could leave the blocked spelling in storage.
    if (Object.hasOwn(fixes, key)) throw new Error("duplicate_fix_field");
    fixes[key] = value;
  }
  if (Object.keys(fixes).length === 0) {
    throw new Error("fixes_required");
  }

  assertClientFieldsAllowed(domain, fixes);

  const proposal: HomegrownOttoProposal = {
    id: crypto.randomUUID(),
    domain,
    organizationId: input.organizationId,
    projectId: input.projectId ?? null,
    status: "pending",
    proposedAt: new Date().toISOString(),
    proposedBy: input.proposedBy ?? "mcp",
    path: input.path?.trim() || "/",
    fixes,
    before: input.before ?? {},
    humanReview: input.humanReview ?? [],
    flags: [...(input.flags ?? []), "source:openseo_sam"],
    rationale: input.rationale ?? null,
    pulledAt: null,
  };

  await kv().put(proposalKey(proposal.id), JSON.stringify(proposal));
  const index = await readIndex();
  await writeIndex([proposal.id, ...index.filter((id) => id !== proposal.id)]);
  return proposal;
}

/**
 * Project a stored record onto the declared shape.
 *
 * These rows are JSON in KV written by several producers over time, so a row
 * can carry keys this module never declared (2026-09-18: rows with an extra key
 * made every `list_homegrown_otto_proposals` call fail output validation,
 * because the tool publishes `additionalProperties: false`). Read normalizes;
 * the pull path below still round-trips the whole record, so nothing is
 * dropped from storage.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function isOptionalString(value: unknown): boolean {
  return value == null || typeof value === "string";
}

function knownStatus(value: unknown): HomegrownOttoProposal["status"] | null {
  if (value == null) return "pending";
  if (value === "pending" || value === "pulled" || value === "rejected") {
    return value;
  }
  return null;
}

function knownAuthor(
  value: unknown,
): HomegrownOttoProposal["proposedBy"] | null {
  if (value == null) return "api";
  if (value === "sam" || value === "mcp" || value === "api") return value;
  return null;
}

function toProposal(raw: unknown): HomegrownOttoProposal | null {
  if (!isRecord(raw)) return null;
  const id = stringField(raw, "id");
  const domain = stringField(raw, "domain");
  if (!id || !domain) return null;
  // A non-string owner is corrupt. Treating it as null would make the row
  // visible to every organization that can name the domain.
  if (
    !isOptionalString(raw.organizationId) ||
    !isOptionalString(raw.projectId)
  ) {
    return null;
  }
  const status = knownStatus(raw.status);
  const proposedBy = knownAuthor(raw.proposedBy);
  if (!status || !proposedBy) return null;
  const fixes = raw.fixes;
  const before = raw.before;
  const humanReview = raw.humanReview;
  const flags = raw.flags;
  return {
    id,
    domain,
    organizationId: stringField(raw, "organizationId"),
    projectId: stringField(raw, "projectId"),
    status,
    proposedAt: stringField(raw, "proposedAt") ?? "",
    proposedBy,
    path: stringField(raw, "path") ?? "/",
    fixes: isRecord(fixes) ? stringRecord(fixes) : {},
    before: isRecord(before) ? before : {},
    humanReview: stringList(humanReview),
    flags: stringList(flags),
    rationale: stringField(raw, "rationale"),
    pulledAt: stringField(raw, "pulledAt"),
  };
}

function stringRecord(record: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export async function listHomegrownOttoProposals(input?: {
  status?: HomegrownOttoProposal["status"];
  domain?: string;
  limit?: number;
  // Org-scoped callers (MCP / Sam) see only their own rows. Legacy rows with
  // no organizationId stay visible ONLY because the caller has already proven
  // (resolveProjectByDomain in its org) that `domain` is its project, so pass
  // this together with `domain`, never alone. Omitted = unscoped (Hermes).
  visibleToOrganizationId?: string;
}): Promise<HomegrownOttoProposal[]> {
  const scoped = input?.visibleToOrganizationId !== undefined;
  if (scoped && !input.visibleToOrganizationId?.trim()) {
    throw new Error("visibleToOrganizationId must be a non-empty id");
  }
  if (scoped && !input.domain) {
    throw new Error("visibleToOrganizationId requires domain");
  }
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const index = await readIndex();
  const out: HomegrownOttoProposal[] = [];
  // One KV read per row, sequentially, took ~30 s for a 500-row index (status
  // filters run after the read). Read in parallel batches; rows keep index order.
  for (let at = 0; at < index.length && out.length < limit; at += READ_BATCH) {
    const batch = index.slice(at, at + READ_BATCH);
    const raws = await Promise.all(
      batch.map((id) => kv().get(proposalKey(id))),
    );
    // This read is deliberately outside the corrupt-KV catch: a database
    // failure must not make rejected work visible again.
    const rejected = new Map(
      (await ProposalRejectionsRepository.findByIds(batch)).map((row) => [
        row.proposalId,
        row,
      ]),
    );
    for (const [offset, raw] of raws.entries()) {
      if (out.length >= limit) break;
      if (!raw) continue;
      let stored: Record<string, unknown>;
      let proposal: HomegrownOttoProposal | null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) continue;
        stored = parsed;
        proposal = toProposal(stored);
      } catch {
        continue; // skip corrupt rows, never database failures
      }
      if (!proposal || proposal.id !== batch[offset]) continue;
      const rejection = rejected.get(proposal.id);
      if (rejection) {
        if (rejection.payloadHash !== (await proposalPayloadHash(stored))) {
          throw new Error("rejected_proposal_payload_changed");
        }
        proposal.status = "rejected";
      }
      if (input?.status && proposal.status !== input.status) continue;
      if (
        scoped &&
        proposal.organizationId != null &&
        proposal.organizationId !== input.visibleToOrganizationId
      ) {
        continue;
      }
      if (input?.domain) {
        const wanted = normalizeProjectDomain(input.domain);
        if (!wanted || normalizeProjectDomain(proposal.domain) !== wanted) {
          continue;
        }
      }
      out.push(proposal);
    }
  }
  return out;
}

export async function markHomegrownOttoProposalsPulled(
  ids: string[],
): Promise<number> {
  if (ids.length > 200) throw new Error("mark_pulled_limit");
  let marked = 0;
  const now = new Date().toISOString();
  for (const id of new Set(ids)) {
    if ((await ProposalRejectionsRepository.findByIds([id])).length) continue;
    const raw = await kv().get(proposalKey(id));
    if (!raw) continue;
    let proposal: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) continue;
      proposal = parsed;
    } catch {
      continue;
    }
    if (proposal.id !== id || proposal.status !== "pending") continue;
    proposal.status = "pulled";
    proposal.pulledAt = now;
    await kv().put(proposalKey(id), JSON.stringify(proposal));
    // A concurrent rejection wins permanently even if this lifecycle write
    // arrived later. Never count the now-rejected row as successfully pulled.
    if (!(await ProposalRejectionsRepository.findByIds([id])).length)
      marked += 1;
  }
  return marked;
}
