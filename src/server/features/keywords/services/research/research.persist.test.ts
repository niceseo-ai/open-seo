import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  waitUntil: vi.fn(),
  getCached: vi.fn(),
  setCached: vi.fn(),
  buildCacheKey: vi.fn(),
  upsertKeywordMetric: vi.fn(),
  fetchResearchRowsBySource: vi.fn(),
  fetchGoogleAdsResearchRows: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ waitUntil: mocks.waitUntil }));
vi.mock("@/server/lib/r2-cache", () => ({
  CACHE_TTL: { researchResult: 86_400 },
  buildCacheKey: mocks.buildCacheKey,
  getCached: mocks.getCached,
  setCached: mocks.setCached,
}));
vi.mock(
  "@/server/features/keywords/repositories/KeywordResearchRepository",
  () => ({
    KeywordResearchRepository: {
      upsertKeywordMetric: mocks.upsertKeywordMetric,
    },
  }),
);
vi.mock("./research-data", () => ({
  fetchResearchRowsBySource: mocks.fetchResearchRowsBySource,
  fetchGoogleAdsResearchRows: mocks.fetchGoogleAdsResearchRows,
}));

import { research } from "./research";

function metricRow(
  keyword: string,
  overrides: {
    searchVolume?: number | null;
    cpc?: number | null;
    competition?: number | null;
    keywordDifficulty?: number | null;
    intent?:
      | "informational"
      | "commercial"
      | "transactional"
      | "navigational"
      | "unknown";
  } = {},
) {
  return {
    keyword,
    searchVolume: null,
    trend: [] as [],
    cpc: null,
    competition: null,
    keywordDifficulty: null,
    intent: "unknown" as const,
    ...overrides,
  };
}

const billingCustomer = {
  organizationId: "org_1",
  userId: "user_1",
  userEmail: "user@example.com",
  projectId: "project_1",
};

describe("research metric persistence", () => {
  beforeEach(() => {
    mocks.waitUntil.mockReset();
    mocks.getCached.mockReset();
    mocks.setCached.mockReset();
    mocks.buildCacheKey.mockReset();
    mocks.upsertKeywordMetric.mockReset();
    mocks.fetchResearchRowsBySource.mockReset();
    mocks.getCached.mockResolvedValue(null);
    mocks.setCached.mockResolvedValue(undefined);
    mocks.buildCacheKey.mockResolvedValue("kw:research:test");
    mocks.upsertKeywordMetric.mockResolvedValue(undefined);
  });

  it("merges a later source into a null volume and keeps the write alive", async () => {
    mocks.fetchResearchRowsBySource.mockImplementation(
      async (params: { source: string }) => {
        if (params.source === "related") {
          return [
            {
              keyword: "seed term",
              searchVolume: null,
              trend: [],
              cpc: null,
              competition: null,
              keywordDifficulty: null,
              intent: "unknown",
            },
          ];
        }
        if (params.source === "suggestions") {
          return [
            {
              keyword: "seed term",
              searchVolume: 40,
              trend: [],
              cpc: 1,
              competition: 0.2,
              keywordDifficulty: 8,
              intent: "informational",
            },
            ...Array.from({ length: 5 }, (_, index) => ({
              keyword: `idea ${index}`,
              searchVolume: 10,
              trend: [],
              cpc: null,
              competition: null,
              keywordDifficulty: null,
              intent: "unknown" as const,
            })),
          ];
        }
        return [];
      },
    );

    const result = await research(
      {
        projectId: "project_1",
        keywords: ["Seed Term"],
        locationCode: 2840,
        languageCode: "en",
        resultLimit: 150,
        mode: "auto",
        clickstream: false,
      },
      billingCustomer,
    );

    expect(
      result.rows.find((row) => row.keyword === "seed term"),
    ).toMatchObject({
      searchVolume: 40,
      cpc: 1,
      keywordDifficulty: 8,
      intent: "informational",
    });
    expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
    await mocks.waitUntil.mock.calls[0]?.[0];
    expect(mocks.upsertKeywordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        keyword: "seed term",
        searchVolume: 40,
        projectId: "project_1",
      }),
    );
  });

  it("merges a duplicate that arrives after the result limit is full", async () => {
    const resultLimit = 150 as const;
    mocks.fetchResearchRowsBySource.mockImplementation(
      async (params: { source: string }) => {
        if (params.source !== "related") return [];
        return [
          ...Array.from({ length: resultLimit }, (_, index) =>
            metricRow(`term ${index}`),
          ),
          metricRow("overflow", { searchVolume: 500 }),
          metricRow("term 0", {
            searchVolume: 77,
            cpc: 1.5,
            competition: 0.3,
            keywordDifficulty: 12,
            intent: "informational",
          }),
        ];
      },
    );

    const result = await research(
      {
        projectId: "project_1",
        keywords: ["Seed Term"],
        locationCode: 2840,
        languageCode: "en",
        resultLimit,
        mode: "auto",
        clickstream: false,
      },
      billingCustomer,
    );

    expect(result.rows).toHaveLength(resultLimit);
    expect(result.rows.map((row) => row.keyword)).not.toContain("overflow");
    expect(result.rows[0]).toMatchObject({
      keyword: "term 0",
      searchVolume: 77,
      cpc: 1.5,
      competition: 0.3,
      keywordDifficulty: 12,
      intent: "informational",
    });
    await mocks.waitUntil.mock.calls[0]?.[0];
  });

  it("does not schedule persistence when research returns no rows", async () => {
    mocks.fetchResearchRowsBySource.mockResolvedValue([]);

    const result = await research(
      {
        projectId: "project_1",
        keywords: ["Seed Term"],
        locationCode: 2840,
        languageCode: "en",
        resultLimit: 150,
        mode: "auto",
        clickstream: false,
      },
      billingCustomer,
    );

    expect(result.rows).toEqual([]);
    expect(mocks.waitUntil).not.toHaveBeenCalled();
  });

  it("persists the next chunk after one upsert rejects", async () => {
    // persistMetricChunks writes 100 rows at a time. term 99 sits in the
    // second chunk, so a rejection in the first chunk must not skip it.
    const rows = [
      metricRow("seed term", { searchVolume: 1 }),
      metricRow("term 0", { searchVolume: 2 }),
      ...Array.from({ length: 98 }, (_, index) =>
        metricRow(`term ${index + 1}`, { searchVolume: 3 }),
      ),
      metricRow("term 99", { searchVolume: 4 }),
    ];
    mocks.fetchResearchRowsBySource.mockImplementation(
      async (params: { source: string }) =>
        params.source === "related" ? rows : [],
    );
    mocks.upsertKeywordMetric.mockImplementation(
      async (row: { keyword: string }) => {
        if (row.keyword === "term 0") throw new Error("d1 rejected");
      },
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await research(
        {
          projectId: "project_1",
          keywords: ["Seed Term"],
          locationCode: 2840,
          languageCode: "en",
          resultLimit: 150,
          mode: "auto",
          clickstream: false,
        },
        billingCustomer,
      );

      expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
      await expect(mocks.waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
      expect(mocks.upsertKeywordMetric).toHaveBeenCalledWith(
        expect.objectContaining({ keyword: "term 99", searchVolume: 4 }),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "keywords.research.persist-metrics failed:",
        "term 0",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
