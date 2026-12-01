import { runQueuedManualAiVisibilityChecks } from "./manualAiVisibilityQueue";
import { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import { reconcileStaleAiVisibilityRuns } from "@/server/features/ai-visibility/services/aiVisibilityReconciler";
import { decideSweep } from "@/server/features/ai-visibility/services/aiVisibilitySweep";
import { WEEKLY_JEV_CAP_USD } from "@/server/features/ai-visibility/services/brandNameDecision";
import { runAiVisibilityCheck } from "@/server/features/ai-visibility/services/runAiVisibilityCheck";
import { customerHasPaidPlan } from "@/server/billing/subscription";
import { isHostedServerAuthMode } from "@/server/lib/runtime-env";
import {
  computeNextRunAt,
  isScheduledAiVisibilityInterval,
} from "@/shared/ai-visibility";

/** Back off failed scheduled runs so the interval is not lost to a hot loop. */
const SCHEDULED_RUN_FAILURE_BACKOFF_MS = 60 * 60 * 1000;

function scheduleRetryAfterFailure(): string {
  return new Date(Date.now() + SCHEDULED_RUN_FAILURE_BACKOFF_MS).toISOString();
}

export async function runScheduledAiVisibilityChecks(_env: Env) {
  await reconcileStaleAiVisibilityRuns();
  const nameBudget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD };
  try {
    await runQueuedManualAiVisibilityChecks(nameBudget);
  } catch (error) {
    console.error(
      "[cron] Manual AI queue could not finish; scheduled checks will still be evaluated",
      error,
    );
  }

  const nowIso = new Date().toISOString();
  const dueConfigs =
    await AiVisibilityRepository.getDueConfigsWithOrganization(nowIso);
  if (dueConfigs.length === 0) return;

  const isHosted = await isHostedServerAuthMode();
  const paidPlanChecks = new Map<string, Promise<boolean>>();
  const checkPaidPlan = (organizationId: string) => {
    let check = paidPlanChecks.get(organizationId);
    if (!check) {
      check = customerHasPaidPlan(organizationId, { retryDenied: true });
      paidPlanChecks.set(organizationId, check);
    }
    return check;
  };

  // The same cap also covers manually queued work processed above.
  let started = 0;
  let skippedFree = 0;
  let skippedNoPrompts = 0;
  let skippedOffWeek = 0;
  let alreadyRunning = 0;
  let planCheckErrors = 0;
  let runErrors = 0;

  for (const config of dueConfigs) {
    try {
      const interval = isScheduledAiVisibilityInterval(config.scheduleInterval)
        ? config.scheduleInterval
        : null;
      if (!interval || !config.nextRunAt) continue;

      const observedNextRunAt = config.nextRunAt;
      const nextRunAt = computeNextRunAt(interval, observedNextRunAt);

      // Legacy weekly rows run a full sweep on their slot week only (no pulse).
      const sweep = decideSweep({
        scheduleInterval: interval,
        configId: config.id,
        now: new Date(),
        lastRunAt: config.lastRunAt,
      });
      if (sweep === "skip") {
        const claimed = await AiVisibilityRepository.claimDueConfig({
          configId: config.id,
          projectId: config.projectId,
          observedNextRunAt,
          nextRunAt,
        });
        if (claimed) skippedOffWeek++;
        continue;
      }

      const activePrompts =
        await AiVisibilityRepository.getActivePromptsForConfig(config.id);
      if (activePrompts.length === 0) {
        const claimed = await AiVisibilityRepository.claimDueConfig({
          configId: config.id,
          projectId: config.projectId,
          observedNextRunAt,
          nextRunAt,
        });
        if (claimed) skippedNoPrompts++;
        continue;
      }

      let hasPaidPlan = true;
      if (isHosted) {
        try {
          hasPaidPlan = await checkPaidPlan(config.organizationId);
        } catch (err) {
          console.error(
            `[cron] AI visibility plan check failed for config ${config.id}:`,
            err,
          );
          planCheckErrors++;
          continue;
        }
      }

      if (!hasPaidPlan) {
        const claimed = await AiVisibilityRepository.claimDueConfig({
          configId: config.id,
          projectId: config.projectId,
          observedNextRunAt,
          nextRunAt,
        });
        if (claimed) skippedFree++;
        continue;
      }

      const claimed = await AiVisibilityRepository.claimDueConfig({
        configId: config.id,
        projectId: config.projectId,
        observedNextRunAt,
        nextRunAt,
      });
      if (!claimed) continue;

      let result;
      try {
        result = await runAiVisibilityCheck({
          configId: config.id,
          projectId: config.projectId,
          billingCustomer: {
            userId: "system",
            userEmail: "system@openseo.so",
            organizationId: config.organizationId,
            projectId: config.projectId,
          },
          trigger: "scheduled",
          nameBudget,
        });
      } catch (err) {
        runErrors++;
        // Retry in one hour instead of waiting a full weekly/monthly interval.
        // CAS on the value we claimed to, like every other scheduler write, so
        // a concurrent schedule change is never clobbered.
        await AiVisibilityRepository.claimDueConfig({
          configId: config.id,
          projectId: config.projectId,
          observedNextRunAt: nextRunAt,
          nextRunAt: scheduleRetryAfterFailure(),
        });
        console.error(
          `[cron] AI visibility check failed for config ${config.id}:`,
          err,
        );
        continue;
      }

      if (result.ok) {
        if (result.outcome === "reclaimed") {
          // Results were discarded — retry soon instead of losing the interval.
          runErrors++;
          await AiVisibilityRepository.claimDueConfig({
            configId: config.id,
            projectId: config.projectId,
            observedNextRunAt: nextRunAt,
            nextRunAt: scheduleRetryAfterFailure(),
          });
          continue;
        }
        started++;
        continue;
      }

      alreadyRunning++;
      await AiVisibilityRepository.claimDueConfig({
        configId: config.id,
        projectId: config.projectId,
        observedNextRunAt: nextRunAt,
        nextRunAt: observedNextRunAt,
      });
    } catch (err) {
      runErrors++;
      console.error(
        `[cron] Error processing AI visibility config ${config.id}:`,
        err,
      );
    }
  }

  const logSummary =
    planCheckErrors + runErrors > 0 ? console.error : console.log;
  logSummary({
    event: "ai_visibility_scheduler_summary",
    candidates: dueConfigs.length,
    started,
    skippedFree,
    skippedNoPrompts,
    skippedOffWeek,
    alreadyRunning,
    planCheckErrors,
    runErrors,
    jevSpendUsd: nameBudget.spentUsd,
  });
}
