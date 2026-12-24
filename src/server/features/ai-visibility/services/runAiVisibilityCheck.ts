import { aiVisibilityRequestFingerprint } from "./manualAiVisibilityQueueContract";
import { pausedScheduledSeoProjects } from "@/server/features/projects/services/scheduledSeoPauses";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import { getBrandLookup } from "@/server/features/ai-search/services/brandLookup";
import { explorePrompt } from "@/server/features/ai-search/services/promptExplorer";
import {
  JEV_BUDGET_WINDOW_MS,
  WEEKLY_JEV_CAP_USD,
  gradeAnswerName,
  type JevLedger,
  type NameBudget,
} from "@/server/features/ai-visibility/services/brandNameDecision";
import { askJevNamed } from "@/server/features/ai-visibility/services/jevBrandName";
import { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import { admitAiVisibilityRun } from "@/server/features/ai-visibility/repositories/aiVisibilityRunCounts";
import {
  AiVisibilityManagementService,
  type AiVisibilityCheckTrigger,
  type AiVisibilityCheckTriggerResult,
} from "@/server/features/ai-visibility/services/AiVisibilityManagementService";
import {
  beginAiVisibilityRun,
  failRunIfActive,
} from "@/server/features/ai-visibility/services/aiVisibilityRunGuards";
import { ProjectRepository } from "@/server/features/projects/repositories/ProjectRepository";
import { AppError } from "@/server/lib/errors";
import {
  brandLookupPlatforms,
  parseCompetitorsJson,
  parsePlatformsJson,
  promptExplorerModelsForPlatforms,
} from "@/shared/ai-visibility";
import { sumMentionsForPlatforms } from "@/shared/ai-visibility-mentions";
import {
  buildCostNote,
  countPrompts,
  exploreWithPerModel5xxRetry,
  sanitizeSavedPromptError,
  sanitizeSavedRunError,
  targetSharePct,
  type ResolvedLlmModelMap,
  type RunDetail,
} from "./aiVisibilityRunDetail";
import {
  ALL_FOUR_ENGINES_COUNT,
  firstPromptFailedEngines,
  recordCatalogPreflightStop,
  recordFirstPromptStop,
  resolvePinnedModelsForRun,
} from "./aiVisibilityRunResilience";
import type {
  PromptExplorerModel,
  PromptExplorerResult,
} from "@/types/schemas/ai-search";

/**
 * The scheduler builds a fresh budget every tick, so on its own the "weekly"
 * cap reset every 5 minutes. This run's row is the durable ledger: each Jev
 * call is reserved on it before it is made, against every run started in the
 * window, so concurrent ticks and runs that fail after a call still count.
 */
function runJevLedger(runId: string, capUsd: number): JevLedger {
  return {
    reserve: (usd) =>
      AiVisibilityRepository.addRunJevSpend({
        runId,
        usd,
        capUsd,
        sinceIso: new Date(Date.now() - JEV_BUDGET_WINDOW_MS).toISOString(),
      }),
    settle: (usd) => AiVisibilityRepository.addRunJevSpend({ runId, usd }),
  };
}

async function applyNameGrades(
  results: PromptExplorerResult["results"],
  brand: string,
  website: string,
  budget: NameBudget,
  ledger: JevLedger,
): Promise<void> {
  for (const row of results) {
    // Older fixtures omit `text`. Leave their stored flag alone.
    if (row.status !== "success" || typeof row.text !== "string") continue;
    const grade = await gradeAnswerName({
      brand,
      website,
      text: row.text,
      askJev: askJevNamed,
      budget,
      ledger,
    });
    row.brandMentioned = grade.named;
    row.nameProbability = grade.p;
    row.nameUnsure = grade.unsure;
    row.nameSource = grade.source;
  }
}

export async function executeAiVisibilityRun(input: {
  runId: string;
  configId: string;
  projectId: string;
  billingCustomer: BillingCustomerContext;
  nameBudget: NameBudget;
  trigger: AiVisibilityCheckTrigger;
  expectedFingerprint?: string;
  expectedPromptSetVersion?: number;
  pinnedModels?: ResolvedLlmModelMap;
}): Promise<"completed" | "failed" | "reclaimed" | "capped"> {
  const config = await AiVisibilityManagementService.getValidatedConfig(
    input.configId,
    input.projectId,
  );
  const project = await ProjectRepository.getProjectForOrganization(
    input.projectId,
    input.billingCustomer.organizationId,
  );
  if (!project) {
    throw new AppError("NOT_FOUND", "Project not found");
  }

  const platforms = parsePlatformsJson(config.platforms);
  const skipBrandLookup = Boolean(config.skipBrandLookup);
  const activePrompts = await AiVisibilityRepository.getActivePromptsForConfig(
    input.configId,
  );
  if (input.expectedFingerprint) {
    if (
      config.promptSetVersion !== input.expectedPromptSetVersion ||
      !config.isActive ||
      !activePrompts.length ||
      pausedScheduledSeoProjects(new Date().toISOString()).includes(
        input.projectId,
      )
    ) {
      throw new AppError(
        "VALIDATION_ERROR",
        "Queued AI visibility check is held",
      );
    }
    const current = await aiVisibilityRequestFingerprint({
      config,
      project,
      prompts: activePrompts,
    });
    if (current !== input.expectedFingerprint)
      throw new AppError(
        "VALIDATION_ERROR",
        "AI visibility settings changed after the check was queued",
      );
  }

  // Atomic admission before any paid call: the pending -> running CAS also
  // checks the estate and per-config daily caps, for every trigger. A run the
  // reconciler reclaimed stays reclaimed; a capped run is failed unspent. An
  // unreadable store throws here, before any spend.
  const admitted = await admitAiVisibilityRun({
    runId: input.runId,
    configId: input.configId,
    startedAt: new Date().toISOString(),
  });
  if (!admitted) {
    if (
      await AiVisibilityRepository.failPendingRun(
        input.runId,
        "AI visibility daily run cap reached; no paid call was made",
      )
    ) {
      console.warn(`AI visibility: run ${input.runId} refused by the run cap`);
      return "capped";
    }
    console.warn(
      `AI visibility: run ${input.runId} was reclaimed before it started`,
    );
    return "reclaimed";
  }

  try {
    const explorerModels = promptExplorerModelsForPlatforms(platforms);
    const preflight = await resolvePinnedModelsForRun({
      configId: input.configId,
      promptSetVersion: config.promptSetVersion,
      explorerModels,
      explicitPinnedModels: input.pinnedModels,
    });
    if (!preflight.ok) {
      return recordCatalogPreflightStop({
        runId: input.runId,
        explorerModels,
        resolvedModels: preflight.resolvedModels,
        failedModels: preflight.failedModels,
        skipBrandLookup,
      });
    }
    const resolvedModels = preflight.resolvedModels;
    const hasResolvedModels = Object.keys(resolvedModels).length > 0;

    let promptExplorerCalls = 0;
    let promptRetries = 0;
    // The budget can be shared by every config in a scheduled tick; this run
    // stores only what it spent itself.
    const jevSpentBefore = input.nameBudget.spentUsd;

    let brandLookupBlock: RunDetail["brandLookup"] = null;
    if (!skipBrandLookup) {
      const lookupPlatforms = brandLookupPlatforms(platforms);
      const brandLookup = await getBrandLookup(
        {
          projectId: input.projectId,
          query: config.brand,
          competitors: parseCompetitorsJson(config.competitors),
          locationCode: project.locationCode,
          languageCode: project.languageCode,
        },
        input.billingCustomer,
      );
      const filteredPlatformRows = brandLookup.perPlatform.filter((row) =>
        lookupPlatforms.includes(row.platform),
      );
      const mentionsSum = sumMentionsForPlatforms(brandLookup, lookupPlatforms);
      brandLookupBlock = {
        fetchedAt: brandLookup.fetchedAt,
        totalMentions: mentionsSum.total,
        partialMentions: mentionsSum.partialMentions,
        shareOfVoicePct: targetSharePct(brandLookup),
        perPlatform: filteredPlatformRows,
        topCitedSources: brandLookup.topPages.slice(0, 10),
      };
    }
    const promptResults: RunDetail["prompts"] = [];
    // Up to 10 prompts, each explorePrompt call isolated in try/catch so one
    // failure cannot abort the run. Models for one prompt run in parallel
    // inside explorePrompt, so a four-engine full sweep does not multiply the
    // wait. Only failed transient-5xx models are retried once per prompt; on a
    // 4-engine multi-prompt batch, any remaining error on prompt 1 stops the
    // batch immediately so prompts 2..N are never billed.
    for (
      let promptIndex = 0;
      promptIndex < activePrompts.length;
      promptIndex++
    ) {
      const trackedPrompt = activePrompts[promptIndex];
      if (!trackedPrompt) continue;
      if (explorerModels.length === 0) {
        promptResults.push({
          promptId: trackedPrompt.id,
          prompt: trackedPrompt.prompt,
          fetchedAt: null,
          results: [],
        });
        continue;
      }

      promptExplorerCalls += 1;
      try {
        const ask = (models: PromptExplorerModel[]) =>
          explorePrompt(
            {
              projectId: input.projectId,
              prompt: trackedPrompt.prompt,
              models,
              highlightBrand: config.brand,
              webSearch: true,
              ...(hasResolvedModels
                ? { modelNameOverrides: resolvedModels }
                : {}),
            },
            input.billingCustomer,
            // A tracker run must measure today's answers, never replay one
            // cached by a run inside the 7-day TTL (NIC-1008).
            { skipCacheRead: true },
          );
        const { explorer, retriedModels } = await exploreWithPerModel5xxRetry(
          ask,
          explorerModels,
        );
        if (retriedModels.length > 0) promptRetries += 1;
        await applyNameGrades(
          explorer.results,
          config.brand,
          project.domain ?? "",
          input.nameBudget,
          runJevLedger(input.runId, input.nameBudget.capUsd),
        );
        promptResults.push({
          promptId: trackedPrompt.id,
          prompt: trackedPrompt.prompt,
          fetchedAt: explorer.fetchedAt,
          results: explorer.results,
        });
      } catch (error) {
        promptResults.push({
          promptId: trackedPrompt.id,
          prompt: trackedPrompt.prompt,
          fetchedAt: null,
          error: sanitizeSavedPromptError(error),
          results: [],
        });
      }

      // Canary stop: on a 4-engine multi-question batch, stop after prompt 1
      // if any of the 4 engines still failed (after its bounded 5xx retry).
      if (
        promptIndex === 0 &&
        activePrompts.length > 1 &&
        explorerModels.length === ALL_FOUR_ENGINES_COUNT
      ) {
        const failedModels = firstPromptFailedEngines(
          promptResults[0],
          explorerModels,
        );
        if (failedModels.length > 0) {
          return recordFirstPromptStop({
            runId: input.runId,
            explorerModels,
            resolvedModels,
            failedModels,
            promptResults,
            promptExplorerCalls,
            promptRetries,
            jevSpendUsd: input.nameBudget.spentUsd - jevSpentBefore,
            brandLookup: brandLookupBlock,
            skipBrandLookup,
          });
        }
      }
    }

    const { promptsChecked, promptsUndecided, promptsWithBrand } =
      countPrompts(promptResults);

    const detail: RunDetail = {
      source: "dataforseo_llm_mentions",
      sweep: "full",
      models: explorerModels,
      ...(hasResolvedModels ? { resolvedModels } : {}),
      promptsAttempted: promptExplorerCalls,
      promptsUndecided,
      jevSpendUsd: input.nameBudget.spentUsd - jevSpentBefore,
      brandLookup: brandLookupBlock,
      brandLookupSkipped: skipBrandLookup,
      prompts: promptResults,
    };

    const finishedAt = new Date().toISOString();
    const completed = await AiVisibilityRepository.updateRunIfInFlight(
      input.runId,
      {
        status: "completed",
        finishedAt,
        totalMentions: detail.brandLookup?.totalMentions ?? null,
        shareOfVoicePct: detail.brandLookup?.shareOfVoicePct ?? null,
        promptsWithBrand,
        promptsChecked,
        detail: JSON.stringify(detail),
        costNote: buildCostNote({
          promptExplorerCalls: promptExplorerCalls + promptRetries,
          models: explorerModels,
          skipBrandLookup,
        }),
      },
      { requireRunning: true },
    );
    if (!completed) {
      console.log(
        `AI visibility: run ${input.runId} was reclaimed before completion`,
      );
      return "reclaimed";
    }

    await AiVisibilityRepository.updateConfig(input.configId, input.projectId, {
      lastRunAt: finishedAt,
    });
    return "completed";
  } catch (error) {
    await failRunIfActive(input.runId, sanitizeSavedRunError(error));
    throw error;
  }
}

export async function runAiVisibilityCheck(input: {
  configId: string;
  projectId: string;
  billingCustomer: BillingCustomerContext;
  trigger: AiVisibilityCheckTrigger;
  /** Shared across one weekly pass so the estate stays within the cap. */
  nameBudget?: NameBudget;
}): Promise<AiVisibilityCheckTriggerResult> {
  await AiVisibilityManagementService.requireAiVisibilityAccess(
    input.billingCustomer.organizationId,
  );

  const config = await AiVisibilityManagementService.getValidatedConfig(
    input.configId,
    input.projectId,
  );

  const begin = await beginAiVisibilityRun({
    configId: input.configId,
    projectId: input.projectId,
    promptSetVersion: config.promptSetVersion,
  });
  if (!begin.ok) return begin;

  try {
    const outcome = await executeAiVisibilityRun({
      runId: begin.runId,
      configId: input.configId,
      projectId: input.projectId,
      billingCustomer: input.billingCustomer,
      trigger: input.trigger,
      nameBudget: input.nameBudget ?? {
        spentUsd: 0,
        capUsd: WEEKLY_JEV_CAP_USD,
      },
    });
    return { ok: true, runId: begin.runId, outcome };
  } catch (error) {
    await AiVisibilityRepository.failPendingRun(
      begin.runId,
      sanitizeSavedRunError(error),
    );
    throw error;
  }
}
