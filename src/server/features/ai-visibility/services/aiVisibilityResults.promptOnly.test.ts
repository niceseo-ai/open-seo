import { describe, expect, it, vi } from "vitest";
import {
  getLatestResults,
  getPromptResults,
  getTrend,
} from "./aiVisibilityResults";

const mocks = vi.hoisted(() => ({
  getConfigById: vi.fn(),
  getPromptsForConfig: vi.fn(async () => []),
  getLatestCompletedRunForConfig: vi.fn(),
  getActiveRunForConfig: vi.fn(async () => null),
  getLatestAttemptForConfig: vi.fn(async () => null),
  getCompletedRunsForConfig: vi.fn(),
}));

vi.mock("../repositories/AiVisibilityRepository", () => ({
  AiVisibilityRepository: mocks,
}));

const config = {
  id: "config",
  brand: "Sample",
  competitors: "[]",
  platforms: '["chat_gpt"]',
  scheduleInterval: "manual",
  promptSetVersion: 1,
};
const run = {
  id: "current",
  promptSetVersion: 1,
  totalMentions: null,
  shareOfVoicePct: null,
  promptsChecked: 1,
  promptsWithBrand: 1,
  detail: JSON.stringify({
    sweep: "full",
    models: ["chat_gpt"],
    resolvedModels: { chat_gpt: "gpt-6-luna" },
    brandLookup: null,
    brandLookupSkipped: true,
    prompts: [
      {
        promptId: "one",
        prompt: "first",
        results: [
          {
            model: "chat_gpt",
            modelName: "gpt-6-luna",
            status: "success",
            brandMentioned: true,
          },
        ],
      },
    ],
  }),
};

describe("prompt-only results", () => {
  it.each([true, false])(
    "reports the configured mode (%s) even before the first run",
    async (skipBrandLookup) => {
      mocks.getConfigById.mockResolvedValue({ ...config, skipBrandLookup });
      mocks.getLatestCompletedRunForConfig.mockResolvedValueOnce(null);
      const latest = await getLatestResults("project", config.id);
      expect(latest.config?.skipBrandLookup).toBe(skipBrandLookup);
    },
  );

  it("keeps skipped measurements and their changes null while reporting prompt results", async () => {
    mocks.getConfigById.mockResolvedValue({ ...config, skipBrandLookup: true });
    mocks.getLatestCompletedRunForConfig.mockResolvedValue(run);
    mocks.getCompletedRunsForConfig.mockResolvedValue([
      run,
      {
        ...run,
        id: "previous",
        totalMentions: 5,
        shareOfVoicePct: 10,
        promptsWithBrand: 0,
        detail: JSON.stringify({
          sweep: "full",
          models: ["chat_gpt"],
          resolvedModels: { chat_gpt: "gpt-6-luna" },
          prompts: [
            {
              promptId: "one",
              prompt: "first",
              results: [
                {
                  model: "chat_gpt",
                  modelName: "gpt-6-luna",
                  status: "success",
                  brandMentioned: false,
                },
              ],
            },
          ],
        }),
      },
    ]);
    const metrics = {
      totalMentions: null,
      shareOfVoicePct: null,
      partialMentions: false,
    };
    const latest = await getLatestResults("project", config.id);
    expect(latest.config?.skipBrandLookup).toBe(true);
    expect(latest.latestRun).toMatchObject(metrics);
    const trend = await getTrend("project", config.id);
    expect(trend.runs[0]).toMatchObject({
      ...metrics,
      delta: {
        totalMentions: null,
        shareOfVoicePct: null,
        promptsWithBrand: 1,
      },
    });
    const answers = await getPromptResults("project", config.id);
    expect(answers?.summary).toMatchObject({
      questionsChecked: 1,
      questionsWithBrand: 1,
    });
  });
});
