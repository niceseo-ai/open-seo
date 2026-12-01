import { and, count, eq, gte, sql } from "drizzle-orm";
import { db } from "@/db";
import { runCountGatedWrite } from "@/db/countGatedWrite";
import { aiVisibilityRuns } from "@/db/schema";

/**
 * Paid runs (any trigger) the whole estate may start in a rolling day. Mirrors
 * the Sam loop daily run cap. Fits a day on which every tracker is due, plus
 * retries, up to ~50 trackers; past that, make it an env var like
 * SAM_LOOP_DAILY_RUN_CAP.
 */
export const AI_VISIBILITY_DAILY_RUN_CAP = 100;
/** Paid runs (any trigger) one config may start in a rolling day. */
export const MAX_RUNS_PER_CONFIG_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export function dayAgoIso(): string {
  return new Date(Date.now() - DAY_MS).toISOString();
}

/**
 * AI visibility runs of any trigger started since `sinceIso`, optionally for
 * one config. started_at is set by admitAiVisibilityRun just before the first
 * paid call, so the count includes runs that spent and then failed, and skips
 * queued or held rows that never spent. Lives beside AiVisibilityRepository to
 * keep that file under the file-size limit.
 */
export async function countAiVisibilityRunsSince(
  sinceIso: string,
  configId?: string,
): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(aiVisibilityRuns)
    .where(
      and(
        gte(aiVisibilityRuns.startedAt, sinceIso),
        configId ? eq(aiVisibilityRuns.configId, configId) : undefined,
      ),
    );
  return Number(row?.value ?? 0);
}

/**
 * Move a pending run to running only while the rolling day has room under both
 * the estate cap and the per-config cap. The counts and the claim are one
 * statement, so overlapping workers cannot both take the last slot; on
 * Postgres runCountGatedWrite also holds a transaction lock. False means no
 * paid call may start: the run was reclaimed or a cap is full. Throws (fails
 * closed) when the store is down.
 */
export async function admitAiVisibilityRun(input: {
  runId: string;
  configId: string;
  startedAt: string;
}): Promise<boolean> {
  const since = dayAgoIso();
  const query = sql`update ${aiVisibilityRuns} set status = 'running', started_at = ${input.startedAt}
    where id = ${input.runId} and status = 'pending'
    and (select count(*) from ${aiVisibilityRuns} where ${aiVisibilityRuns.startedAt} >= ${since}) < ${AI_VISIBILITY_DAILY_RUN_CAP}
    and (select count(*) from ${aiVisibilityRuns} where ${aiVisibilityRuns.configId} = ${input.configId} and ${aiVisibilityRuns.startedAt} >= ${since}) < ${MAX_RUNS_PER_CONFIG_PER_DAY}
    returning id`;
  // Lock key distinct from the Sam loop admission lock (734629105).
  return (await runCountGatedWrite(734629106, query)) > 0;
}
