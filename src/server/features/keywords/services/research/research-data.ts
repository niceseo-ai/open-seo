import {
  type AdsKeywordIdeaItem,
  type LabsKeywordDataItem,
} from "@/server/lib/dataforseo";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import type { CreditFeature } from "@/shared/billing-credit-features";
import { createDataforseoClient } from "@/server/lib/dataforseo";
import {
  mergeEnrichedKeyword,
  normalizeIntent,
  normalizeKeyword,
  type EnrichedKeyword,
} from "./helpers";
import type { KeywordSource } from "./selection";

function nonNegativeFiniteOrNull(
  value: number | null | undefined,
): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function boundedOrNull(
  value: number | null | undefined,
  max: number,
): number | null {
  const finite = nonNegativeFiniteOrNull(value);
  if (finite == null || finite > max) return null;
  return finite;
}

function mapTrend(
  entries:
    | ReadonlyArray<{
        year?: number | null;
        month?: number | null;
        search_volume?: number | null;
      }>
    | null
    | undefined,
) {
  return (entries ?? []).map((entry) => ({
    // `??` on the raw value keeps NaN/Infinity (they are not nullish), and
    // JSON.stringify turns those into null in the cached payload.
    year: nonNegativeFiniteOrNull(entry.year) ?? 0,
    month: nonNegativeFiniteOrNull(entry.month) ?? 0,
    searchVolume: nonNegativeFiniteOrNull(entry.search_volume) ?? 0,
  }));
}

type FetchResearchRowsParams = {
  seedKeyword: string;
  locationCode: number;
  languageCode: string;
  resultLimit: number;
  source: KeywordSource;
  includeClickstreamData?: boolean;
  // Attribute the DataForSEO spend to a specific feature (e.g. "onboarding");
  // defaults to the path-derived feature when omitted.
  creditFeature?: CreditFeature;
};

export function mapKeywordDataItems(
  items: LabsKeywordDataItem[],
): EnrichedKeyword[] {
  const rows: EnrichedKeyword[] = [];
  const indexByKeyword = new Map<string, number>();

  for (const item of items) {
    const keyword = item.keyword;
    if (!keyword) continue;

    const normalized = normalizeKeyword(keyword);
    if (!normalized) continue;

    // The clickstream-normalized block only exists when the caller opted into
    // clickstream data (it doubles the request cost); prefer it when present.
    // `0` is a real volume. A missing, negative, or non-finite volume falls
    // back to the unrefined block.
    const clickstreamInfo = item.keyword_info_normalized_with_clickstream;
    const clickstreamVolume = nonNegativeFiniteOrNull(
      clickstreamInfo?.search_volume,
    );
    const usesClickstream = clickstreamVolume != null;
    const keywordInfo = usesClickstream ? clickstreamInfo : item.keyword_info;

    const mapped: EnrichedKeyword = {
      keyword: normalized,
      searchVolume: nonNegativeFiniteOrNull(keywordInfo?.search_volume),
      trend: mapTrend(keywordInfo?.monthly_searches),
      cpc: nonNegativeFiniteOrNull(item.keyword_info?.cpc),
      competition: boundedOrNull(item.keyword_info?.competition, 1),
      keywordDifficulty: boundedOrNull(
        item.keyword_properties?.keyword_difficulty,
        100,
      ),
      intent: normalizeIntent(item.search_intent_info?.main_intent),
    };
    const existingIndex = indexByKeyword.get(normalized);
    if (existingIndex == null) {
      indexByKeyword.set(normalized, rows.length);
      rows.push(mapped);
      continue;
    }
    const existing = rows[existingIndex];
    if (existing) rows[existingIndex] = mergeEnrichedKeyword(existing, mapped);
  }

  return rows;
}

/**
 * Google Ads items carry volume / CPC / paid competition but no keyword
 * difficulty or search intent (those are Labs-only).
 */
export function mapAdsKeywordItems(
  items: AdsKeywordIdeaItem[],
): EnrichedKeyword[] {
  const rows: EnrichedKeyword[] = [];
  const indexByKeyword = new Map<string, number>();

  for (const item of items) {
    const keyword = item.keyword;
    if (!keyword) continue;

    const normalized = normalizeKeyword(keyword);
    if (!normalized) continue;

    const competitionIndex = boundedOrNull(item.competition_index, 100);
    const mapped: EnrichedKeyword = {
      keyword: normalized,
      searchVolume: nonNegativeFiniteOrNull(item.search_volume),
      trend: mapTrend(item.monthly_searches),
      cpc: nonNegativeFiniteOrNull(item.cpc),
      competition: competitionIndex == null ? null : competitionIndex / 100,
      keywordDifficulty: null,
      intent: "unknown",
    };
    const existingIndex = indexByKeyword.get(normalized);
    if (existingIndex == null) {
      indexByKeyword.set(normalized, rows.length);
      rows.push(mapped);
      continue;
    }
    const existing = rows[existingIndex];
    if (existing) rows[existingIndex] = mergeEnrichedKeyword(existing, mapped);
  }

  return rows;
}

/** Research rows for countries DataForSEO Labs doesn't support. */
export async function fetchGoogleAdsResearchRows(
  params: Omit<FetchResearchRowsParams, "source">,
  billingCustomer: BillingCustomerContext,
): Promise<EnrichedKeyword[]> {
  const dataforseo = createDataforseoClient(billingCustomer);
  return mapAdsKeywordItems(
    await dataforseo.keywords.adsIdeas({
      keyword: params.seedKeyword,
      locationCode: params.locationCode,
      languageCode: params.languageCode,
      limit: params.resultLimit,
      creditFeature: params.creditFeature,
    }),
  );
}

async function fetchRelatedRows(
  params: Omit<FetchResearchRowsParams, "source">,
  dataforseo: ReturnType<typeof createDataforseoClient>,
) {
  const items = await dataforseo.keywords.related({
    keyword: params.seedKeyword,
    locationCode: params.locationCode,
    languageCode: params.languageCode,
    limit: params.resultLimit,
    depth: 3,
    includeClickstreamData: params.includeClickstreamData,
    creditFeature: params.creditFeature,
  });

  // Related items wrap the keyword payload one level deeper; unwrap and reuse
  // the same mapper as suggestions/ideas.
  return mapKeywordDataItems(
    items
      .map((item) => item.keyword_data)
      .filter((data): data is NonNullable<typeof data> => data != null),
  );
}

export async function fetchResearchRowsBySource(
  params: FetchResearchRowsParams,
  billingCustomer: BillingCustomerContext,
): Promise<EnrichedKeyword[]> {
  const dataforseo = createDataforseoClient(billingCustomer);

  if (params.source === "related") {
    return fetchRelatedRows(params, dataforseo);
  }

  if (params.source === "suggestions") {
    return mapKeywordDataItems(
      await dataforseo.keywords.suggestions({
        keyword: params.seedKeyword,
        locationCode: params.locationCode,
        languageCode: params.languageCode,
        limit: params.resultLimit,
        includeClickstreamData: params.includeClickstreamData,
        creditFeature: params.creditFeature,
      }),
    );
  }

  return mapKeywordDataItems(
    await dataforseo.keywords.ideas({
      keyword: params.seedKeyword,
      locationCode: params.locationCode,
      languageCode: params.languageCode,
      limit: params.resultLimit,
      includeClickstreamData: params.includeClickstreamData,
      creditFeature: params.creditFeature,
    }),
  );
}
