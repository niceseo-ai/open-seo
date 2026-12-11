import { beforeEach, describe, expect, it, vi } from "vitest";
import { getLatestResults } from "./rankTrackingResults";

const mocks = vi.hoisted(() => ({
  getConfigById: vi.fn(),
  getKeywordsForConfig: vi.fn(),
  getLatestSnapshotsForKeywords: vi.fn(),
  getSnapshotsBeforeDate: vi.fn(),
  getLatestRunForConfig: vi.fn(),
  getEarliestSnapshotsForKeywords: vi.fn(),
}));

vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);

describe("getLatestResults", () => {
  beforeEach(() => {
    mocks.getConfigById.mockResolvedValue({ id: "config_1" });
    mocks.getKeywordsForConfig.mockResolvedValue([]);
    mocks.getLatestSnapshotsForKeywords.mockResolvedValue([]);
    mocks.getSnapshotsBeforeDate.mockResolvedValue([]);
    mocks.getEarliestSnapshotsForKeywords.mockResolvedValue([]);
  });

  it("keeps snapshot freshness when a newer run fails before writing snapshots", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue([
      {
        id: "kw_1",
        keyword: "open seo",
        searchVolume: 100,
        keywordDifficulty: 10,
        cpc: 1,
      },
    ]);
    mocks.getLatestSnapshotsForKeywords.mockResolvedValue([
      {
        trackingKeywordId: "kw_1",
        device: "desktop",
        runId: "run_1",
        checkedAt: "2026-08-01 10:00:00",
        position: 3,
        url: "https://example.com/",
        serpFeatures: null,
      },
    ]);
    mocks.getLatestRunForConfig.mockResolvedValue({
      id: "run_2",
      status: "failed",
      errorMessage: "Provider request timed out",
    });

    await expect(
      getLatestResults("config_1", "project_1"),
    ).resolves.toMatchObject({
      run: {
        id: "run_2",
        lastCheckedAt: "2026-08-01 10:00:00",
        status: "failed",
        errorMessage: "Provider request timed out",
      },
    });
  });

  it("tags each device with the run that wrote it and exposes run identity", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue([
      {
        id: "kw_1",
        keyword: "a",
        searchVolume: 1,
        keywordDifficulty: 1,
        cpc: 1,
      },
      {
        id: "kw_2",
        keyword: "b",
        searchVolume: 1,
        keywordDifficulty: 1,
        cpc: 1,
      },
    ]);
    mocks.getLatestSnapshotsForKeywords.mockResolvedValue([
      {
        trackingKeywordId: "kw_1",
        device: "desktop",
        runId: "run_full",
        checkedAt: "2026-12-01 10:00:00",
        position: 3,
        url: null,
        serpFeatures: null,
      },
      {
        trackingKeywordId: "kw_1",
        device: "mobile",
        runId: "run_subset",
        checkedAt: "2026-12-08 10:00:00",
        position: 5,
        url: null,
        serpFeatures: null,
      },
    ]);
    mocks.getLatestRunForConfig.mockResolvedValue({
      id: "run_subset",
      status: "completed",
      errorMessage: null,
      completedAt: "2026-12-08 10:01:00",
      isSubsetRun: true,
    });

    const { rows, run } = await getLatestResults("config_1", "project_1");

    expect(run).toEqual({
      id: "run_subset",
      lastCheckedAt: "2026-12-08 10:00:00",
      status: "completed",
      errorMessage: null,
      completedAt: "2026-12-08 10:01:00",
      isSubsetRun: true,
    });
    expect(rows[0]?.desktop).toMatchObject({
      position: 3,
      runId: "run_full",
      checkedAt: "2026-12-01 10:00:00",
    });
    expect(rows[0]?.mobile).toMatchObject({
      position: 5,
      runId: "run_subset",
      checkedAt: "2026-12-08 10:00:00",
    });
    // Never checked: present as null, not dropped.
    expect(rows[1]?.desktop).toMatchObject({ runId: null, checkedAt: null });
    expect(rows[1]?.mobile).toMatchObject({ runId: null, checkedAt: null });
  });

  it("surfaces the latest failed run and its error message", async () => {
    mocks.getLatestRunForConfig.mockResolvedValue({
      id: "run_1",
      status: "failed",
      errorMessage: "Provider request timed out",
    });

    await expect(
      getLatestResults("config_1", "project_1"),
    ).resolves.toMatchObject({
      run: {
        id: "run_1",
        lastCheckedAt: null,
        status: "failed",
        errorMessage: "Provider request timed out",
        // Missing on the row: null/false, never undefined.
        completedAt: null,
        isSubsetRun: false,
      },
    });
  });
});
