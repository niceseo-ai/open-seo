/**
 * Every run is a full sweep of the config's engines. The Perplexity-only
 * "pulse" was removed: it was a weekly paid call on 3 of every 4 weeks.
 * A legacy weekly config now runs on its slot week (about once every
 * 4 weeks) and skips the others, so removing the pulse never adds spend.
 * Off the slot week it still runs until one run has succeeded since the
 * slot week began, so a failed or reclaimed slot run keeps its retries.
 */
export type AiVisibilitySweepDecision = "full" | "skip";

export const FULL_SWEEP_EVERY_WEEKS = 4;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** FNV-1a 32-bit over UTF-16 code units, then a stable week bucket. */
export function fullSweepSlot(configId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < configId.length; i++) {
    hash ^= configId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % FULL_SWEEP_EVERY_WEEKS;
}

export function isFullSweepWeek(configId: string, now: Date): boolean {
  const weekIndex = Math.floor(now.getTime() / WEEK_MS);
  return weekIndex % FULL_SWEEP_EVERY_WEEKS === fullSweepSlot(configId);
}

/** Start of the latest slot week at or before `now`. */
function latestSlotWeekStartMs(configId: string, now: Date): number {
  const week = Math.floor(now.getTime() / WEEK_MS);
  const weeksBack =
    (((week - fullSweepSlot(configId)) % FULL_SWEEP_EVERY_WEEKS) +
      FULL_SWEEP_EVERY_WEEKS) %
    FULL_SWEEP_EVERY_WEEKS;
  return (week - weeksBack) * WEEK_MS;
}

/** lastRunAt moves only on success, so a failed or reclaimed slot run leaves this false. */
function sweptSinceSlotWeek(
  configId: string,
  lastRunAt: string | null,
  now: Date,
): boolean {
  if (lastRunAt == null) return false;
  const parsed = Date.parse(lastRunAt);
  if (Number.isNaN(parsed)) return false;
  return parsed >= latestSlotWeekStartMs(configId, now);
}

/** Decides whether a due scheduled config runs this tick. Manual runs never come here. */
export function decideSweep(input: {
  scheduleInterval: string;
  configId: string;
  now: Date;
  lastRunAt: string | null;
}): AiVisibilitySweepDecision {
  if (input.scheduleInterval !== "weekly") return "full";
  if (isFullSweepWeek(input.configId, input.now)) return "full";
  return sweptSinceSlotWeek(input.configId, input.lastRunAt, input.now)
    ? "skip"
    : "full";
}
