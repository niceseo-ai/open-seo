import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listSavedKeywordsByProject: vi.fn(),
  upsertKeywordMetric: vi.fn(),
  fetchKeywordMetricsForList: vi.fn(),
}));

vi.mock(
  "@/server/features/keywords/repositories/KeywordResearchRepository",
  () => ({
    KeywordResearchRepository: {
      listSavedKeywordsByProject: mocks.listSavedKeywordsByProject,
      upsertKeywordMetric: mocks.upsertKeywordMetric,
    },
  }),
);
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: vi.fn(() => ({})),
  fetchKeywordMetricsForList: mocks.fetchKeywordMetricsForList,
}));

import { refreshSavedKeywordMetrics } from "./refresh-metrics";

describe("refreshSavedKeywordMetrics", () => {
  beforeEach(() => {
    mocks.listSavedKeywordsByProject.mockReset();
    mocks.upsertKeywordMetric.mockReset();
    mocks.fetchKeywordMetricsForList.mockReset();
    mocks.upsertKeywordMetric.mockResolvedValue(undefined);
  });

  it("merges duplicate provider rows and counts only saved keywords written", async () => {
    mocks.listSavedKeywordsByProject.mockResolvedValue({
      rows: [
        {
          row: {
            keyword: "alpha",
            locationCode: 2840,
            languageCode: "en",
          },
          metric: null,
          tags: [],
        },
      ],
      totalCount: 1,
      tags: [],
    });
    mocks.fetchKeywordMetricsForList.mockResolvedValue([
      {
        keyword: "Alpha",
        searchVolume: 0,
        cpc: null,
        competition: null,
        competitionLevel: null,
        keywordDifficulty: 3,
        intent: "informational",
        monthlySearches: [],
      },
      {
        keyword: "alpha",
        searchVolume: null,
        cpc: 2,
        competition: 0.1,
        competitionLevel: "LOW",
        keywordDifficulty: null,
        intent: null,
        monthlySearches: [{ year: 2026, month: 1, searchVolume: 0 }],
      },
      {
        keyword: "not-saved",
        searchVolume: 99,
        cpc: 9,
        competition: null,
        competitionLevel: null,
        keywordDifficulty: 1,
        intent: "navigational",
        monthlySearches: [],
      },
    ]);

    const result = await refreshSavedKeywordMetrics(
      { projectId: "project_1" },
      {
        organizationId: "org_1",
        userId: "user_1",
        userEmail: "user@example.com",
      },
    );

    expect(result).toEqual({ updated: 1 });
    expect(mocks.upsertKeywordMetric).toHaveBeenCalledTimes(1);
    expect(mocks.upsertKeywordMetric).toHaveBeenCalledWith({
      projectId: "project_1",
      keyword: "alpha",
      locationCode: 2840,
      languageCode: "en",
      searchVolume: 0,
      cpc: 2,
      competition: 0.1,
      keywordDifficulty: 3,
      intent: "informational",
      monthlySearchesJson: JSON.stringify([
        { year: 2026, month: 1, searchVolume: 0 },
      ]),
    });
  });
});
