import type { KeywordIntent, MonthlySearch } from "@/types/keywords";

export type EnrichedKeyword = {
  keyword: string;
  searchVolume: number | null;
  trend: MonthlySearch[];
  cpc: number | null;
  competition: number | null;
  keywordDifficulty: number | null;
  intent: KeywordIntent;
};

export function normalizeKeyword(input: string): string {
  return input.trim().toLowerCase();
}

export function normalizeIntent(raw: string | null | undefined): KeywordIntent {
  if (!raw) return "unknown";
  const value = raw.toLowerCase();
  if (value.includes("inform")) return "informational";
  if (value.includes("commerc")) return "commercial";
  if (value.includes("transact")) return "transactional";
  if (value.includes("navig")) return "navigational";
  return "unknown";
}

/**
 * Fill gaps when the same keyword arrives twice. A measured `0` is kept
 * (`??`, not a truthiness check). "unknown" intent and an empty trend do not
 * block a later real value.
 */
export function mergeEnrichedKeyword(
  current: EnrichedKeyword,
  incoming: EnrichedKeyword,
): EnrichedKeyword {
  return {
    keyword: current.keyword,
    searchVolume: current.searchVolume ?? incoming.searchVolume,
    trend: current.trend.length > 0 ? current.trend : incoming.trend,
    cpc: current.cpc ?? incoming.cpc,
    competition: current.competition ?? incoming.competition,
    keywordDifficulty: current.keywordDifficulty ?? incoming.keywordDifficulty,
    intent: current.intent !== "unknown" ? current.intent : incoming.intent,
  };
}
