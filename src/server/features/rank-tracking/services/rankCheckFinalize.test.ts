import { beforeEach, describe, expect, it, vi } from "vitest";
import { completeRankCheckRunFromSnapshots } from "./rankCheckFinalize";

const mocks = vi.hoisted(() => ({
  getSnapshotsForRun: vi.fn(),
  updateRun: vi.fn(),
  updateConfig: vi.fn(),
}));

vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);

const baseRun = {
  id: "run_1",
  configId: "config_1",
  projectId: "project_1",
  status: "running" as const,
  keywordsTotal: 2,
  keywordsChecked: 2,
  isSubsetRun: false,
  errorMessage: null,
  startedAt: "2026-09-12T06:00:00.000Z",
  completedAt: null,
};

describe("completeRankCheckRunFromSnapshots", () => {
  beforeEach(() => {
    mocks.getSnapshotsForRun.mockReset();
    mocks.updateRun.mockReset();
    mocks.updateConfig.mockReset();
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.updateConfig.mockResolvedValue(undefined);
  });

  it("completes a running run when every keyword has a snapshot", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([
      { trackingKeywordId: "kw_1" },
      { trackingKeywordId: "kw_1" },
      { trackingKeywordId: "kw_2" },
    ]);

    const result = await completeRankCheckRunFromSnapshots({ run: baseRun });

    expect(result).toMatchObject({
      keywordsChecked: 2,
      keywordsTotal: 2,
    });
    expect(mocks.updateRun).toHaveBeenCalledWith(
      "run_1",
      expect.objectContaining({
        status: "completed",
        keywordsChecked: 2,
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
        completedAt: expect.any(String),
      }),
    );
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      "config_1",
      "project_1",
      expect.objectContaining({
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
        lastCheckedAt: expect.any(String),
        lastSkipReason: null,
      }),
    );
  });

  it("skips when snapshot coverage is still incomplete and requireFullCoverage is set", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([{ trackingKeywordId: "kw_1" }]);

    await expect(
      completeRankCheckRunFromSnapshots({
        run: baseRun,
        requireFullCoverage: true,
      }),
    ).resolves.toBeNull();
    expect(mocks.updateRun).not.toHaveBeenCalled();
  });

  it("completes partial coverage when requireFullCoverage is off", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([{ trackingKeywordId: "kw_1" }]);

    const result = await completeRankCheckRunFromSnapshots({ run: baseRun });
    expect(result).toMatchObject({
      status: "completed",
      keywordsChecked: 1,
      keywordsTotal: 2,
    });
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      "config_1",
      "project_1",
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
      expect.objectContaining({ lastCheckedAt: expect.any(String) }),
    );
    expect(mocks.updateRun).toHaveBeenCalledWith(
      "run_1",
      expect.objectContaining({
        status: "completed",
        keywordsChecked: 1,
        errorMessage: "1 keyword(s) could not be checked",
      }),
    );
  });

  it("fails a run with zero snapshots and keeps the config's lastCheckedAt", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([]);

    const result = await completeRankCheckRunFromSnapshots({
      run: baseRun,
      batchError: "DataForSEO task_post validation rejection (40501)",
    });

    expect(result).toMatchObject({
      status: "failed",
      keywordsChecked: 0,
      keywordsTotal: 2,
    });
    expect(mocks.updateRun).toHaveBeenCalledWith("run_1", {
      status: "failed",
      keywordsChecked: 0,
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
      completedAt: expect.any(String),
      errorMessage:
        "Completed 0 of 2 keyword(s). Error: DataForSEO task_post validation rejection (40501)",
    });
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("fails a zero-snapshot run without a batch error", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([]);

    const result = await completeRankCheckRunFromSnapshots({ run: baseRun });

    expect(result).toMatchObject({ status: "failed", keywordsChecked: 0 });
    expect(mocks.updateRun).toHaveBeenCalledWith(
      "run_1",
      expect.objectContaining({
        status: "failed",
        errorMessage: "2 keyword(s) could not be checked",
      }),
    );
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("skips terminal runs", async () => {
    await expect(
      completeRankCheckRunFromSnapshots({
        run: { ...baseRun, status: "completed" },
      }),
    ).resolves.toBeNull();
    expect(mocks.getSnapshotsForRun).not.toHaveBeenCalled();
  });

  it.each([
    { keywordsTotal: 0, label: "zero" },
    { keywordsTotal: Number.NaN, label: "NaN" },
    { keywordsTotal: Number.NEGATIVE_INFINITY, label: "non-finite" },
    { keywordsTotal: -1, label: "negative" },
  ])(
    "fails a $label total with zero snapshots and does not bump lastCheckedAt",
    async ({ keywordsTotal }) => {
      mocks.getSnapshotsForRun.mockResolvedValue([]);

      const result = await completeRankCheckRunFromSnapshots({
        run: { ...baseRun, keywordsTotal },
        batchError: "DataForSEO task_post validation rejection (40501)",
      });

      expect(result).toMatchObject({
        status: "failed",
        keywordsChecked: 0,
        keywordsTotal: 0,
      });
      expect(mocks.updateRun).toHaveBeenCalledWith(
        "run_1",
        expect.objectContaining({
          status: "failed",
          keywordsChecked: 0,
          errorMessage:
            "Rank check produced no keyword snapshots. Error: DataForSEO task_post validation rejection (40501)",
        }),
      );
      expect(mocks.updateConfig).not.toHaveBeenCalled();
    },
  );

  it("fails a zero total with no batch error instead of completing an empty run", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([]);

    const result = await completeRankCheckRunFromSnapshots({
      run: { ...baseRun, keywordsTotal: 0 },
    });

    expect(result).toMatchObject({
      status: "failed",
      keywordsChecked: 0,
      keywordsTotal: 0,
    });
    expect(mocks.updateRun).toHaveBeenCalledWith(
      "run_1",
      expect.objectContaining({
        status: "failed",
        errorMessage: "Rank check produced no keyword snapshots",
      }),
    );
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("keeps a zero-total run open for the watchdog until a snapshot exists", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([]);

    await expect(
      completeRankCheckRunFromSnapshots({
        run: { ...baseRun, keywordsTotal: 0 },
        requireFullCoverage: true,
      }),
    ).resolves.toBeNull();
    expect(mocks.updateRun).not.toHaveBeenCalled();
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("closes a zero-total run once snapshots exist so paid results stay visible", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([
      { trackingKeywordId: "kw_1" },
      { trackingKeywordId: "kw_1" },
    ]);

    const result = await completeRankCheckRunFromSnapshots({
      run: { ...baseRun, keywordsTotal: 0 },
      requireFullCoverage: true,
    });

    expect(result).toMatchObject({
      status: "completed",
      keywordsChecked: 1,
      keywordsTotal: 1,
    });
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      "config_1",
      "project_1",
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
      expect.objectContaining({ lastCheckedAt: expect.any(String) }),
    );
  });

  it("counts each keyword once when snapshots repeat it", async () => {
    mocks.getSnapshotsForRun.mockResolvedValue([
      { trackingKeywordId: "kw_1" },
      { trackingKeywordId: "kw_1" },
      { trackingKeywordId: "kw_2" },
      { trackingKeywordId: "kw_2" },
    ]);

    const result = await completeRankCheckRunFromSnapshots({
      run: { ...baseRun, keywordsTotal: 4 },
    });

    expect(result).toMatchObject({
      status: "completed",
      keywordsChecked: 2,
      keywordsTotal: 4,
    });
    expect(mocks.updateRun).toHaveBeenCalledWith(
      "run_1",
      expect.objectContaining({
        status: "completed",
        keywordsChecked: 2,
        errorMessage: "2 keyword(s) could not be checked",
      }),
    );
  });
});
