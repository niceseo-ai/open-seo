/**
 * Every run is a full sweep of the config's engines. The Perplexity-only
 * "pulse" was removed: it was a weekly paid call on 3 of every 4 weeks.
 * A legacy weekly config now runs only on its slot week (about once every
 * 4 weeks) and skips the others, so removing the pulse never adds spend.
 */
export type AiVisibilitySweepDecision = "full" | "skip";

export const FULL_SWEEP_EVERY_WEEKS = 4;
export const FULL_SWEEP_MAX_AGE_DAYS = 35;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AGE_MS = FULL_SWEEP_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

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

function lastRunIsStale(lastRunAt: string | null, now: Date): boolean {
  if (lastRunAt == null) return true;
  const parsed = Date.parse(lastRunAt);
  if (Number.isNaN(parsed)) return true;
  return now.getTime() - parsed > MAX_AGE_MS;
}

/** Decides whether a due scheduled config runs this tick. Manual runs never come here. */
export function decideSweep(input: {
  scheduleInterval: string;
  configId: string;
  now: Date;
  lastRunAt: string | null;
}): AiVisibilitySweepDecision {
  if (input.scheduleInterval !== "weekly") return "full";
  if (lastRunIsStale(input.lastRunAt, input.now)) return "full";
  if (isFullSweepWeek(input.configId, input.now)) return "full";
  return "skip";
}
