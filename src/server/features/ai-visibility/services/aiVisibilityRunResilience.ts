import { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import {
  isKnownLlmModelName,
  resolveLatestLlmModelName,
} from "@/server/lib/dataforseo/llm-models";
import {
  buildCostNote,
  extractResolvedModelsFromDetail,
  summarizeFirstPromptFailures,
  type ResolvedLlmModelMap,
  type RunDetail,
} from "./aiVisibilityRunDetail";
import type { PromptExplorerModel } from "@/types/schemas/ai-search";

export const ALL_FOUR_ENGINES_COUNT = 4;

export type PinnedModelPreflightResult =
  | { ok: true; resolvedModels: ResolvedLlmModelMap }
  | {
      ok: false;
      resolvedModels: ResolvedLlmModelMap;
      failedModels: PromptExplorerModel[];
    };

/**
 * Preflights ALL requested engines against DataForSEO's free web-search model
 * catalogs BEFORE any paid dispatch (brandLookup or LLM prompts). Explicit
 * overrides must pass live catalog validation; baseline pins from the latest
 * completed same-version run are reused when still valid, otherwise upgraded
 * from the live catalog. If ANY requested engine fails preflight, returns
 * `{ ok: false, failedModels }` so the run aborts at $0.
 */
export async function resolvePinnedModelsForRun(args: {
  configId: string;
  promptSetVersion: number;
  explorerModels: PromptExplorerModel[];
  explicitPinnedModels?: ResolvedLlmModelMap;
}): Promise<PinnedModelPreflightResult> {
  if (args.explorerModels.length === 0) {
    return { ok: true, resolvedModels: {} };
  }

  let baselinePinned: ResolvedLlmModelMap | null = null;
  if (
    !args.explicitPinnedModels &&
    typeof AiVisibilityRepository.getLatestCompletedRunForConfig === "function"
  ) {
    const previous =
      await AiVisibilityRepository.getLatestCompletedRunForConfig(
        args.configId,
      );
    if (previous && previous.promptSetVersion === args.promptSetVersion) {
      baselinePinned = extractResolvedModelsFromDetail(previous.detail);
    }
  }

  const resolvedModels: ResolvedLlmModelMap = {};
  const failedModels: PromptExplorerModel[] = [];

  for (const slug of args.explorerModels) {
    const explicitOverride = args.explicitPinnedModels?.[slug];
    if (explicitOverride !== undefined) {
      const valid = await isKnownLlmModelName(slug, explicitOverride, {
        requireWebSearch: true,
      });
      if (valid) {
        resolvedModels[slug] = explicitOverride;
      } else {
        failedModels.push(slug);
      }
      continue;
    }

    const baselineCandidate = baselinePinned?.[slug];
    if (
      baselineCandidate &&
      (await isKnownLlmModelName(slug, baselineCandidate, {
        requireWebSearch: true,
      }))
    ) {
      resolvedModels[slug] = baselineCandidate;
      continue;
    }

    try {
      resolvedModels[slug] = await resolveLatestLlmModelName(slug);
    } catch {
      failedModels.push(slug);
    }
  }

  if (failedModels.length > 0) {
    return { ok: false, resolvedModels, failedModels };
  }
  return { ok: true, resolvedModels };
}

export async function recordCatalogPreflightStop(args: {
  runId: string;
  explorerModels: PromptExplorerModel[];
  resolvedModels: ResolvedLlmModelMap;
  failedModels: PromptExplorerModel[];
  skipBrandLookup: boolean;
}): Promise<"failed" | "reclaimed"> {
  const reason = `Stopped before paid dispatch: free model catalog preflight failed for ${args.failedModels.join(", ")}`;
  const detail: RunDetail = {
    source: "dataforseo_llm_mentions",
    sweep: "full",
    models: args.explorerModels,
    ...(Object.keys(args.resolvedModels).length > 0
      ? { resolvedModels: args.resolvedModels }
      : {}),
    preflightFailedModels: args.failedModels,
    promptsAttempted: 0,
    promptsUndecided: 0,
    jevSpendUsd: 0,
    brandLookup: null,
    brandLookupSkipped: args.skipBrandLookup,
    prompts: [],
  };
  const recorded = await AiVisibilityRepository.updateRunIfInFlight(
    args.runId,
    {
      status: "failed",
      finishedAt: new Date().toISOString(),
      error: reason,
      detail: JSON.stringify(detail),
      costNote: buildCostNote({
        promptExplorerCalls: 0,
        models: args.explorerModels,
        skipBrandLookup: args.skipBrandLookup,
      }),
    },
    { requireRunning: true },
  );
  if (!recorded) {
    console.log(
      `AI visibility: run ${args.runId} was reclaimed before catalog preflight stop`,
    );
    return "reclaimed";
  }
  return "failed";
}

export function firstPromptFailedEngines(
  firstPrompt: RunDetail["prompts"][number] | undefined,
  explorerModels: PromptExplorerModel[],
): PromptExplorerModel[] {
  const results = firstPrompt?.results ?? [];
  const failed = explorerModels.filter(
    (model) =>
      !results.some((row) => row.model === model && row.status === "success"),
  );
  if (failed.length > 0) return failed;
  return firstPrompt?.error ? [...explorerModels] : [];
}

export async function recordFirstPromptStop(args: {
  runId: string;
  explorerModels: PromptExplorerModel[];
  resolvedModels: ResolvedLlmModelMap;
  failedModels: PromptExplorerModel[];
  promptResults: RunDetail["prompts"];
  promptExplorerCalls: number;
  promptRetries: number;
  jevSpendUsd: number;
  brandLookup: RunDetail["brandLookup"];
  skipBrandLookup: boolean;
}): Promise<"failed" | "reclaimed"> {
  const firstResults = args.promptResults[0]?.results ?? [];
  const reason = summarizeFirstPromptFailures(args.failedModels, firstResults);
  const abortedDetail: RunDetail = {
    source: "dataforseo_llm_mentions",
    sweep: "full",
    models: args.explorerModels,
    ...(Object.keys(args.resolvedModels).length > 0
      ? { resolvedModels: args.resolvedModels }
      : {}),
    abortedAfterFirstPrompt: true,
    firstPromptFailedModels: args.failedModels,
    promptsAttempted: args.promptExplorerCalls,
    promptsUndecided: 0,
    jevSpendUsd: args.jevSpendUsd,
    brandLookup: args.brandLookup,
    brandLookupSkipped: args.skipBrandLookup,
    prompts: args.promptResults,
  };
  const recorded = await AiVisibilityRepository.updateRunIfInFlight(
    args.runId,
    {
      status: "failed",
      finishedAt: new Date().toISOString(),
      error: reason,
      detail: JSON.stringify(abortedDetail),
      costNote: buildCostNote({
        promptExplorerCalls: args.promptExplorerCalls + args.promptRetries,
        models: args.explorerModels,
        skipBrandLookup: args.skipBrandLookup,
      }),
    },
    { requireRunning: true },
  );
  if (!recorded) {
    console.log(
      `AI visibility: run ${args.runId} was reclaimed before first-prompt stop`,
    );
    return "reclaimed";
  }
  return "failed";
}
