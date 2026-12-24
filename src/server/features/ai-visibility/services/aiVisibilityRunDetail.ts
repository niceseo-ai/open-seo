import { z } from "zod";
import { AppError } from "@/server/lib/errors";
import { nameVerdict, type NameVerdict } from "./aiVisibilityPromptResults";
import {
  PROMPT_EXPLORER_MODELS,
  type BrandLookupResult,
  type PromptExplorerModel,
  type PromptExplorerModelResult,
  type PromptExplorerResult,
} from "@/types/schemas/ai-search";

export type ResolvedLlmModelMap = Partial<Record<PromptExplorerModel, string>>;

/** Run detail shape and the pure scoring and cost helpers for one run. */
export type RunDetail = {
  source: "dataforseo_llm_mentions";
  sweep: "full";
  models: PromptExplorerModel[];
  /** Concrete upstream model names pinned for this run across all prompts. */
  resolvedModels?: ResolvedLlmModelMap;
  /** True when a 4-engine multi-prompt batch stopped after prompt 1 failed. */
  abortedAfterFirstPrompt?: boolean;
  /** Models that failed on prompt 1 and triggered the early batch stop. */
  firstPromptFailedModels?: PromptExplorerModel[];
  /** Models whose free catalog preflight failed before any paid dispatch. */
  preflightFailedModels?: PromptExplorerModel[];
  promptsAttempted: number;
  /** Questions left out of promptsChecked because a name check was undecided. */
  promptsUndecided: number;
  jevSpendUsd: number;
  brandLookup: {
    fetchedAt: string;
    totalMentions: number | null;
    partialMentions: boolean;
    shareOfVoicePct: number | null;
    perPlatform: BrandLookupResult["perPlatform"];
    topCitedSources: BrandLookupResult["topPages"];
  } | null;
  brandLookupSkipped?: boolean;
  prompts: Array<{
    promptId: string;
    prompt: string;
    fetchedAt: string | null;
    error?: string;
    results: PromptExplorerResult["results"];
  }>;
};

export function targetSharePct(brandLookup: BrandLookupResult): number | null {
  const entry = brandLookup.shareOfVoice?.entries.find((row) => row.isTarget);
  return entry?.sharePct ?? null;
}

const VALID_EXPLORER_MODEL_SET = new Set<string>(PROMPT_EXPLORER_MODELS);
const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

function isExplorerModel(value: string): value is PromptExplorerModel {
  return VALID_EXPLORER_MODEL_SET.has(value);
}

function sanitizeStoredModelName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_MODEL_NAME_RE.test(trimmed) ? trimmed : null;
}

const storedResolvedModelsSchema = z.object({
  models: z.array(z.string()).optional(),
  resolvedModels: z.record(z.string(), z.unknown()).optional(),
  prompts: z
    .array(
      z.object({
        results: z
          .array(
            z.object({
              status: z.unknown().optional(),
              model: z.unknown().optional(),
              modelName: z.unknown().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

function parseStoredDetail(
  detail: string | null | undefined,
): z.infer<typeof storedResolvedModelsSchema> | null {
  if (!detail) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(detail);
  } catch {
    return null;
  }
  const parsed = storedResolvedModelsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function collectResolvedFromPrompts(
  prompts: NonNullable<z.infer<typeof storedResolvedModelsSchema>["prompts"]>,
): { resolved: ResolvedLlmModelMap; consistent: boolean } {
  const resolved: ResolvedLlmModelMap = {};
  let consistent = true;
  const cells = prompts.flatMap((prompt) => prompt.results ?? []);
  for (const row of cells) {
    if (row.status !== "success") continue;
    if (typeof row.model !== "string" || !isExplorerModel(row.model)) {
      consistent = false;
      continue;
    }
    const name = sanitizeStoredModelName(row.modelName);
    if (!name) {
      consistent = false;
      continue;
    }
    const existing = resolved[row.model];
    if (existing && existing !== name) {
      consistent = false;
      continue;
    }
    resolved[row.model] = name;
  }
  return { resolved, consistent };
}

/**
 * Extracts pinned model names from a stored run's `detail` JSON for baseline
 * pin reuse (each candidate is still validated against the live free catalog).
 */
export function extractResolvedModelsFromDetail(
  detail: string | null | undefined,
): ResolvedLlmModelMap | null {
  const data = parseStoredDetail(detail);
  if (!data) return null;

  if (data.resolvedModels) {
    const resolved: ResolvedLlmModelMap = {};
    for (const [slug, rawName] of Object.entries(data.resolvedModels)) {
      const name = sanitizeStoredModelName(rawName);
      if (isExplorerModel(slug) && name) {
        resolved[slug] = name;
      }
    }
    if (Object.keys(resolved).length > 0) return resolved;
  }

  if (!data.prompts) return null;
  const { resolved } = collectResolvedFromPrompts(data.prompts);
  return Object.keys(resolved).length > 0 ? resolved : null;
}

const DATED_SNAPSHOT_SUFFIX_RE = /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

function returnedModelMatchesPin(
  returned: string,
  requestedPin: string,
): boolean {
  if (returned === requestedPin) return true;
  if (!returned.startsWith(`${requestedPin}-`)) return false;
  return DATED_SNAPSHOT_SUFFIX_RE.test(returned.slice(requestedPin.length + 1));
}

function parseExactPinnedModels(
  rawPinned: Record<string, unknown>,
  expectedModels: PromptExplorerModel[],
): ResolvedLlmModelMap | null {
  const entries = Object.entries(rawPinned);
  if (entries.length !== expectedModels.length) return null;
  const pinned: ResolvedLlmModelMap = {};
  for (const [slug, rawName] of entries) {
    const name = sanitizeStoredModelName(rawName);
    if (!isExplorerModel(slug) || !expectedModels.includes(slug) || !name) {
      return null;
    }
    pinned[slug] = name;
  }
  return expectedModels.every((slug) => Boolean(pinned[slug])) ? pinned : null;
}

/**
 * Extracts COMPLETE model identity proof for trend comparisons. Returns null
 * unless the run explicitly records a non-empty valid `models` list AND proves
 * a concrete, consistent returned `modelName` from successful prompt cells for
 * every configured engine. When `resolvedModels` pins are also stored, every
 * returned model MUST be consistent with its requested pin (exact match or
 * dated snapshot of that exact pin); conflicting or missing evidence returns
 * null.
 */
export function extractCompleteResolvedModelsFromDetail(
  detail: string | null | undefined,
): ResolvedLlmModelMap | null {
  const data = parseStoredDetail(detail);
  if (!data || !data.models || data.models.length === 0) return null;
  if (!data.models.every(isExplorerModel)) return null;
  const expectedModels = Array.from(new Set(data.models));

  if (!data.prompts || data.prompts.length === 0) return null;
  const { resolved: returned, consistent } = collectResolvedFromPrompts(
    data.prompts,
  );
  if (!consistent) return null;
  const returnedKeys = Object.keys(returned).filter(isExplorerModel);
  if (returnedKeys.length !== expectedModels.length) return null;
  if (!expectedModels.every((slug) => Boolean(returned[slug]))) return null;

  if (data.resolvedModels) {
    const pinned = parseExactPinnedModels(data.resolvedModels, expectedModels);
    if (!pinned) return null;
    for (const slug of expectedModels) {
      const actual = returned[slug];
      const requested = pinned[slug];
      if (
        !actual ||
        !requested ||
        !returnedModelMatchesPin(actual, requested)
      ) {
        return null;
      }
    }
  }

  return returned;
}

/**
 * Compares two resolved-model maps for comparison eligibility. Two runs match
 * only when they share the exact same non-empty set of engine slugs and model
 * names.
 */
export function resolvedModelsMatch(
  a: ResolvedLlmModelMap,
  b: ResolvedLlmModelMap,
): boolean {
  const keysA = Object.keys(a).filter(isExplorerModel).toSorted();
  const keysB = Object.keys(b).filter(isExplorerModel).toSorted();
  if (keysA.length === 0 || keysA.length !== keysB.length) return false;
  return keysA.every((key, i) => key === keysB[i] && a[key] === b[key]);
}

function readIntegerProviderStatus(error: AppError): number | null {
  const rawStatus = error.details?.providerStatus;
  if (rawStatus) {
    const parsed = Number.parseInt(rawStatus, 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  if (
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    Number.isInteger(error.statusCode) &&
    error.statusCode > 0
  ) {
    return error.statusCode;
  }
  return null;
}

/**
 * Produces a sanitized failure label for saved run records without leaking raw
 * exception messages, upstream payloads, URLs, or credentials.
 */
export function sanitizeSavedRunError(
  error: unknown,
  prefix = "AI visibility check failed",
  fallbackCode = "INTERNAL_ERROR",
): string {
  if (error instanceof AppError) {
    const status = readIntegerProviderStatus(error);
    return status
      ? `${prefix} (${error.code}, status ${status})`
      : `${prefix} (${error.code})`;
  }
  return `${prefix} (${fallbackCode})`;
}

export function sanitizeSavedPromptError(error: unknown): string {
  return sanitizeSavedRunError(
    error,
    "Prompt explorer failed",
    "UPSTREAM_ERROR",
  );
}

/**
 * Summarizes failed engines on prompt 1 using sanitized model slugs,
 * attempted model names, and error/status codes only.
 */
export function summarizeFirstPromptFailures(
  failedModels: PromptExplorerModel[],
  results: PromptExplorerModelResult[],
): string {
  const byModel = new Map(results.map((row) => [row.model, row]));
  const parts = failedModels.map((model) => {
    const row = byModel.get(model);
    if (!row || row.status !== "error") return model;
    const name = row.modelName ? `:${row.modelName}` : "";
    const code =
      row.upstreamStatusCode != null
        ? String(row.upstreamStatusCode)
        : (row.upstreamErrorCode ?? row.errorCode);
    return `${model}${name}(${code})`;
  });
  return `Stopped batch after first prompt: engine failure on ${parts.join(", ")}`;
}

const RETRYABLE_TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const NON_RETRYABLE_UPSTREAM_CODES = new Set([
  "40501",
  "VALIDATION_ERROR",
  "INSUFFICIENT_CREDITS",
  "AI_SEARCH_BILLING_ISSUE",
  "DATAFORSEO_AUTH_FAILED",
  "AUTH_CONFIG_MISSING",
]);

/**
 * Only an explicit transient HTTP 5xx failure (500, 502, 503, 504) qualifies
 * for a single bounded retry. Never retry successful cells, DataForSEO 40501
 * invalid-field errors, permanent 5xx statuses (such as 501 or 505), 4xx
 * errors, validation/billing/auth errors, or unclassified errors.
 */
export function isRetryableTransient5xxError(
  result: PromptExplorerModelResult,
): boolean {
  if (result.status !== "error") return false;
  if (
    result.upstreamErrorCode &&
    NON_RETRYABLE_UPSTREAM_CODES.has(result.upstreamErrorCode)
  ) {
    return false;
  }
  const status = result.upstreamStatusCode;
  return (
    typeof status === "number" &&
    Number.isInteger(status) &&
    RETRYABLE_TRANSIENT_HTTP_STATUSES.has(status)
  );
}

function sanitizedThrownRetryCell(
  initialRow: PromptExplorerModelResult,
  error: AppError,
): PromptExplorerModelResult {
  const rawStatus = error.details?.providerStatus;
  const parsed = rawStatus ? Number.parseInt(rawStatus, 10) : Number.NaN;
  return {
    status: "error",
    model: initialRow.model,
    modelName: initialRow.modelName ?? null,
    errorCode: "UPSTREAM_ERROR",
    upstreamStatusCode: Number.isInteger(parsed) && parsed > 0 ? parsed : null,
    upstreamErrorCode: error.code,
    message: "This model is temporarily unavailable. Please try again.",
  };
}

/**
 * Runs one prompt across the requested models and retries ONLY cells that
 * failed with a transient HTTP 5xx (500/502/503/504), once, without re-running
 * successful cells or permanent errors (such as 40501, 501, or 505). Always
 * preserves the latest sanitized attempt result per retried model (e.g. a 503
 * followed by 40501 records 40501), and never writes raw exception text.
 */
export async function exploreWithPerModel5xxRetry(
  ask: (models: PromptExplorerModel[]) => Promise<PromptExplorerResult>,
  models: PromptExplorerModel[],
): Promise<{
  explorer: PromptExplorerResult;
  retriedModels: PromptExplorerModel[];
}> {
  const initial = await ask(models);
  const retryModels = initial.results
    .filter(isRetryableTransient5xxError)
    .map((row) => row.model);
  if (retryModels.length === 0) {
    return { explorer: initial, retriedModels: [] };
  }

  const retriedSet = new Set<PromptExplorerModel>(retryModels);
  try {
    const retry = await ask(retryModels);
    const retryByModel = new Map<
      PromptExplorerModel,
      PromptExplorerModelResult
    >();
    for (const row of retry.results) {
      if (retriedSet.has(row.model)) {
        retryByModel.set(row.model, row);
      }
    }
    const mergedResults = initial.results.map(
      (row) => retryByModel.get(row.model) ?? row,
    );
    return {
      explorer: { ...initial, results: mergedResults },
      retriedModels: retryModels,
    };
  } catch (error) {
    if (error instanceof AppError) {
      const mergedResults = initial.results.map((row) =>
        retriedSet.has(row.model) ? sanitizedThrownRetryCell(row, error) : row,
      );
      return {
        explorer: { ...initial, results: mergedResults },
        retriedModels: retryModels,
      };
    }
    return { explorer: initial, retriedModels: retryModels };
  }
}

/**
 * promptsChecked counts decided questions only. While any question is
 * undecided, promptsWithBrand is null (unknown), so no rate or week-over-week
 * change is built from a partial name check: dropping the undecided ones
 * alone would push the rate toward 100% (only literal names stay decided).
 */
export function countPrompts(promptResults: RunDetail["prompts"]) {
  const verdicts = promptResults.map((row) => nameVerdict(row.results));
  const count = (verdict: NameVerdict) =>
    verdicts.filter((v) => v === verdict).length;
  const promptsChecked = count("named") + count("not_named");
  const promptsUndecided = count("undecided");
  return {
    promptsChecked,
    promptsUndecided,
    promptsWithBrand:
      promptsChecked === 0 || promptsUndecided > 0 ? null : count("named"),
  };
}

// getBrandLookup exposes no cache/paid signal, and any freshness heuristic
// mislabels in one direction or the other — say so honestly in both cases.
export function buildCostNote(input: {
  promptExplorerCalls: number;
  skipBrandLookup?: boolean;
  models: PromptExplorerModel[];
}): string {
  const promptPart =
    input.promptExplorerCalls === 0
      ? null
      : `${input.promptExplorerCalls} prompt check(s): fresh (cache skipped)`;
  const prefix = `full sweep (${input.models.length} engine(s): ${input.models.join(", ")})`;
  const brandLabel = input.skipBrandLookup
    ? "brand lookup skipped (prompt-only)"
    : "brand lookup cache/paid uncertain";
  return promptPart
    ? `${prefix}; ${brandLabel}; ${promptPart}`
    : `${prefix}; ${brandLabel}`;
}
