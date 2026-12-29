import { AppError } from "@/server/lib/errors";
import { nameVerdict, type NameVerdict } from "./aiVisibilityPromptResults";
import type {
  BrandLookupResult,
  PromptExplorerModel,
  PromptExplorerResult,
} from "@/types/schemas/ai-search";

/**
 * Exact confinement boundary for the guarded TWA Set 43 manual 10x4 run.
 * Keeps every other client, config, prompt set, engine set, and scheduled run
 * strictly unchanged.
 */
export const TWA_SET43_GUARD_PROJECT_ID =
  "66deab65-740d-4144-959e-24f24420e428";
export const TWA_SET43_GUARD_CONFIG_ID = "b28afed6-b68c-4a4c-b5c2-a8bf85f8bfbd";
export const TWA_SET43_GUARD_PROMPT_SET_VERSION = 43;
export const TWA_SET43_GUARD_PROMPT_COUNT = 10;
export const TWA_SET43_GUARD_MODELS: readonly PromptExplorerModel[] = [
  "chat_gpt",
  "claude",
  "gemini",
  "perplexity",
];

/** Run detail shape and the pure scoring and cost helpers for one run. */
export type RunDetail = {
  source: "dataforseo_llm_mentions";
  sweep: "full";
  models: PromptExplorerModel[];
  promptsAttempted: number;
  /** Questions left out of promptsChecked because a name check was undecided. */
  promptsUndecided: number;
  jevSpendUsd: number;
  abortedAfterFirstPrompt?: boolean;
  firstPromptFailedModels?: PromptExplorerModel[];
  incompletePromptsCount?: number;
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

// A provider hiccup ("model temporarily unavailable") leaves no usable answer
// for a question. Ask once more; a retry that also fails or throws keeps the
// first result. Each retry is one more paid call, counted in the cost note.
export async function exploreWithOneRetry(
  ask: () => Promise<PromptExplorerResult>,
): Promise<{ explorer: PromptExplorerResult; retried: boolean }> {
  const explorer = await ask();
  if (nameVerdict(explorer.results) !== "no_answer") {
    return { explorer, retried: false };
  }
  try {
    const retry = await ask();
    const usable = nameVerdict(retry.results) !== "no_answer";
    return { explorer: usable ? retry : explorer, retried: true };
  } catch {
    return { explorer, retried: true };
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

export function isGuardedTwaSet43ManualRun(
  config: {
    id: string;
    projectId: string;
    promptSetVersion: number;
    scheduleInterval: string;
  },
  trigger: "manual" | "scheduled",
  activePromptCount: number,
  explorerModels: readonly PromptExplorerModel[],
): boolean {
  if (
    config.projectId !== TWA_SET43_GUARD_PROJECT_ID ||
    config.id !== TWA_SET43_GUARD_CONFIG_ID
  ) {
    return false;
  }
  if (config.promptSetVersion !== TWA_SET43_GUARD_PROMPT_SET_VERSION) {
    return false;
  }
  if (trigger !== "manual" || config.scheduleInterval !== "manual") {
    return false;
  }
  if (activePromptCount !== TWA_SET43_GUARD_PROMPT_COUNT) return false;
  if (explorerModels.length !== TWA_SET43_GUARD_MODELS.length) {
    return false;
  }
  const present = new Set(explorerModels);
  return TWA_SET43_GUARD_MODELS.every((model) => present.has(model));
}

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;

export function sanitizeSavedPromptError(error: unknown): string {
  if (error instanceof AppError && SAFE_ERROR_CODE_RE.test(error.code)) {
    return error.code;
  }
  return "UPSTREAM_ERROR";
}

export function formatRunErrorMessage(
  error: unknown,
  sanitize: boolean,
  fallback: string,
): string {
  if (sanitize) return sanitizeSavedPromptError(error);
  return error instanceof Error ? error.message : fallback;
}

export function sanitizePromptResultsForFailure(
  prompts: RunDetail["prompts"],
): RunDetail["prompts"] {
  return prompts.map((entry) => ({
    ...entry,
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    results: entry.results.map((row) =>
      row.status === "error"
        ? {
            status: "error" as const,
            model: row.model,
            errorCode: "UPSTREAM_ERROR" as const,
            message: "Model check failed.",
          }
        : row,
    ),
  }));
}

export function findIncompletePromptEngines(
  promptEntry: RunDetail["prompts"][number] | undefined,
  requiredModels: readonly PromptExplorerModel[],
): { failedModels: PromptExplorerModel[]; reasons: string[] } {
  if (!promptEntry) {
    return {
      failedModels: [...requiredModels],
      reasons: requiredModels.map((model) => `${model}:missing_prompt`),
    };
  }
  if (promptEntry.error) {
    return {
      failedModels: [...requiredModels],
      reasons: requiredModels.map((model) => `${model}:prompt_exception`),
    };
  }
  const failedModels: PromptExplorerModel[] = [];
  const reasons: string[] = [];
  for (const model of requiredModels) {
    const matching = promptEntry.results.filter((row) => row.model === model);
    if (matching.length === 0) {
      failedModels.push(model);
      reasons.push(`${model}:missing`);
      continue;
    }
    if (matching.length > 1) {
      failedModels.push(model);
      reasons.push(`${model}:duplicate`);
      continue;
    }
    const row = matching[0];
    if (row.status !== "success") {
      failedModels.push(model);
      reasons.push(`${model}:error`);
      continue;
    }
    if (typeof row.text !== "string" || row.text.trim().length === 0) {
      failedModels.push(model);
      reasons.push(`${model}:empty_answer`);
      continue;
    }
    if (
      typeof row.modelName !== "string" ||
      row.modelName.trim().length === 0
    ) {
      failedModels.push(model);
      reasons.push(`${model}:missing_model_name`);
    }
  }
  return { failedModels, reasons };
}

export function summarizeIncompleteRun(input: {
  phase: "q1_stop" | "incomplete_run";
  totalPrompts: number;
  failedPrompts: Array<{ promptIndex: number; reasons: string[] }>;
}): string {
  const details = input.failedPrompts
    .map(
      ({ promptIndex, reasons }) =>
        `Q${promptIndex + 1} (${reasons.join(", ")})`,
    )
    .join("; ");
  if (input.phase === "q1_stop") {
    return `Stopped before question 2: ${details}`;
  }
  return `Run incomplete (${input.failedPrompts.length}/${input.totalPrompts} prompts): ${details}`;
}

export function isIncompletePrompt(
  promptEntry: RunDetail["prompts"][number] | undefined,
  requiredModels: readonly PromptExplorerModel[],
): boolean {
  return (
    findIncompletePromptEngines(promptEntry, requiredModels).failedModels
      .length > 0
  );
}

export function checkGuardedRunFailure(input: {
  phase: "q1_stop" | "incomplete_run";
  totalPrompts: number;
  explorerModels: PromptExplorerModel[];
  promptExplorerCalls: number;
  promptRetries: number;
  jevSpendUsd: number;
  brandLookupBlock: RunDetail["brandLookup"];
  skipBrandLookup: boolean;
  promptResults: RunDetail["prompts"];
}) {
  let failedPrompts: Array<{ promptIndex: number; reasons: string[] }>;
  if (input.phase === "q1_stop") {
    const q1 = findIncompletePromptEngines(
      input.promptResults[0],
      input.explorerModels,
    );
    failedPrompts =
      q1.failedModels.length > 0
        ? [{ promptIndex: 0, reasons: q1.reasons }]
        : [];
  } else {
    failedPrompts = findIncompleteRunPrompts(
      input.promptResults,
      input.totalPrompts,
      input.explorerModels,
    );
  }
  if (failedPrompts.length === 0) return null;
  return buildGuardedFailureUpdate({ ...input, failedPrompts });
}

function findIncompleteRunPrompts(
  promptResults: RunDetail["prompts"],
  totalPrompts: number,
  requiredModels: readonly PromptExplorerModel[],
): Array<{ promptIndex: number; reasons: string[] }> {
  const failedPrompts: Array<{ promptIndex: number; reasons: string[] }> = [];
  for (let i = 0; i < totalPrompts; i++) {
    const check = findIncompletePromptEngines(promptResults[i], requiredModels);
    if (check.failedModels.length > 0) {
      failedPrompts.push({ promptIndex: i, reasons: check.reasons });
    }
  }
  return failedPrompts;
}

export function buildGuardedFailureUpdate(input: {
  phase: "q1_stop" | "incomplete_run";
  totalPrompts: number;
  failedPrompts: Array<{ promptIndex: number; reasons: string[] }>;
  explorerModels: PromptExplorerModel[];
  promptExplorerCalls: number;
  promptRetries: number;
  jevSpendUsd: number;
  brandLookupBlock: RunDetail["brandLookup"];
  skipBrandLookup: boolean;
  promptResults: RunDetail["prompts"];
}) {
  const firstPromptFailedModels =
    input.phase === "q1_stop"
      ? findIncompletePromptEngines(
          input.promptResults[0],
          input.explorerModels,
        ).failedModels
      : undefined;
  const detail: RunDetail = {
    source: "dataforseo_llm_mentions",
    sweep: "full",
    models: input.explorerModels,
    promptsAttempted: input.promptExplorerCalls,
    promptsUndecided: 0,
    jevSpendUsd: input.jevSpendUsd,
    ...(input.phase === "q1_stop"
      ? {
          abortedAfterFirstPrompt: true,
          firstPromptFailedModels,
        }
      : {}),
    incompletePromptsCount: input.failedPrompts.length,
    brandLookup: input.brandLookupBlock,
    brandLookupSkipped: input.skipBrandLookup,
    prompts: sanitizePromptResultsForFailure(input.promptResults),
  };
  return {
    status: "failed" as const,
    finishedAt: new Date().toISOString(),
    error: summarizeIncompleteRun({
      phase: input.phase,
      totalPrompts: input.totalPrompts,
      failedPrompts: input.failedPrompts,
    }),
    detail: JSON.stringify(detail),
    costNote: buildCostNote({
      promptExplorerCalls: input.promptExplorerCalls + input.promptRetries,
      models: input.explorerModels,
      skipBrandLookup: input.skipBrandLookup,
    }),
  };
}
