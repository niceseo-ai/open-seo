import { waitUntil } from "cloudflare:workers";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import { createDataforseoClient } from "@/server/lib/dataforseo";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import { resolveLatestLlmModelName } from "@/server/lib/dataforseo/llm-models";
import type { LlmResponseResult } from "@/server/lib/dataforseoLlmSchemas";
import { AppError } from "@/server/lib/errors";
import {
  AI_SEARCH_PROMPT_CACHE_NAMESPACE,
  buildCacheKey,
  getCached,
  setCached,
} from "@/server/lib/r2-cache";
import {
  citationMatchesBrand,
  textMentionsBrand,
} from "@/server/features/ai-search/services/brandMatch";
import { safeHostname, safeHttpUrl } from "@/server/features/ai-search/safeUrl";
import {
  promptExplorerModelResultSchema,
  type PromptExplorerCitation,
  type PromptExplorerInput,
  type PromptExplorerModel,
  type PromptExplorerModelResult,
  type PromptExplorerResult,
} from "@/types/schemas/ai-search";

/**
 * Prompt Explorer asks one prompt across one-to-four LLM models and renders
 * the answers side by side. Each (prompt, model) tuple is cached in R2 for 7
 * days because LLM responses are expensive and reasonably stable over short
 * windows.
 *
 * Per-model errors are isolated: a Claude API failure must not prevent
 * ChatGPT/Gemini/Perplexity results from rendering. We use Promise.allSettled
 * to enforce that.
 */

/** LLM responses are stable enough for a 7-day cache. */
const PROMPT_RESPONSE_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Hard cap on response length. Set to the DataForSEO per-call maximum because
 * reasoning models (gpt-5.4-mini, gemini-3.8-flash) count hidden chain-of-thought
 * tokens against this budget — at 1024 ChatGPT regularly burns the whole
 * budget on reasoning and returns a near-empty visible message.
 */
const PROMPT_RESPONSE_MAX_TOKENS = 4096;

type DataforseoClient = ReturnType<typeof createDataforseoClient>;

export async function explorePrompt(
  input: PromptExplorerInput,
  billingCustomer: BillingCustomerContext,
  // Internal to server callers, never part of promptExplorerInputSchema.
  // skipCacheRead always asks upstream (a paid call) but still refreshes the
  // cache, so a scheduled measurement never replays an answer saved by an
  // earlier run inside the TTL.
  options: { skipCacheRead?: boolean } = {},
): Promise<PromptExplorerResult> {
  const dataforseo = createDataforseoClient(billingCustomer);
  const highlightBrand = input.highlightBrand?.trim() || null;

  // Dedupe models so a request like ["claude","claude"] doesn't fan out to two
  // paid upstream calls for the same answer.
  const uniqueModels = Array.from(new Set(input.models));

  const settled = await Promise.allSettled(
    uniqueModels.map(async (model) => {
      let attemptedModelName: string | null =
        input.modelNameOverrides?.[model] ?? null;
      try {
        return await runModel({
          model,
          input,
          highlightBrand,
          billingCustomer,
          dataforseo,
          skipCacheRead: options.skipCacheRead === true,
          onResolvedModelName: (name) => {
            attemptedModelName = name;
          },
        });
      } catch (reason) {
        return mapErrorToResult(model, reason, attemptedModelName);
      }
    }),
  );

  const results: PromptExplorerModelResult[] = settled.map((settledResult) => {
    if (settledResult.status === "fulfilled") return settledResult.value;
    throw settledResult.reason;
  });

  return {
    prompt: input.prompt,
    highlightBrand,
    fetchedAt: new Date().toISOString(),
    results,
  };
}

type RunModelArgs = {
  model: PromptExplorerModel;
  input: PromptExplorerInput;
  highlightBrand: string | null;
  billingCustomer: BillingCustomerContext;
  dataforseo: DataforseoClient;
  skipCacheRead: boolean;
  onResolvedModelName?: (modelName: string) => void;
};

async function runModel(
  args: RunModelArgs,
): Promise<PromptExplorerModelResult> {
  const modelName = await resolveModelName(args);
  args.onResolvedModelName?.(modelName);
  // Part of the cache key so a dynamic catalog upgrade or explicit override
  // refetches rather than serving cached answers from a previous model.
  const cacheKey = await buildCacheKey(AI_SEARCH_PROMPT_CACHE_NAMESPACE, {
    organizationId: args.billingCustomer.organizationId,
    projectId: args.input.projectId,
    model: args.model,
    modelName,
    // Collapse only whitespace differences. Casing is deliberately preserved:
    // prompts like "Compare Go vs go" or case-sensitive code snippets must
    // not collide with their lowercase twins.
    prompt: normalizePromptForCache(args.input.prompt),
    webSearch: args.input.webSearch,
    webSearchCountryCode: args.input.webSearchCountryCode ?? null,
    // Bumped when prompt/payload shape changes — busts stale cache entries.
    systemPromptV: 5,
  });

  if (!args.skipCacheRead) {
    const cached = promptExplorerModelResultSchema.safeParse(
      await getCached(cacheKey),
    );
    if (cached.success && cached.data.status === "success") {
      // highlightBrand is not part of the cache key — re-apply it so the same
      // cached response can power different brand highlights for free.
      return reapplyHighlightBrand(cached.data, args.highlightBrand);
    }
  }

  const rawResponse = await fetchModelResponse(args, modelName);
  const shaped = shapeSuccess(args.model, rawResponse);

  waitUntil(
    setCached(cacheKey, shaped, PROMPT_RESPONSE_TTL_SECONDS, {
      organizationId: args.billingCustomer.organizationId,
    }).catch((err) => {
      console.error("ai-search.prompt-response.cache-write failed:", err);
    }),
  );

  return reapplyHighlightBrand(shaped, args.highlightBrand);
}

async function resolveModelName(args: RunModelArgs): Promise<string> {
  const override = args.input.modelNameOverrides?.[args.model];
  if (override) return override;
  return resolveLatestLlmModelName(args.model);
}

function fetchModelResponse(
  args: RunModelArgs,
  modelName: string,
): Promise<LlmResponseResult> {
  return args.dataforseo.aiSearch.llmResponse({
    modelSlug: args.model,
    modelName,
    userPrompt: args.input.prompt,
    webSearch: args.input.webSearch,
    webSearchCountryCode: args.input.webSearchCountryCode,
    maxOutputTokens: PROMPT_RESPONSE_MAX_TOKENS,
  });
}

/**
 * Shape a raw LLM response into the brand-agnostic success payload we cache.
 * Brand-specific fields (`matchedBrand`, `brandMentioned`) are computed
 * separately by `reapplyHighlightBrand` on every read so one cache entry can
 * serve requests with different `highlightBrand` values.
 */
function shapeSuccess(
  model: PromptExplorerModel,
  response: LlmResponseResult,
): PromptExplorerModelResult {
  const text = extractText(response);
  const citations = extractCitations(response);
  const fanOutQueries = (response.fan_out_queries ?? []).slice(0, 20);

  return {
    status: "success" as const,
    model,
    modelName: response.model_name ?? null,
    text,
    citations,
    fanOutQueries,
    brandMentioned: null,
    outputTokens:
      response.output_tokens != null
        ? Math.round(response.output_tokens)
        : null,
    webSearch: response.web_search ?? false,
  };
}

function reapplyHighlightBrand(
  result: PromptExplorerModelResult,
  highlightBrand: string | null,
): PromptExplorerModelResult {
  if (result.status !== "success") return result;
  const citations = result.citations.map((citation) => ({
    ...citation,
    matchedBrand: citationMatchesBrand(
      citation.url,
      citation.title,
      highlightBrand,
    ),
  }));
  return {
    ...result,
    citations,
    brandMentioned: computeBrandMentioned(
      result.text,
      citations,
      highlightBrand,
    ),
  };
}

function extractText(response: LlmResponseResult): string {
  const textParts: string[] = [];
  for (const item of response.items ?? []) {
    if (item.type !== "message") continue;
    for (const section of item.sections ?? []) {
      if (typeof section.text === "string" && section.text.length > 0) {
        textParts.push(section.text);
      }
    }
  }
  return textParts.join("\n\n").trim();
}

export function extractCitations(
  response: LlmResponseResult,
): PromptExplorerCitation[] {
  const seen = new Set<string>();
  const citations: PromptExplorerCitation[] = [];

  for (const item of response.items ?? []) {
    if (item.type !== "message") continue;
    for (const section of item.sections ?? []) {
      for (const annotation of section.annotations ?? []) {
        // DataForSEO annotations are untyped `{ title, url }` reference
        // objects (AnnotationInfo) — there is no citation-type discriminator
        // to filter on. Guard on URL safety only: LLMs can be coaxed into
        // emitting `javascript:` payloads, and we render these as <a href>.
        const safeUrl = safeHttpUrl(annotation.url);
        if (!safeUrl || seen.has(safeUrl)) continue;
        seen.add(safeUrl);
        citations.push({
          url: safeUrl,
          domain: safeHostname(safeUrl),
          title: annotation.title ?? null,
          matchedBrand: false,
        });
      }
    }
  }

  return citations.slice(0, 25);
}

function computeBrandMentioned(
  text: string,
  citations: PromptExplorerCitation[],
  highlightBrand: string | null,
): boolean | null {
  if (!highlightBrand) return null;
  if (citations.some((c) => c.matchedBrand)) return true;
  return textMentionsBrand(text, highlightBrand);
}

function normalizePromptForCache(prompt: string): string {
  return prompt.trim().replace(/\s+/g, " ");
}

const INVALID_FIELD_HINT_RE = /invalid field|\b40501\b/i;
const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

function sanitizeModelName(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return SAFE_MODEL_NAME_RE.test(trimmed) ? trimmed : null;
}

function reasonText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  return "";
}

function readStatusCode(reason: object): number | null {
  if (
    "statusCode" in reason &&
    typeof reason.statusCode === "number" &&
    Number.isFinite(reason.statusCode)
  ) {
    return reason.statusCode;
  }
  if (
    "status_code" in reason &&
    typeof reason.status_code === "number" &&
    Number.isFinite(reason.status_code)
  ) {
    return reason.status_code;
  }
  if (reason instanceof AppError && reason.details?.providerStatus) {
    const parsed = Number.parseInt(reason.details.providerStatus, 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function sanitizedPromptErrorLog(
  reason: unknown,
  attemptedModelName: string | null,
): {
  attemptedModel: string | null;
  code: string | null;
  statusCode: number | null;
  errorCode: string | null;
} {
  const explicitStatus =
    typeof reason === "object" && reason !== null
      ? readStatusCode(reason)
      : null;
  const invalidField =
    (reason instanceof DataforseoChargedTaskError && reason.isInvalidField) ||
    explicitStatus === 40501 ||
    INVALID_FIELD_HINT_RE.test(reasonText(reason));
  const appCode = reason instanceof AppError ? reason.code : null;
  return {
    attemptedModel: sanitizeModelName(attemptedModelName),
    code: appCode,
    statusCode: explicitStatus ?? (invalidField ? 40501 : null),
    errorCode: invalidField ? "40501" : appCode,
  };
}

function mapErrorToResult(
  model: PromptExplorerModel,
  reason: unknown,
  attemptedModelName: string | null,
): PromptExplorerModelResult {
  if (
    reason instanceof AppError &&
    (reason.code === "INSUFFICIENT_CREDITS" ||
      reason.code === "AI_SEARCH_BILLING_ISSUE" ||
      reason.code === "DATAFORSEO_AUTH_FAILED" ||
      reason.code === "AUTH_CONFIG_MISSING")
  ) {
    // These account-level failures apply to every model, so surface one clear
    // error instead of silently degrading to per-model failures.
    throw reason;
  }

  const diag = sanitizedPromptErrorLog(reason, attemptedModelName);

  // Server log is codes and sanitized attempted model name only. Upstream
  // messages and DataForSEO charged-task errors can echo request paths,
  // prompts, or tokens; the client still sees only the generic message below.
  console.error(`ai-search.prompt-response.${model}.error`, diag);

  return {
    status: "error" as const,
    model,
    modelName: diag.attemptedModel,
    errorCode: "UPSTREAM_ERROR",
    upstreamStatusCode: diag.statusCode,
    upstreamErrorCode: diag.errorCode,
    message: "This model is temporarily unavailable. Please try again.",
  };
}
