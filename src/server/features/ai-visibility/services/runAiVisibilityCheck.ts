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
  checkGuardedRunFailure,
  countPrompts,
  exploreWithOneRetry,
  formatRunErrorMessage,
  isGuardedTwaSet43ManualRun,
  isIncompletePrompt,
  targetSharePct,
  type RunDetail,
} from "./aiVisibilityRunDetail";
import type { PromptExplorerResult } from "@/types/schemas/ai-search";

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
  ledger: JevLedger | null,
): Promise<void> {
  for (const row of results) {
    // Older fixtures omit `text`. Leave their stored flag alone.
    if (row.status !== "success" || typeof row.text !== "string") continue;
    const grade = await gradeAnswerName({
      brand,
      website,
      text: row.text,
      askJev: ledger ? askJevNamed : undefined,
      budget,
      ledger: ledger ?? undefined,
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

  const explorerModels = promptExplorerModelsForPlatforms(platforms);
  const guardedTwaSet43 = isGuardedTwaSet43ManualRun(
    config,
    input.trigger,
    activePrompts.length,
    explorerModels,
  );
  // Atomic admission before any paid call: the pending -> running CAS also
  // checks the estate and per-config daily caps, for every trigger. A run the
  // reconciler reclaimed stays reclaimed; a capped run is failed unspent. An
  // unreadable store throws here, before any spend.
  const admitted = await admitAiVisibilityRun({
    runId: input.runId,
    configId: input.configId,
    startedAt: new Date().toISOString(),
  }).catch(async (error: unknown) => {
    if (guardedTwaSet43) {
      await AiVisibilityRepository.failPendingRun(
        input.runId,
        formatRunErrorMessage(error, true, "AI visibility check failed"),
      );
    }
    throw error;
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
    // wait. Worst case is still about 20 sequential rounds (a question may be
    // asked twice), which fits the 60-minute stale threshold
    // (STALE_AI_VISIBILITY_RUN_MS).
    const guardedFail = async (
      phase: "q1_stop" | "incomplete_run",
    ): Promise<"failed" | "reclaimed" | null> => {
      const update = checkGuardedRunFailure({
        phase,
        totalPrompts: activePrompts.length,
        explorerModels,
        promptExplorerCalls,
        promptRetries,
        jevSpendUsd: input.nameBudget.spentUsd - jevSpentBefore,
        brandLookupBlock,
        skipBrandLookup,
        promptResults,
      });
      if (!update) return null;
      return (await AiVisibilityRepository.updateRunIfInFlight(
        input.runId,
        update,
        { requireRunning: true },
      ))
        ? "failed"
        : "reclaimed";
    };

    for (
      let promptIndex = 0;
      promptIndex < activePrompts.length;
      promptIndex++
    ) {
      const trackedPrompt = activePrompts[promptIndex];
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
      const isGuardedQ1 = guardedTwaSet43 && promptIndex === 0;
      try {
        const ask = () =>
          explorePrompt(
            {
              projectId: input.projectId,
              prompt: trackedPrompt.prompt,
              models: explorerModels,
              highlightBrand: config.brand,
              webSearch: true,
            },
            input.billingCustomer,
            // A tracker run must measure today's answers, never replay one
            // cached by a run inside the 7-day TTL (NIC-1008).
            { skipCacheRead: true },
          );
        const { explorer, retried } = isGuardedQ1
          ? { explorer: await ask(), retried: false }
          : await exploreWithOneRetry(ask);
        if (retried) promptRetries += 1;
        const entry = {
          promptId: trackedPrompt.id,
          prompt: trackedPrompt.prompt,
          fetchedAt: explorer.fetchedAt,
          results: explorer.results,
        };
        if (!(isGuardedQ1 && isIncompletePrompt(entry, explorerModels))) {
          await applyNameGrades(
            explorer.results,
            config.brand,
            project.domain ?? "",
            input.nameBudget,
            guardedTwaSet43
              ? null
              : runJevLedger(input.runId, input.nameBudget.capUsd),
          );
        }
        promptResults.push(entry);
      } catch (error) {
        promptResults.push({
          promptId: trackedPrompt.id,
          prompt: trackedPrompt.prompt,
          fetchedAt: null,
          error: formatRunErrorMessage(
            error,
            guardedTwaSet43,
            "Prompt explorer failed",
          ),
          results: [],
        });
      }
      if (isGuardedQ1) {
        const stopped = await guardedFail("q1_stop");
        if (stopped) return stopped;
      }
    }

    if (guardedTwaSet43) {
      const incomplete = await guardedFail("incomplete_run");
      if (incomplete) return incomplete;
    }

    const { promptsChecked, promptsUndecided, promptsWithBrand } =
      countPrompts(promptResults);

    const detail: RunDetail = {
      source: "dataforseo_llm_mentions",
      sweep: "full",
      models: explorerModels,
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
    await failRunIfActive(
      input.runId,
      formatRunErrorMessage(
        error,
        guardedTwaSet43,
        "AI visibility check failed",
      ),
    );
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
    const message =
      error instanceof Error ? error.message : "AI visibility check failed";
    await AiVisibilityRepository.failPendingRun(begin.runId, message);
    throw error;
  }
}
