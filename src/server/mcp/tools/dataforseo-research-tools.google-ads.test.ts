import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { fetchKeywordMetricsForList as FetchKeywordMetricsForList } from "@/server/lib/dataforseo/keyword-metrics";
import { getKeywordMetricsTool } from "./dataforseo-research-tools";
import { makeToolContext, textContent } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  createDataforseoClient: vi.fn(),
  getProjectForOrganization: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
}));

// Keep the real fetchKeywordMetricsForList (it only routes provider calls onto
// the supplied client) so the handler's normalization is exercised end-to-end.
vi.mock("@/server/lib/dataforseo", async () => {
  const keywordMetrics = await vi.importActual<{
    fetchKeywordMetricsForList: typeof FetchKeywordMetricsForList;
  }>("@/server/lib/dataforseo/keyword-metrics");
  return {
    createDataforseoClient: mocks.createDataforseoClient,
    fetchKeywordMetricsForList: keywordMetrics.fetchKeywordMetricsForList,
  };
});

vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));

const toolContext = makeToolContext();

describe("get_keyword_metrics for Google-Ads-only locations", () => {
  beforeEach(() => {
    mocks.getProjectForOrganization.mockResolvedValue({
      id: "project_1",
      locationCode: 2840,
      languageCode: "en",
    });
  });

  it("serves Iceland from adsSearchVolume without KD/intent", async () => {
    const keywordOverview = vi.fn();
    const adsSearchVolume = vi.fn().mockResolvedValue([
      {
        keyword: "hotel reykjavik",
        search_volume: 1300,
        cpc: 2.54,
        competition: "HIGH",
        competition_index: 42,
        monthly_searches: [{ year: 2026, month: 5, search_volume: 1300 }],
      },
    ]);

    mocks.createDataforseoClient.mockReturnValue({
      labs: { keywordOverview },
      keywords: { adsSearchVolume },
    });

    const result = await getKeywordMetricsTool.handler(
      {
        projectId: "project_1",
        keywords: ["hotel reykjavik"],
        // Iceland is not supported by DataForSEO Labs.
        locationCode: 2352,
        languageCode: "is",
      },
      toolContext,
    );

    expect(keywordOverview).not.toHaveBeenCalled();
    expect(adsSearchVolume).toHaveBeenCalledWith(
      expect.objectContaining({
        keywords: ["hotel reykjavik"],
        locationCode: 2352,
        languageCode: "is",
        creditFeature: "keyword_research",
      }),
    );
    const rows = z
      .object({ keywords: z.array(z.record(z.string(), z.unknown())) })
      .passthrough()
      .parse(result.structuredContent).keywords;
    expect(rows[0]).toMatchObject({
      keyword: "hotel reykjavik",
      search_volume: 1300,
      keyword_difficulty: null,
      main_intent: null,
      cpc: 2.54,
      competition: 0.42,
      competition_level: "HIGH",
    });
  });

  it("passes the clickstream opt-in to Labs and prefers refined volumes", async () => {
    const keywordOverview = vi.fn().mockResolvedValue([
      {
        keyword: "seo tools",
        keyword_info: {
          search_volume: 10000,
          monthly_searches: [{ year: 2026, month: 5, search_volume: 10000 }],
        },
        keyword_info_normalized_with_clickstream: {
          search_volume: 6400,
          monthly_searches: [{ year: 2026, month: 5, search_volume: 6400 }],
        },
      },
    ]);

    mocks.createDataforseoClient.mockReturnValue({
      labs: { keywordOverview },
    });

    const result = await getKeywordMetricsTool.handler(
      {
        projectId: "project_1",
        keywords: ["seo tools"],
        includeClickstreamData: true,
      },
      toolContext,
    );

    expect(keywordOverview).toHaveBeenCalledWith(
      expect.objectContaining({ includeClickstreamData: true }),
    );
    const rows = z
      .object({ keywords: z.array(z.record(z.string(), z.unknown())) })
      .passthrough()
      .parse(result.structuredContent).keywords;
    expect(rows[0]).toMatchObject({
      keyword: "seo tools",
      search_volume: 6400,
      monthly_searches: [{ year: 2026, month: 5, search_volume: 6400 }],
    });
  });
});

const VERNON = "Vernon,British Columbia,Canada";
const ADS_BILLING = {
  path: ["v3", "keywords_data", "google_ads", "search_volume", "live"],
  costUsd: 0.05,
};
const LABS_BILLING = {
  path: ["v3", "dataforseo_labs", "google", "keyword_overview", "live"],
  costUsd: 0.01,
};

type Billing = { path: string[]; costUsd: number };

function mockKeywordClient(handlers: {
  adsResult?: unknown;
  labsResult?: unknown;
  adsBilling?: Billing | null;
  labsBilling?: Billing | null;
}) {
  const adsSearchVolume = vi.fn(
    async (): Promise<unknown> => handlers.adsResult,
  );
  const keywordOverview = vi.fn(
    async (): Promise<unknown> => handlers.labsResult,
  );
  mocks.createDataforseoClient.mockImplementation(
    (
      _customer: unknown,
      options?: { onBilling?: (billing: Billing) => void },
    ) => {
      adsSearchVolume.mockImplementation(async (): Promise<unknown> => {
        if (handlers.adsBilling) options?.onBilling?.(handlers.adsBilling);
        return handlers.adsResult;
      });
      keywordOverview.mockImplementation(async (): Promise<unknown> => {
        if (handlers.labsBilling) options?.onBilling?.(handlers.labsBilling);
        return handlers.labsResult;
      });
      return {
        keywords: { adsSearchVolume },
        labs: { keywordOverview },
      };
    },
  );
  return { adsSearchVolume, keywordOverview };
}

const keywordRowsSchema = z
  .object({
    keywords: z.array(z.record(z.string(), z.unknown())),
    locationName: z.string().nullable(),
    costUsd: z.number(),
    billingCalls: z.array(
      z.object({ path: z.array(z.string()), costUsd: z.number() }),
    ),
  })
  .passthrough();

describe("get_keyword_metrics city locationName", () => {
  beforeEach(() => {
    mocks.getProjectForOrganization.mockResolvedValue({
      id: "project_1",
      locationCode: 2840,
      languageCode: "en",
    });
  });

  it("accepts a city geotarget and the googleAdsOnly flag", () => {
    const input = z.object(getKeywordMetricsTool.config.inputSchema);
    expect(
      input.safeParse({
        projectId: "project_1",
        keywords: ["plumber vernon"],
        locationCode: 2124,
        languageCode: "en",
        locationName: VERNON,
        googleAdsOnly: true,
      }).success,
    ).toBe(true);
    expect(
      input.safeParse({
        projectId: "project_1",
        keywords: ["plumber vernon"],
        locationName: "   ",
      }).success,
    ).toBe(false);
  });

  it("calls Google Ads once for a city when googleAdsOnly is set", async () => {
    const { adsSearchVolume, keywordOverview } = mockKeywordClient({
      adsResult: [
        {
          keyword: "plumber vernon",
          search_volume: 90,
          cpc: 8.1,
          competition: "LOW",
          competition_index: 20,
          monthly_searches: [],
        },
      ],
      adsBilling: ADS_BILLING,
      labsBilling: LABS_BILLING,
    });

    const result = await getKeywordMetricsTool.handler(
      {
        projectId: "project_1",
        keywords: ["plumber vernon", "emergency plumber vernon"],
        locationCode: 2124,
        languageCode: "en",
        locationName: VERNON,
        googleAdsOnly: true,
      },
      toolContext,
    );

    expect(adsSearchVolume).toHaveBeenCalledTimes(1);
    expect(adsSearchVolume).toHaveBeenCalledWith(
      expect.objectContaining({
        keywords: ["plumber vernon", "emergency plumber vernon"],
        locationCode: 2124,
        languageCode: "en",
        locationName: VERNON,
        creditFeature: "keyword_research",
      }),
    );
    expect(keywordOverview).not.toHaveBeenCalled();

    const content = keywordRowsSchema.parse(result.structuredContent);
    const collapsed = content.keywords.find(
      (row) => row.keyword === "emergency plumber vernon",
    );
    expect(
      content.keywords.find((row) => row.keyword === "plumber vernon"),
    ).toMatchObject({
      search_volume: 90,
      keyword_difficulty: null,
      main_intent: null,
    });
    expect(collapsed).toMatchObject({
      search_volume: null,
      cpc: null,
      competition: null,
      keyword_difficulty: null,
      main_intent: null,
    });
    expect(content.locationName).toBe(VERNON);
    expect(content.costUsd).toBe(0.05);
    expect(content.billingCalls).toEqual([ADS_BILLING]);
    expect(textContent(result)).toContain(
      "Actual DataForSEO cost: $0.0500 USD.",
    );
  });

  it("merges city Google Ads volume with national Labs KD when googleAdsOnly is omitted", async () => {
    const { adsSearchVolume, keywordOverview } = mockKeywordClient({
      adsResult: [
        {
          keyword: "plumber vernon",
          search_volume: 90,
          cpc: 8.1,
          competition: "LOW",
          competition_index: 20,
          monthly_searches: [],
        },
      ],
      labsResult: [
        {
          keyword: "plumber vernon",
          keyword_info: { search_volume: 40000, cpc: 12 },
          keyword_properties: { keyword_difficulty: 33 },
          search_intent_info: { main_intent: "transactional" },
        },
        {
          keyword: "emergency plumber vernon",
          keyword_info: { search_volume: 40000, cpc: 9 },
          keyword_properties: { keyword_difficulty: 11 },
          search_intent_info: { main_intent: "transactional" },
        },
      ],
      adsBilling: ADS_BILLING,
      labsBilling: LABS_BILLING,
    });

    const result = await getKeywordMetricsTool.handler(
      {
        projectId: "project_1",
        keywords: ["plumber vernon", "emergency plumber vernon"],
        locationCode: 2124,
        languageCode: "en",
        locationName: VERNON,
      },
      toolContext,
    );

    expect(adsSearchVolume).toHaveBeenCalledTimes(1);
    expect(adsSearchVolume).toHaveBeenCalledWith(
      expect.objectContaining({ locationName: VERNON }),
    );
    expect(keywordOverview).toHaveBeenCalledTimes(1);
    expect(keywordOverview).toHaveBeenCalledWith(
      expect.not.objectContaining({ locationName: VERNON }),
    );

    const content = keywordRowsSchema.parse(result.structuredContent);
    expect(
      content.keywords.find((row) => row.keyword === "plumber vernon"),
    ).toMatchObject({
      search_volume: 90,
      cpc: 8.1,
      keyword_difficulty: 33,
      main_intent: "transactional",
    });
    expect(
      content.keywords.find(
        (row) => row.keyword === "emergency plumber vernon",
      ),
    ).toMatchObject({
      search_volume: null,
      cpc: null,
      keyword_difficulty: 11,
      main_intent: "transactional",
    });
    expect(content.locationName).toBe(VERNON);
    expect(content.costUsd).toBe(0.06);
    expect(content.billingCalls).toEqual(
      expect.arrayContaining([ADS_BILLING, LABS_BILLING]),
    );
    expect(content.billingCalls).toHaveLength(2);
    expect(textContent(result)).toContain(
      "Actual DataForSEO cost: $0.0600 USD.",
    );
  });

  it("keeps the national Labs call when locationName and googleAdsOnly are omitted", async () => {
    const { adsSearchVolume, keywordOverview } = mockKeywordClient({
      labsResult: [
        {
          keyword: "seo automation",
          keyword_info: { search_volume: 2400, cpc: 25.6, competition: 0.24 },
          keyword_properties: { keyword_difficulty: 18 },
          search_intent_info: { main_intent: "commercial" },
        },
      ],
      adsBilling: ADS_BILLING,
      labsBilling: LABS_BILLING,
    });

    const result = await getKeywordMetricsTool.handler(
      { projectId: "project_1", keywords: ["seo automation"] },
      toolContext,
    );

    expect(adsSearchVolume).not.toHaveBeenCalled();
    expect(keywordOverview).toHaveBeenCalledTimes(1);
    expect(keywordOverview).toHaveBeenCalledWith(
      expect.objectContaining({
        keywords: ["seo automation"],
        locationCode: 2840,
        languageCode: "en",
        creditFeature: "keyword_research",
      }),
    );
    const content = keywordRowsSchema.parse(result.structuredContent);
    expect(content.keywords[0]).toMatchObject({
      keyword: "seo automation",
      search_volume: 2400,
      keyword_difficulty: 18,
      main_intent: "commercial",
    });
    expect(content.locationName).toBeNull();
    expect(content.costUsd).toBe(0.01);
    expect(content.billingCalls).toEqual([LABS_BILLING]);
    expect(textContent(result)).toContain(
      "Actual DataForSEO cost: $0.0100 USD.",
    );
  });
});
