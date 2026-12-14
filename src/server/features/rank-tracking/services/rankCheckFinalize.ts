import { RankTrackingRepository } from "@/server/features/rank-tracking/repositories/RankTrackingRepository";

type RunRow = NonNullable<
  Awaited<ReturnType<typeof RankTrackingRepository.getRunById>>
>;

/**
 * Flip an in-flight rank check to completed from already-written snapshots,
 * or to failed when it has none.
 *
 * Scheduled DFS checks write snapshots incrementally, then a separate finalize
 * step flips status. If that step dies (telemetry hang, isolate kill, workflow
 * retention) the API hides positions because results only read completed runs.
 * Callers use this to finish the status flip without re-probing DataForSEO.
 *
 * When `requireFullCoverage` is true (watchdog / stale reclaim), returns null
 * unless every expected keyword already has a snapshot — so a still-collecting
 * run is left alone. A stored total of 0, a negative total, or a non-finite
 * total is the column default / unknown, not proof the keyword list was empty
 * and not proof of full coverage: zero snapshots stay open, while snapshots
 * already written are closed so paid results are not hidden.
 * The workflow finalize path passes false and always closes the run: partial
 * coverage completes; zero snapshots fail and leave the config's lastCheckedAt
 * untouched. A run that checked nothing must never look like a fresh check,
 * including when `keywordsTotal` is missing or 0.
 */
export async function completeRankCheckRunFromSnapshots(input: {
  run: RunRow;
  batchError?: string | null;
  requireFullCoverage?: boolean;
}): Promise<{
  status: "completed" | "failed";
  keywordsChecked: number;
  keywordsTotal: number;
  completedAt: string;
} | null> {
  const { run } = input;
  if (run.status === "completed" || run.status === "failed") {
    return null;
  }

  const snapshots = await RankTrackingRepository.getSnapshotsForRun(run.id);
  const keywordsChecked = new Set(snapshots.map((s) => s.trackingKeywordId))
    .size;
  // `||` treats 0 as missing and substitutes the snapshot count. With no
  // snapshots that substitution is also 0, the `keywordsTotal > 0` failure
  // check never fires, and the run is stored as completed.
  const recordedTotal = positiveKeywordTotal(run.keywordsTotal);
  const keywordsTotal = recordedTotal ?? keywordsChecked;

  if (input.requireFullCoverage) {
    if (keywordsChecked === 0) return null;
    if (recordedTotal != null && keywordsChecked < recordedTotal) return null;
  }

  const completedAt = new Date().toISOString();
  const incompleteCount =
    recordedTotal == null ? 0 : Math.max(recordedTotal - keywordsChecked, 0);
  const nothingChecked = keywordsChecked === 0;

  let errorMessage: string | undefined;
  if (nothingChecked && recordedTotal == null) {
    errorMessage = input.batchError
      ? `Rank check produced no keyword snapshots. Error: ${input.batchError}`
      : "Rank check produced no keyword snapshots";
  } else if (input.batchError) {
    errorMessage = `Completed ${keywordsChecked} of ${keywordsTotal} keyword(s). Error: ${input.batchError}`;
  } else if (incompleteCount > 0) {
    errorMessage = `${incompleteCount} keyword(s) could not be checked`;
  }

  const status = nothingChecked ? "failed" : "completed";

  // Flipping status away from 'pending'/'running' releases the partial-index
  // slot for the next run. Do this before any telemetry.
  await RankTrackingRepository.updateRun(run.id, {
    status,
    keywordsChecked,
    completedAt,
    ...(errorMessage ? { errorMessage } : {}),
  });

  if (status === "failed") {
    return { status, keywordsChecked, keywordsTotal, completedAt };
  }

  // Clear any previous skip reason on success.
  // Note: nextCheckAt is NOT set here — the cron handler advances it eagerly
  // before starting the workflow to prevent retry storms.
  await RankTrackingRepository.updateConfig(run.configId, run.projectId, {
    lastCheckedAt: completedAt,
    lastSkipReason: null,
  });

  return { status, keywordsChecked, keywordsTotal, completedAt };
}

/** Positive finite totals are expected keyword counts. 0 is the column default. */
function positiveKeywordTotal(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}
