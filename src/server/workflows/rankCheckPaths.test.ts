import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import {
  normalizeLiveBatchOutcome,
  runLiveCheck,
  runQueuedCheck,
} from "./rankCheckPaths";

const mocks = vi.hoisted(() => ({
  insertSnapshots: vi.fn(),
  updateRun: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  fetchRankCheckTaskResult: vi.fn(),
  rankCheck: vi.fn(),
  rankCheckTaskPost: vi.fn(),
  /** Step name -> persisted result handed back instead of running the body. */
  replayed: new Map<string, unknown>(),
}));

vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);
vi.mock("@/server/lib/dataforseo", () => ({
  fetchRankCheckTaskResult: mocks.fetchRankCheckTaskResult,
  MAX_TASKS_PER_POST: 2,
}));
vi.mock("@/server/workflows/pgStep", () => ({
  pgStep: (
    _step: unknown,
    name: string,
    _config: unknown,
    fn: () => unknown,
  ) =>
    mocks.replayed.has(name) ? Promise.resolve(mocks.replayed.get(name)) : fn(),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only sleep is used; step bodies run through the pgStep mock
const step = { sleep: vi.fn(async () => {}) } as unknown as WorkflowStep;

function makeContext(keywordCount: number) {
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the paths only call these two client methods
    client: {
      serp: {
        rankCheck: mocks.rankCheck,
        rankCheckTaskPost: mocks.rankCheckTaskPost,
      },
    } as unknown as Parameters<typeof runLiveCheck>[1]["client"],
    keywords: Array.from({ length: keywordCount }, (_, index) => ({
      id: `kw_${index}`,
      keyword: `keyword ${index}`,
    })),
    devices: "desktop" as const,
    serpDepth: 10,
    domain: "example.com",
    locationCode: 2840,
    languageCode: "en",
    runId: "run_1",
  };
}

// A step.do replay hands back a plain Error: the AppError class and its code
// are gone, only the message survives.
const invalidField = new Error(
  "DataForSEO task_post validation rejection (40501): Invalid Field: 'stop_crawl_on_match'.",
);

describe("runQueuedCheck validation rejections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insertSnapshots.mockResolvedValue(undefined);
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.getSnapshotsForRun.mockResolvedValue([]);
  });

  it("stops posting and skips the live fallback on 40501 Invalid Field", async () => {
    mocks.rankCheckTaskPost.mockRejectedValue(invalidField);

    const stats = await runQueuedCheck(step, makeContext(5));

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledOnce();
    expect(mocks.rankCheck).not.toHaveBeenCalled();
    expect(stats).toEqual({
      queueTasks: 0,
      queueCollected: 0,
      fallbackTasks: 0,
      fallbackChecked: 0,
      firstError: invalidField.message,
    });
  });

  it("still collects tasks posted before the rejected chunk", async () => {
    mocks.rankCheckTaskPost
      .mockResolvedValueOnce([
        {
          keyword: "keyword 0",
          keywordId: "kw_0",
          device: "desktop",
          taskId: "t0",
        },
        {
          keyword: "keyword 1",
          keywordId: "kw_1",
          device: "desktop",
          taskId: "t1",
        },
      ])
      .mockRejectedValue(invalidField);
    mocks.fetchRankCheckTaskResult.mockImplementation(
      async (input: { keywordId: string; keyword: string }) => ({
        status: "completed",
        result: {
          keywordId: input.keywordId,
          keyword: input.keyword,
          position: 3,
          url: "https://example.com/",
          serpFeatures: [],
        },
      }),
    );

    const stats = await runQueuedCheck(step, makeContext(5));

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(2);
    expect(mocks.rankCheck).not.toHaveBeenCalled();
    expect(stats).toMatchObject({
      queueTasks: 2,
      queueCollected: 2,
      fallbackTasks: 0,
      firstError: invalidField.message,
    });
  });

  it("keeps the live fallback for a transient post failure", async () => {
    mocks.rankCheckTaskPost.mockRejectedValue(new Error("socket hang up"));
    mocks.rankCheck.mockRejectedValue(new Error("live\nboom"));

    const stats = await runQueuedCheck(step, makeContext(1));

    expect(mocks.rankCheck).toHaveBeenCalledOnce();
    expect(stats).toMatchObject({
      fallbackTasks: 1,
      fallbackChecked: 0,
      firstError: "live boom",
    });
  });
});

describe("runLiveCheck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insertSnapshots.mockResolvedValue(undefined);
    mocks.updateRun.mockResolvedValue(undefined);
  });

  it("returns the first live-call failure, bounded to one line", async () => {
    mocks.rankCheck
      .mockResolvedValueOnce({
        keywordId: "kw_0",
        keyword: "keyword 0",
        position: 1,
        url: "https://example.com/",
        serpFeatures: [],
      })
      .mockRejectedValue(new Error(`Invalid Field:\n${"x".repeat(300)}`));

    const firstError = await runLiveCheck(step, makeContext(2));

    expect(firstError).toMatch(/^Invalid Field: x+$/);
    expect(firstError).toHaveLength(200);
    expect(mocks.insertSnapshots).toHaveBeenCalledOnce();
  });

  it("returns null when every live call succeeds", async () => {
    mocks.rankCheck.mockResolvedValue({
      keywordId: "kw_0",
      keyword: "keyword 0",
      position: 1,
      url: null,
      serpFeatures: [],
    });

    await expect(runLiveCheck(step, makeContext(1))).resolves.toBeNull();
  });
});

// A workflow in flight across the deploy replays live-batch-* / fallback-batch-*
// results persisted by the old code: a bare snapshot count, not an object.
describe("legacy numeric batch step replay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replayed.clear();
    mocks.insertSnapshots.mockResolvedValue(undefined);
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.getSnapshotsForRun.mockResolvedValue([]);
  });

  it("normalizes a bare count and passes the new shape through", () => {
    expect(normalizeLiveBatchOutcome(7)).toEqual({
      written: 7,
      firstError: null,
    });
    expect(normalizeLiveBatchOutcome(0)).toEqual({
      written: 0,
      firstError: null,
    });
    const current = { written: 2, firstError: "boom" };
    expect(normalizeLiveBatchOutcome(current)).toBe(current);
  });

  it("reads a replayed numeric live-batch step as no error", async () => {
    mocks.replayed.set("live-batch-0", 1);

    await expect(runLiveCheck(step, makeContext(1))).resolves.toBeNull();
    expect(mocks.rankCheck).not.toHaveBeenCalled();
  });

  it("keeps the exact count from a replayed numeric fallback-batch step", async () => {
    mocks.rankCheckTaskPost.mockRejectedValue(new Error("socket hang up"));
    mocks.replayed.set("fallback-batch-0", 1);

    const stats = await runQueuedCheck(step, makeContext(1));

    expect(mocks.rankCheck).not.toHaveBeenCalled();
    expect(stats).toEqual({
      queueTasks: 0,
      queueCollected: 0,
      fallbackTasks: 1,
      fallbackChecked: 1,
      firstError: null,
    });
  });
});
