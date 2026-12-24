import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTrend } from "./aiVisibilityResults";

const mocks = vi.hoisted(() => ({
  getConfigsForProject: vi.fn(),
  getConfigById: vi.fn(),
  getPromptsForConfig: vi.fn(),
  getLatestCompletedRunForConfig: vi.fn(),
  getActiveRunForConfig: vi.fn().mockResolvedValue(null),
  getLatestAttemptForConfig: vi.fn().mockResolvedValue(null),
  getCompletedRunsForConfig: vi.fn(),
  getRunById: vi.fn(),
}));

vi.mock(
  "@/server/features/ai-visibility/repositories/AiVisibilityRepository",
  () => ({ AiVisibilityRepository: mocks }),
);

const config = {
  id: "config_1",
  projectId: "project_1",
  brand: "TWA Studio",
  competitors: "[]",
  platforms: '["chat_gpt","claude","gemini","perplexity"]',
  scheduleInterval: "manual" as const,
  promptSetVersion: 43,
  isActive: true,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const ALL_FOUR = ["chat_gpt", "claude", "gemini", "perplexity"] as const;

const DEC23_MODELS = {
  chat_gpt: "gpt-6-luna",
  claude: "claude-sonnet-5-6",
  gemini: "gemini-4-hydrogen",
  perplexity: "sonar-reasoning-pro",
};

const DEC21_MODELS = {
  chat_gpt: "gpt-5.4-mini",
  claude: "claude-sonnet-4-6",
  gemini: "gemini-3.8-flash",
  perplexity: "sonar-reasoning-pro",
};

function promptCellsFor(map: Record<string, string | null>) {
  return [
    {
      results: Object.entries(map).map(([model, modelName]) => ({
        status: "success",
        model,
        modelName,
      })),
    },
  ];
}

function provedDetail(
  pinned: Record<string, string>,
  returned: Record<string, string | null> = pinned,
) {
  return JSON.stringify({
    sweep: "full",
    models: ALL_FOUR,
    resolvedModels: pinned,
    prompts: promptCellsFor(returned),
  });
}

const makeRun = (
  id: string,
  finishedAt: string,
  promptsWithBrand: number,
  detail: string | null | undefined,
) => ({
  id,
  finishedAt,
  promptSetVersion: 43,
  totalMentions: null,
  shareOfVoicePct: null,
  promptsWithBrand,
  promptsChecked: 10,
  detail,
});

describe("aiVisibilityResults pinned model comparisons", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigsForProject.mockResolvedValue([config]);
    mocks.getConfigById.mockResolvedValue(config);
  });

  it("computes delta only when both runs prove matching returned models consistent with pins", async () => {
    const dec23Detail = provedDetail(DEC23_MODELS);
    const dec21Detail = provedDetail(DEC21_MODELS);
    mocks.getCompletedRunsForConfig.mockResolvedValue([
      makeRun("run_t1", "2026-12-30T00:00:00.000Z", 6, dec23Detail),
      makeRun("run_t0", "2026-12-23T00:00:00.000Z", 4, dec23Detail),
      makeRun("run_old", "2026-12-09T00:00:00.000Z", 3, dec21Detail),
    ]);

    const trend = await getTrend("project_1");
    expect(trend.runs[0]?.delta).toMatchObject({
      promptsWithBrand: 2,
      promptsChecked: 0,
    });
    expect(trend.runs[1]?.delta).toBeNull();
  });

  it("allows matching dated snapshots of the same requested pin and rejects snapshot drift", async () => {
    const dec21DatedA = provedDetail(DEC21_MODELS, {
      ...DEC21_MODELS,
      chat_gpt: "gpt-5.4-mini-2026-03-17",
    });
    const dec21DatedB = provedDetail(DEC21_MODELS, {
      ...DEC21_MODELS,
      chat_gpt: "gpt-5.4-mini-2026-12-01",
    });
    mocks.getCompletedRunsForConfig.mockResolvedValue([
      makeRun("run_3", "2026-12-30T00:00:00.000Z", 7, dec21DatedB),
      makeRun("run_2", "2026-12-23T00:00:00.000Z", 5, dec21DatedA),
      makeRun("run_1", "2026-12-16T00:00:00.000Z", 3, dec21DatedA),
    ]);

    const trend = await getTrend("project_1");
    expect(trend.runs[0]?.delta).toBeNull();
    expect(trend.runs[1]?.delta).toMatchObject({
      promptsWithBrand: 2,
      promptsChecked: 0,
    });
  });

  it.each<{ label: string; olderDetail: string | null | undefined }>([
    { label: "missing detail", olderDetail: null },
    {
      label: "requested pins present without prompt response proof",
      olderDetail: JSON.stringify({
        sweep: "full",
        models: ALL_FOUR,
        resolvedModels: DEC23_MODELS,
      }),
    },
    {
      label: "requested pin conflicts with returned response modelName",
      olderDetail: provedDetail(DEC23_MODELS, {
        ...DEC23_MODELS,
        chat_gpt: "gpt-5.4-mini",
      }),
    },
    {
      label: "missing modelName on one successful response cell",
      olderDetail: provedDetail(DEC23_MODELS, {
        ...DEC23_MODELS,
        gemini: null,
      }),
    },
    {
      label: "incomplete resolvedModels (only 3 of 4 engines proved)",
      olderDetail: JSON.stringify({
        sweep: "full",
        models: ALL_FOUR,
        resolvedModels: {
          chat_gpt: "gpt-6-luna",
          claude: "claude-sonnet-5-6",
          perplexity: "sonar-reasoning-pro",
        },
        prompts: promptCellsFor(DEC23_MODELS),
      }),
    },
    {
      label: "mid-run model drift across prompts in the same run",
      olderDetail: JSON.stringify({
        sweep: "full",
        models: ALL_FOUR,
        resolvedModels: DEC23_MODELS,
        prompts: [
          ...promptCellsFor(DEC23_MODELS),
          {
            results: [
              {
                status: "success",
                model: "chat_gpt",
                modelName: "gpt-5.4-mini",
              },
            ],
          },
        ],
      }),
    },
  ])(
    "suppresses delta when response proof is missing or conflicting ($label)",
    async ({ olderDetail }) => {
      const completeDetail = provedDetail(DEC23_MODELS);
      mocks.getCompletedRunsForConfig.mockResolvedValue([
        makeRun("run_new", "2026-12-30T00:00:00.000Z", 7, completeDetail),
        makeRun("run_old", "2026-12-23T00:00:00.000Z", 4, olderDetail),
      ]);

      const trend = await getTrend("project_1");
      expect(trend.runs[0]?.delta).toBeNull();
    },
  );

  it("allows comparison when both runs prove complete consistent models via prompt cells", async () => {
    const legacyConsistent = JSON.stringify({
      sweep: "full",
      models: ["chat_gpt", "perplexity"],
      prompts: promptCellsFor({
        chat_gpt: "gpt-6-luna",
        perplexity: "sonar-reasoning-pro",
      }),
    });
    mocks.getCompletedRunsForConfig.mockResolvedValue([
      makeRun("run_2", "2026-12-30T00:00:00.000Z", 8, legacyConsistent),
      makeRun("run_1", "2026-12-23T00:00:00.000Z", 5, legacyConsistent),
    ]);

    const trend = await getTrend("project_1");
    expect(trend.runs[0]?.delta).toMatchObject({
      promptsWithBrand: 3,
      promptsChecked: 0,
    });
  });
});
