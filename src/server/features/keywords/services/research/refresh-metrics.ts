import { KeywordResearchRepository } from "@/server/features/keywords/repositories/KeywordResearchRepository";
import {
  normalizeIntent,
  normalizeKeyword,
} from "@/server/features/keywords/services/research/helpers";
import {
  createDataforseoClient,
  fetchKeywordMetricsForList,
  type KeywordMetricRow,
} from "@/server/lib/dataforseo";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import type { RefreshSavedKeywordMetricsInput } from "@/types/schemas/keywords";

// Cap concurrent D1 upserts per group. A project can accumulate thousands of
// saved keywords in one location/language, and fanning out one promise each
// would flood D1/Worker resources; write in bounded chunks instead.
const REFRESH_UPSERT_BATCH_SIZE = 100;

function mergeMetricRow(
  current: KeywordMetricRow,
  incoming: KeywordMetricRow,
): KeywordMetricRow {
  const intent =
    current.intent && current.intent !== "unknown"
      ? current.intent
      : (incoming.intent ?? current.intent);
  return {
    keyword: current.keyword,
    searchVolume: current.searchVolume ?? incoming.searchVolume,
    cpc: current.cpc ?? incoming.cpc,
    competition: current.competition ?? incoming.competition,
    competitionLevel: current.competitionLevel ?? incoming.competitionLevel,
    keywordDifficulty: current.keywordDifficulty ?? incoming.keywordDifficulty,
    intent,
    monthlySearches:
      current.monthlySearches.length > 0
        ? current.monthlySearches
        : incoming.monthlySearches,
  };
}

export async function refreshSavedKeywordMetrics(
  input: RefreshSavedKeywordMetricsInput,
  billingCustomer: BillingCustomerContext,
): Promise<{ updated: number }> {
  const { rows } = await KeywordResearchRepository.listSavedKeywordsByProject({
    projectId: input.projectId,
  });

  if (rows.length === 0) return { updated: 0 };

  const client = createDataforseoClient(billingCustomer);
  let updated = 0;

  // Group by (locationCode, languageCode) so each provider call is homogeneous.
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = `${row.row.locationCode}:${row.row.languageCode}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  for (const groupRows of groups.values()) {
    const { locationCode, languageCode } = groupRows[0].row;
    const metrics = await fetchKeywordMetricsForList(client, {
      keywords: groupRows.map((r) => r.row.keyword),
      locationCode,
      languageCode,
      creditFeature: "keyword_research",
    });
    const byKeyword = new Map<string, KeywordMetricRow>();
    for (const metric of metrics) {
      const key = normalizeKeyword(metric.keyword);
      if (!key) continue;
      const existing = byKeyword.get(key);
      byKeyword.set(key, existing ? mergeMetricRow(existing, metric) : metric);
    }

    for (let i = 0; i < groupRows.length; i += REFRESH_UPSERT_BATCH_SIZE) {
      const chunk = groupRows.slice(i, i + REFRESH_UPSERT_BATCH_SIZE);
      let written = 0;
      await Promise.all(
        chunk.map((r) => {
          const metric = byKeyword.get(normalizeKeyword(r.row.keyword));
          if (!metric) return Promise.resolve();
          written += 1;
          return KeywordResearchRepository.upsertKeywordMetric({
            projectId: input.projectId,
            keyword: r.row.keyword,
            locationCode,
            languageCode,
            searchVolume: metric.searchVolume,
            cpc: metric.cpc,
            competition: metric.competition,
            keywordDifficulty: metric.keywordDifficulty,
            intent: normalizeIntent(metric.intent),
            monthlySearchesJson: JSON.stringify(metric.monthlySearches),
          });
        }),
      );
      updated += written;
    }
  }

  return { updated };
}
