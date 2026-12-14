import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: vi.fn(),
}));

import {
  KeywordDataInfo,
  KeywordInfo,
  KeywordInfoNormalizedWithInfo,
  KeywordProperties,
  KeywordsDataGoogleAdsKeywordsForKeywordsLiveResultInfo,
  MonthlySearchesInfo,
  SearchIntentInfo,
} from "dataforseo-client";
import { mapAdsKeywordItems, mapKeywordDataItems } from "./research-data";

const adsItem = (
  data: ConstructorParameters<
    typeof KeywordsDataGoogleAdsKeywordsForKeywordsLiveResultInfo
  >[0],
) => new KeywordsDataGoogleAdsKeywordsForKeywordsLiveResultInfo(data);

describe("mapAdsKeywordItems", () => {
  it("maps Google Ads items to research rows without KD/intent", () => {
    const rows = mapAdsKeywordItems([
      adsItem({
        keyword: "Hotel Reykjavik",
        search_volume: 1300,
        cpc: 2.54,
        competition: "HIGH",
        competition_index: 42,
        monthly_searches: [
          new MonthlySearchesInfo({
            year: 2026,
            month: 5,
            search_volume: 1300,
          }),
        ],
      }),
    ]);

    expect(rows).toEqual([
      {
        keyword: "hotel reykjavik",
        searchVolume: 1300,
        trend: [{ year: 2026, month: 5, searchVolume: 1300 }],
        cpc: 2.54,
        competition: 0.42,
        keywordDifficulty: null,
        intent: "unknown",
      },
    ]);
  });

  it("dedupes case-variant keywords and skips empty ones", () => {
    const rows = mapAdsKeywordItems([
      adsItem({ keyword: "northern lights tour", search_volume: 320 }),
      adsItem({ keyword: "Northern Lights Tour", search_volume: 320 }),
      adsItem({ keyword: undefined }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      keyword: "northern lights tour",
      searchVolume: 320,
      competition: null,
      cpc: null,
      trend: [],
    });
  });

  it("keeps a zero volume and a zero competition index", () => {
    const rows = mapAdsKeywordItems([
      adsItem({
        keyword: "free consultation",
        search_volume: 0,
        cpc: 0,
        competition_index: 0,
      }),
    ]);

    expect(rows[0]).toMatchObject({
      searchVolume: 0,
      cpc: 0,
      competition: 0,
    });
  });

  it("does not turn a non-finite competition index into Infinity", () => {
    const rows = mapAdsKeywordItems([
      adsItem({
        keyword: "broken ratio",
        search_volume: 5,
        competition_index: Number.POSITIVE_INFINITY,
      }),
    ]);

    expect(rows[0]?.searchVolume).toBe(5);
    expect(rows[0]?.competition).toBeNull();
  });

  it("drops negative metrics, out-of-range indexes, and non-finite trend points", () => {
    const rows = mapAdsKeywordItems([
      adsItem({
        keyword: "bad ads",
        search_volume: -20,
        cpc: -0.4,
        competition_index: 140,
        monthly_searches: [
          new MonthlySearchesInfo({
            year: Number.NaN,
            month: Number.POSITIVE_INFINITY,
            search_volume: Number.NEGATIVE_INFINITY,
          }),
        ],
      }),
      adsItem({
        keyword: "low index",
        search_volume: 10,
        cpc: 0,
        competition_index: -1,
      }),
    ]);

    expect(rows[0]).toMatchObject({
      searchVolume: null,
      cpc: null,
      competition: null,
      trend: [{ year: 0, month: 0, searchVolume: 0 }],
    });
    expect(JSON.stringify(rows[0]?.trend)).not.toContain("null");
    expect(rows[1]).toMatchObject({
      searchVolume: 10,
      cpc: 0,
      competition: null,
    });
  });
});

const labsItem = (data: ConstructorParameters<typeof KeywordDataInfo>[0]) =>
  new KeywordDataInfo(data);

describe("mapKeywordDataItems", () => {
  it("keeps a clickstream volume of 0 and its trend", () => {
    const rows = mapKeywordDataItems([
      labsItem({
        keyword: "Zero Volume Term",
        keyword_info: new KeywordInfo({
          search_volume: 900,
          cpc: 0,
          competition: 0,
          monthly_searches: [
            new MonthlySearchesInfo({
              year: 2026,
              month: 1,
              search_volume: 900,
            }),
          ],
        }),
        keyword_info_normalized_with_clickstream:
          new KeywordInfoNormalizedWithInfo({
            search_volume: 0,
            monthly_searches: [
              new MonthlySearchesInfo({
                year: 2026,
                month: 1,
                search_volume: 0,
              }),
            ],
          }),
        keyword_properties: new KeywordProperties({ keyword_difficulty: 4 }),
        search_intent_info: new SearchIntentInfo({
          main_intent: "informational",
        }),
      }),
    ]);

    expect(rows).toEqual([
      {
        keyword: "zero volume term",
        searchVolume: 0,
        trend: [{ year: 2026, month: 1, searchVolume: 0 }],
        cpc: 0,
        competition: 0,
        keywordDifficulty: 4,
        intent: "informational",
      },
    ]);
  });

  it("falls back when the clickstream block has no finite volume", () => {
    const rows = mapKeywordDataItems([
      labsItem({
        keyword: "crm",
        keyword_info: new KeywordInfo({
          search_volume: 900,
          cpc: 1.5,
          competition: 0.2,
          monthly_searches: [
            new MonthlySearchesInfo({
              year: 2026,
              month: 2,
              search_volume: 900,
            }),
          ],
        }),
        keyword_info_normalized_with_clickstream:
          new KeywordInfoNormalizedWithInfo({
            monthly_searches: [
              new MonthlySearchesInfo({
                year: 2026,
                month: 2,
                search_volume: 0,
              }),
            ],
          }),
        keyword_properties: new KeywordProperties({ keyword_difficulty: 10 }),
        search_intent_info: new SearchIntentInfo({
          main_intent: "commercial",
        }),
      }),
    ]);

    expect(rows[0]).toMatchObject({
      searchVolume: 900,
      trend: [{ year: 2026, month: 2, searchVolume: 900 }],
      keywordDifficulty: 10,
      intent: "commercial",
    });
  });

  it("merges duplicate keywords without letting null wipe a measured 0", () => {
    const rows = mapKeywordDataItems([
      labsItem({
        keyword: "seo",
        keyword_info: new KeywordInfo({
          search_volume: 0,
        }),
      }),
      labsItem({
        keyword: "SEO",
        keyword_info: new KeywordInfo({
          search_volume: 80,
          cpc: 1.2,
          competition: 0.4,
        }),
        keyword_properties: new KeywordProperties({ keyword_difficulty: 15 }),
        search_intent_info: new SearchIntentInfo({
          main_intent: "commercial",
        }),
      }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      keyword: "seo",
      searchVolume: 0,
      cpc: 1.2,
      competition: 0.4,
      keywordDifficulty: 15,
      intent: "commercial",
    });
  });

  it("drops negative volumes and out-of-range scores, and keeps finite trend dates", () => {
    const rows = mapKeywordDataItems([
      labsItem({
        keyword: "paid fallback",
        keyword_info: new KeywordInfo({
          search_volume: 40,
          cpc: -2,
          competition: 1.4,
          monthly_searches: [
            new MonthlySearchesInfo({
              year: 2024,
              month: 3,
              search_volume: 40,
            }),
          ],
        }),
        keyword_info_normalized_with_clickstream:
          new KeywordInfoNormalizedWithInfo({
            search_volume: -3,
            monthly_searches: [
              new MonthlySearchesInfo({
                year: 1999,
                month: 1,
                search_volume: 1,
              }),
            ],
          }),
        keyword_properties: new KeywordProperties({ keyword_difficulty: 101 }),
      }),
      labsItem({
        keyword: "negative volume",
        keyword_info: new KeywordInfo({
          search_volume: -10,
          cpc: -1,
          competition: -0.2,
          monthly_searches: [
            new MonthlySearchesInfo({
              year: Number.NaN,
              month: Number.NEGATIVE_INFINITY,
              search_volume: Number.NaN,
            }),
          ],
        }),
        keyword_properties: new KeywordProperties({ keyword_difficulty: -4 }),
      }),
    ]);

    expect(rows[0]).toMatchObject({
      keyword: "paid fallback",
      searchVolume: 40,
      trend: [{ year: 2024, month: 3, searchVolume: 40 }],
      cpc: null,
      competition: null,
      keywordDifficulty: null,
    });
    expect(rows[1]).toMatchObject({
      searchVolume: null,
      cpc: null,
      competition: null,
      keywordDifficulty: null,
      trend: [{ year: 0, month: 0, searchVolume: 0 }],
    });
    expect(JSON.stringify(rows[1]?.trend)).not.toContain("null");
  });
});
