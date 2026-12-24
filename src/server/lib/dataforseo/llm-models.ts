import { z } from "zod";
import { dataforseoGet } from "@/server/lib/dataforseo/http";
import {
  assertOk,
  type DataforseoResponseLike,
  type DataforseoTaskLike,
} from "@/server/lib/dataforseo/envelope";
import { AppError } from "@/server/lib/errors";

export type LlmResponseModelSlug =
  | "chat_gpt"
  | "claude"
  | "gemini"
  | "perplexity";

/**
 * Model names come from DataForSEO's FREE ($0) per-provider catalog
 * (`/v3/ai_optimization/{slug}/llm_responses/models`), so the app tracks new
 * model families without code changes. This matters twice over: a hardcoded
 * pin goes stale (we shipped gpt-5 while the catalog had gpt-5.5/gpt-6-luna),
 * and DataForSEO BILLS tasks that fail with `Invalid Field: 'model_name'`, so
 * a name must be validated against the catalog before a paid dispatch.
 */

const catalogRowSchema = z.object({
  model_name: z.string().trim().min(1),
  web_search_supported: z.boolean().optional(),
});

/**
 * Secondary tie-breaker order used ONLY to pick among models ALREADY confirmed
 * present with `web_search_supported === true` in the live DataForSEO catalog
 * when no regex rule matches. This list NEVER authorizes a paid dispatch when
 * the catalog is missing, empty, or malformed.
 */
const PREFERRED_LIVE_CATALOG_ORDER: Record<LlmResponseModelSlug, string[]> = {
  chat_gpt: [
    "gpt-6-luna",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.2",
    "gpt-5.1",
  ],
  claude: [
    "claude-sonnet-5-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5",
    "claude-sonnet-4-6",
  ],
  gemini: ["gemini-4-hydrogen", "gemini-3.8-flash"],
  perplexity: ["sonar-reasoning-pro", "sonar-pro", "sonar"],
};

/**
 * Preferred undated family rules per provider, tried in order (ported from
 * upstream commit b85b4ecc). Each rule targets the workhorse tier for the
 * family (Luna for ChatGPT, Sonnet for Claude, Flash/Hydrogen for Gemini) and
 * picks the highest version number in DataForSEO's live catalog so new
 * releases roll in without hardcoded pins. Dated releases
 * ("gpt-5.5-2026-04-23", "claude-sonnet-4-5-20250929") are excluded because
 * DataForSEO resolves undated aliases server-side.
 */
const LATEST_RULES: Record<LlmResponseModelSlug, readonly RegExp[]> = {
  chat_gpt: [/^gpt-(\d+(?:\.\d+)*)-luna$/, /^gpt-(\d+(?:\.\d+)*)$/],
  claude: [/^claude-sonnet-(\d+(?:-\d{1,2})*)$/],
  gemini: [/^gemini-(\d+(?:\.\d+)*)-(?:flash|hydrogen)$/],
  perplexity: [/^sonar-reasoning-pro$/],
};

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

type CatalogEntry = {
  name: string;
  webSearchSupported: boolean;
};

function pickLatestLlmModelName(
  slug: LlmResponseModelSlug,
  entries: CatalogEntry[],
): string {
  const eligible = entries
    .filter((entry) => entry.webSearchSupported)
    .map((entry) => entry.name);
  for (const rule of LATEST_RULES[slug]) {
    let best: { name: string; version: number[] } | null = null;
    for (const name of eligible) {
      const match = rule.exec(name);
      if (!match) continue;
      const version = (match[1] ?? "0").split(/[.-]/).map(Number);
      if (!best || compareVersions(version, best.version) > 0) {
        best = { name, version };
      }
    }
    if (best) return best.name;
  }
  const preferredMatch = PREFERRED_LIVE_CATALOG_ORDER[slug].find((name) =>
    eligible.includes(name),
  );
  if (preferredMatch) return preferredMatch;
  throw new AppError(
    "UPSTREAM_UNAVAILABLE",
    `No supported DataForSEO model available for ${slug}`,
  );
}

const CATALOG_TTL_MS = 60 * 60 * 1000;

// Per-isolate cache: the catalog is free but there's no reason to refetch it
// on every prompt. Failures are not cached, so a transient outage self-heals.
const catalogCache = new Map<
  LlmResponseModelSlug,
  { entries: CatalogEntry[]; fetchedAt: number }
>();

function parseCatalogEntries(
  slug: LlmResponseModelSlug,
  result: unknown,
): CatalogEntry[] {
  if (!Array.isArray(result) || result.length === 0) {
    throw new AppError(
      "UPSTREAM_UNAVAILABLE",
      `DataForSEO model catalog for ${slug} is empty or malformed`,
    );
  }
  const entries: CatalogEntry[] = [];
  for (const row of result) {
    const parsed = catalogRowSchema.safeParse(row);
    if (!parsed.success) {
      throw new AppError(
        "UPSTREAM_UNAVAILABLE",
        `DataForSEO model catalog for ${slug} contains malformed entries`,
      );
    }
    entries.push({
      name: parsed.data.model_name,
      // Fail closed: require explicit `web_search_supported: true` from catalog.
      webSearchSupported: parsed.data.web_search_supported === true,
    });
  }
  return entries;
}

async function getLlmModelCatalog(
  slug: LlmResponseModelSlug,
): Promise<CatalogEntry[]> {
  const cached = catalogCache.get(slug);
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
    return cached.entries;
  }
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- assertOk validates response structure
    const response = (await dataforseoGet(
      `/v3/ai_optimization/${slug}/llm_responses/models`,
    )) as DataforseoResponseLike<DataforseoTaskLike> | null;
    const task = assertOk(response);
    const entries = parseCatalogEntries(slug, task.result);
    catalogCache.set(slug, { entries, fetchedAt: Date.now() });
    return entries;
  } catch (error) {
    // Log only sanitized error code to avoid echoing upstream URLs or headers.
    console.warn("dataforseo.llm-models.catalog-fetch failed", {
      slug,
      code: error instanceof AppError ? error.code : null,
    });
    if (
      error instanceof AppError &&
      (error.code === "DATAFORSEO_AUTH_FAILED" ||
        error.code === "AUTH_CONFIG_MISSING")
    ) {
      throw error;
    }
    throw new AppError(
      "UPSTREAM_UNAVAILABLE",
      `DataForSEO model catalog for ${slug} is unavailable`,
    );
  }
}

/** The latest web-search-capable model to use for a provider, picked from the live catalog. */
export async function resolveLatestLlmModelName(
  slug: LlmResponseModelSlug,
): Promise<string> {
  return pickLatestLlmModelName(slug, await getLlmModelCatalog(slug));
}

/**
 * Whether DataForSEO's live catalog accepts this model name (and explicitly
 * supports web search when required). Fails closed (`false`) whenever the
 * catalog is unavailable, empty, or malformed so no paid dispatch can proceed
 * without catalog proof — including explicit overrides.
 */
export async function isKnownLlmModelName(
  slug: LlmResponseModelSlug,
  modelName: string,
  options: { requireWebSearch?: boolean } = {},
): Promise<boolean> {
  const requireWebSearch = options.requireWebSearch === true;
  let entries: CatalogEntry[];
  try {
    entries = await getLlmModelCatalog(slug);
  } catch {
    return false;
  }
  return entries.some(
    (entry) =>
      entry.name === modelName &&
      (!requireWebSearch || entry.webSearchSupported),
  );
}
