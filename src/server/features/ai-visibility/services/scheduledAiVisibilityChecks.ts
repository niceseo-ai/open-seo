import { runQueuedManualAiVisibilityChecks } from "./manualAiVisibilityQueue";
import { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import {
  AI_VISIBILITY_DAILY_RUN_CAP,
  MAX_RUNS_PER_CONFIG_PER_DAY,
  countAiVisibilityRunsSince,
  dayAgoIso,
} from "@/server/features/ai-visibility/repositories/aiVisibilityRunCounts";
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

/** Back off failed scheduled runs: 1 h, then 2 h, then the regular slot. */
const SCHEDULED_RUN_FAILURE_BACKOFF_MS = 60 * 60 * 1000;

/**
 * Where a failed or discarded scheduled run goes next: 1 h, then 2 h, never
 * past the regular slot it was already claimed to. Fails closed: at the
 * per-config cap, or when the run history cannot be read, it keeps the slot.
 */
async function nextRunAfterFailure(
  configId: string,
  regularNextRunAt: string,
): Promise<string> {
  let recentRuns: number;
  try {
    recentRuns = await countAiVisibilityRunsSince(dayAgoIso(), configId);
  } catch (error) {
    console.error(
      `[cron] AI visibility run history unreadable for config ${configId}; no early retry`,
      error,
    );
    return regularNextRunAt;
  }
  if (recentRuns >= MAX_RUNS_PER_CONFIG_PER_DAY) return regularNextRunAt;
  const retryAt =
    Date.now() + SCHEDULED_RUN_FAILURE_BACKOFF_MS * Math.max(1, recentRuns);
  return new Date(
    Math.min(retryAt, Date.parse(regularNextRunAt)),
  ).toISOString();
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

  // Fail closed: an unreadable count starts no paid run. Caught here, not
  // thrown, so the Sam loop scheduler after this one still runs.
  let runBudget = 0;
  try {
    runBudget =
      AI_VISIBILITY_DAILY_RUN_CAP -
      (await countAiVisibilityRunsSince(dayAgoIso()));
  } catch (error) {
    console.error(
      "[cron] AI visibility daily run count unreadable; starting no runs",
      error,
    );
  }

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

  // runBudget and the per-config count below only skip doomed claims. The
  // binding caps are admitAiVisibilityRun's atomic check, which every trigger,
  // including the manual queue above, passes before any paid call.
  let started = 0;
  let skippedFree = 0;
  let skippedNoPrompts = 0;
  let skippedOffWeek = 0;
  let alreadyRunning = 0;
  let planCheckErrors = 0;
  let runErrors = 0;
  let runsAttempted = 0;
  let stoppedByRunCap = false;
  let skippedConfigCap = 0;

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

      // Unclaimed configs stay due and run once the rolling day frees room.
      if (runsAttempted >= runBudget) {
        stoppedByRunCap = true;
        break;
      }

      // At its own cap the config stays due, unclaimed. An unreadable count
      // throws to the catch below: no claim, no run.
      if (
        (await countAiVisibilityRunsSince(dayAgoIso(), config.id)) >=
        MAX_RUNS_PER_CONFIG_PER_DAY
      ) {
        skippedConfigCap++;
        continue;
      }

      const claimed = await AiVisibilityRepository.claimDueConfig({
        configId: config.id,
        projectId: config.projectId,
        observedNextRunAt,
        nextRunAt,
      });
      if (!claimed) continue;
      runsAttempted++;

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
        // Retry early (capped) instead of waiting a full weekly/monthly
        // interval. CAS on the value we claimed to, like every other scheduler
        // write, so a concurrent schedule change is never clobbered.
        await AiVisibilityRepository.claimDueConfig({
          configId: config.id,
          projectId: config.projectId,
          observedNextRunAt: nextRunAt,
          nextRunAt: await nextRunAfterFailure(config.id, nextRunAt),
        });
        console.error(
          `[cron] AI visibility check failed for config ${config.id}:`,
          err,
        );
        continue;
      }

      if (result.ok) {
        if (result.outcome === "capped") {
          // Refused before any spend: give the slot back so it stays due.
          stoppedByRunCap = true;
          await AiVisibilityRepository.claimDueConfig({
            configId: config.id,
            projectId: config.projectId,
            observedNextRunAt: nextRunAt,
            nextRunAt: observedNextRunAt,
          });
          continue;
        }
        if (result.outcome === "failed") {
          // Stopped early (e.g. first-prompt canary failure): do not schedule
          // an automatic 1h/2h retry that would re-spend on a broken engine.
          runErrors++;
          continue;
        }
        if (result.outcome === "reclaimed") {
          // Results were discarded — retry soon instead of losing the interval.
          runErrors++;
          await AiVisibilityRepository.claimDueConfig({
            configId: config.id,
            projectId: config.projectId,
            observedNextRunAt: nextRunAt,
            nextRunAt: await nextRunAfterFailure(config.id, nextRunAt),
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
    planCheckErrors + runErrors > 0 || stoppedByRunCap
      ? console.error
      : console.log;
  logSummary({
    event: "ai_visibility_scheduler_summary",
    candidates: dueConfigs.length,
    started,
    runsAttempted,
    runBudget,
    stoppedByRunCap,
    skippedConfigCap,
    skippedFree,
    skippedNoPrompts,
    skippedOffWeek,
    alreadyRunning,
    planCheckErrors,
    runErrors,
    jevSpendUsd: nameBudget.spentUsd,
  });
}
