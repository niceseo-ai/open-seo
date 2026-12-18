import { nameVerdict, type NameVerdict } from "./aiVisibilityPromptResults";
import type {
  BrandLookupResult,
  PromptExplorerModel,
  PromptExplorerResult,
} from "@/types/schemas/ai-search";

/** Run detail shape and the pure scoring and cost helpers for one run. */
export type RunDetail = {
  source: "dataforseo_llm_mentions";
  sweep: "full";
  models: PromptExplorerModel[];
  promptsAttempted: number;
  /** Questions left out of promptsChecked because a name check was undecided. */
  promptsUndecided: number;
  jevSpendUsd: number;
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
