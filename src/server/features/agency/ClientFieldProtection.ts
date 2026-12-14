import { normalizeProjectDomain } from "@/server/features/projects/projectDomain";

// NIC-766: these headings and titles stay client-owned, including manual cards.
const CLIENT_OWNED_HEADINGS = new Set([
  "cinnamoncounselling.com",
  "cinnamoncounselling.ca",
]);

const PROTECTED_FIX_FIELDS = new Set(["h1", "title"]);

export function canonicalFixKey(field: string): string {
  return field.trim().toLowerCase();
}

export function assertClientFieldsAllowed(
  domain: string,
  fixes: Record<string, unknown>,
): void {
  const host = normalizeProjectDomain(domain);
  if (!host || !CLIENT_OWNED_HEADINGS.has(host)) return;
  const blocked = Object.keys(fixes).some((field) =>
    PROTECTED_FIX_FIELDS.has(canonicalFixKey(field)),
  );
  if (blocked) throw new Error("client_owned_heading_title");
}
