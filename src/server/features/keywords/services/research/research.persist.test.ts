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
});
