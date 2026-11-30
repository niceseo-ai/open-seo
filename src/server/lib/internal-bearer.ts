import { env } from "cloudflare:workers";

const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * Bearer gate for the /api/internal/* machine routes.
 *
 * - "read" (GET exports): AGENCY_SCORE_EXPORT_TOKEN.
 * - "write" (POST: data writes, crawls, paid loops, Google grants):
 *   AGENCY_INTERNAL_WRITE_TOKEN only. The export token never authorizes a
 *   write, so a leaked read credential cannot write or spend. A write token
 *   equal to the export token counts as unset; otherwise a copy-paste rollout
 *   would merge the two scopes again.
 *
 * Returns the denial Response, or null when the caller may proceed.
 */
export function requireInternalBearer(
  request: Request,
  scope: "read" | "write",
): Response | null {
  const exportToken = env.AGENCY_SCORE_EXPORT_TOKEN?.trim();
  const expected =
    scope === "read" ? exportToken : env.AGENCY_INTERNAL_WRITE_TOKEN?.trim();
  if (!expected || (scope === "write" && expected === exportToken)) {
    return Response.json(
      {
        error:
          scope === "read"
            ? "agency_score_export_disabled"
            : "agency_internal_write_disabled",
      },
      { status: 503, headers: NO_STORE },
    );
  }
  const token = extractBearer(request);
  if (!token || !timingSafeEqual(token, expected)) {
    return Response.json(
      { error: "unauthorized" },
      { status: 401, headers: NO_STORE },
    );
  }
  return null;
}

function timingSafeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  let difference = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

function extractBearer(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}
