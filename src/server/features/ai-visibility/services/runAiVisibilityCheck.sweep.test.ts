import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import type { RunDetail } from "./aiVisibilityRunDetail";
import { runAiVisibilityCheck } from "./runAiVisibilityCheck";

const mocks = vi.hoisted(() => ({
  getValidatedConfig: vi.fn(),
  requireAiVisibilityAccess: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getActivePromptsForConfig: vi.fn(),
  getCompletedRunsForConfig: vi.fn(),
  updateRun: vi.fn(),
  updateRunIfInFlight:
    vi.fn<typeof AiVisibilityRepository.updateRunIfInFlight>(),
  updateConfig: vi.fn(),
  beginAiVisibilityRun: vi.fn(),
  failRunIfActive: vi.fn(),
  getBrandLookup: vi.fn(),
  explorePrompt: vi.fn(),
  reclaimStaleRunsForConfig: vi.fn(),
  askJevNamed: vi.fn(),
  admitAiVisibilityRun: vi.fn(async () => true),
}));

vi.mock(
  "@/server/features/ai-visibility/services/AiVisibilityManagementService",
  () => ({
    AiVisibilityManagementService: {
      getValidatedConfig: mocks.getValidatedConfig,
      requireAiVisibilityAccess: mocks.requireAiVisibilityAccess,
    },
  }),
);
vi.mock("@/server/features/projects/repositories/ProjectRepository", () => ({
  ProjectRepository: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock(
  "@/server/features/ai-visibility/repositories/AiVisibilityRepository",
  () => ({
    AiVisibilityRepository: {
      getActivePromptsForConfig: mocks.getActivePromptsForConfig,
      getCompletedRunsForConfig: mocks.getCompletedRunsForConfig,
      addRunJevSpend: vi.fn(async () => true),
      updateRun: mocks.updateRun,
      updateRunIfInFlight: mocks.updateRunIfInFlight,
      updateConfig: mocks.updateConfig,
    },
  }),
);
vi.mock(
  "@/server/features/ai-visibility/repositories/aiVisibilityRunCounts",
  () => ({ admitAiVisibilityRun: mocks.admitAiVisibilityRun }),
);
vi.mock("./aiVisibilityRunGuards", () => ({
  beginAiVisibilityRun: mocks.beginAiVisibilityRun,
  failRunIfActive: mocks.failRunIfActive,
}));
vi.mock("@/server/features/ai-search/services/brandLookup", () => ({
  getBrandLookup: mocks.getBrandLookup,
}));
vi.mock("@/server/features/ai-search/services/promptExplorer", () => ({
  explorePrompt: mocks.explorePrompt,
}));
vi.mock("@/server/lib/dataforseo/llm-models", () => ({
  resolveLatestLlmModelName: vi.fn(async (slug: string) => {
    const map: Record<string, string> = {
      chat_gpt: "gpt-6-luna",
      claude: "claude-sonnet-5-6",
      gemini: "gemini-4-hydrogen",
      perplexity: "sonar-reasoning-pro",
    };
    return map[slug] ?? slug;
  }),
  isKnownLlmModelName: vi.fn(async () => true),
}));
vi.mock("./aiVisibilityReconciler", () => ({
  reclaimStaleRunsForConfig: mocks.reclaimStaleRunsForConfig,
}));
vi.mock("./jevBrandName", () => ({
  askJevNamed: mocks.askJevNamed,
}));

const billingCustomer = {
  userId: "user_1",
  userEmail: "user@test.com",
  organizationId: "org_1",
  projectId: "project_1",
};

const config = {
  id: "config_1",
  projectId: "project_1",
  brand: "Acme",
  competitors: "[]",
  platforms: '["google"]',
  scheduleInterval: "weekly" as const,
  promptSetVersion: 1,
  isActive: true,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function completedCall() {
  return mocks.updateRunIfInFlight.mock.calls.find(
    (call) => call[1]?.status === "completed",
  );
}

function completedDetail(): RunDetail {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stored run detail read back with JSON.parse
  return JSON.parse(String(completedCall()?.[1]?.detail)) as RunDetail;
}

describe("runAiVisibilityCheck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAiVisibilityAccess.mockResolvedValue(undefined);
    mocks.getValidatedConfig.mockResolvedValue(config);
    mocks.getProjectForOrganization.mockResolvedValue({
      locationCode: 2840,
      languageCode: "en",
    });
    mocks.beginAiVisibilityRun.mockResolvedValue({ ok: true, runId: "run_1" });
    mocks.updateRunIfInFlight.mockResolvedValue(true);
    mocks.getBrandLookup.mockResolvedValue({
      query: "Acme",
      resolvedTarget: "acme.com",
      fetchedAt: new Date().toISOString(),
      hasData: true,
      perPlatform: [{ platform: "google", mentions: 5, impressions: null }],
      topPages: [],
      shareOfVoice: null,
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "prompt_1", prompt: "best tools" },
    ]);
    mocks.getCompletedRunsForConfig.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["scheduled", "manual"] as const)(
    "grades each prompt without a brand lookup for a %s prompt-only run",
    async (trigger) => {
      mocks.getValidatedConfig.mockResolvedValue({
        ...config,
        platforms: '["chat_gpt","google"]',
        skipBrandLookup: true,
      });
      const prompts = [
        { id: "one", prompt: "first" },
        { id: "two", prompt: "second" },
      ];
      mocks.getActivePromptsForConfig.mockResolvedValue(prompts);
      mocks.askJevNamed.mockResolvedValueOnce({ p: 0.01, costUsd: 0 });
      for (const text of [config.brand, "No suggestions"]) {
        mocks.explorePrompt.mockResolvedValueOnce({
          results: [
            {
              model: "chat_gpt",
              status: "success",
              text,
              brandMentioned: false,
            },
          ],
        });
      }

      await runAiVisibilityCheck({
        configId: config.id,
        projectId: config.projectId,
        billingCustomer,
        trigger,
      });

      expect(mocks.getBrandLookup).not.toHaveBeenCalled();
      expect(mocks.explorePrompt).toHaveBeenCalledTimes(prompts.length);
      for (const { prompt } of prompts) {
        expect(mocks.explorePrompt).toHaveBeenCalledWith(
          expect.objectContaining({ prompt }),
          billingCustomer,
          { skipCacheRead: true },
        );
      }
      expect(mocks.askJevNamed).toHaveBeenCalledTimes(1);
      expect(completedCall()?.[1]).toMatchObject({
        totalMentions: null,
        shareOfVoicePct: null,
        promptsChecked: 2,
        promptsWithBrand: 1,
      });
      expect(completedDetail()).toMatchObject({
        brandLookup: null,
        brandLookupSkipped: true,
        prompts: [
          { results: [{ brandMentioned: true, nameSource: "literal" }] },
          { results: [{ brandMentioned: false, nameSource: "jev" }] },
        ],
      });
      expect(completedCall()?.[1]?.costNote).toContain(
        "brand lookup skipped (prompt-only)",
      );
    },
  );

  it.each([
    ["manual", 0],
    ["manual", 1],
    ["scheduled", 2],
    ["scheduled", 3],
  ] as const)(
    "runs a full sweep for a %s trigger (week offset %i) with every configured engine",
    async (trigger, weekOffset) => {
      vi.useFakeTimers();
      vi.setSystemTime(
        new Date(Date.parse("2026-06-01T12:00:00.000Z") + weekOffset * WEEK_MS),
      );
      mocks.getValidatedConfig.mockResolvedValue({
        ...config,
        platforms: '["chat_gpt","google","perplexity"]',
      });
      mocks.explorePrompt.mockResolvedValue({
        prompt: "best tools",
        highlightBrand: "Acme",
        fetchedAt: new Date().toISOString(),
        results: [
          { status: "success", model: "chat_gpt", brandMentioned: true },
        ],
      });

      await runAiVisibilityCheck({
        configId: "config_1",
        projectId: "project_1",
        billingCustomer,
        trigger,
      });

      expect(mocks.getBrandLookup).toHaveBeenCalledTimes(1);
      expect(mocks.getCompletedRunsForConfig).not.toHaveBeenCalled();
      expect(mocks.explorePrompt).toHaveBeenCalledTimes(1);
      expect(mocks.explorePrompt).toHaveBeenCalledWith(
        expect.objectContaining({ models: ["chat_gpt", "perplexity"] }),
        billingCustomer,
        { skipCacheRead: true },
      );
      expect(mocks.explorePrompt).toHaveBeenCalledWith(
        expect.not.objectContaining({
          modelNameOverrides: { perplexity: "sonar" },
        }),
        billingCustomer,
        { skipCacheRead: true },
      );
      const detail = completedDetail();
      expect(detail.brandLookupSkipped).toBe(false);
      expect(detail.sweep).toBe("full");
      expect(detail.models).toEqual(["chat_gpt", "perplexity"]);
      expect(detail.brandLookup).not.toHaveProperty("reusedFromRunId");
      const costNote = String(completedCall()?.[1]?.costNote);
      expect(costNote).toMatch(
        /^full sweep \(2 engine\(s\): chat_gpt, perplexity\); brand lookup cache\/paid uncertain/,
      );
      expect(costNote).not.toContain("pulse");
    },
  );

  it("keeps the lookup when explicitly enabled", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...config,
      skipBrandLookup: false,
    });
    await runAiVisibilityCheck({
      configId: config.id,
      projectId: config.projectId,
      billingCustomer,
      trigger: "manual",
    });
    expect(mocks.getBrandLookup).toHaveBeenCalledTimes(1);
    expect(completedCall()?.[1]?.totalMentions).toBe(5);
  });

  it("asks no prompt engine when the config has none, and still fetches the brand lookup", async () => {
    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "scheduled",
    });

    expect(mocks.getBrandLookup).toHaveBeenCalledTimes(1);
    expect(mocks.explorePrompt).not.toHaveBeenCalled();
    expect(completedDetail()).toMatchObject({ sweep: "full", models: [] });
    expect(completedCall()?.[1]?.costNote).toBe(
      "full sweep (0 engine(s): ); brand lookup cache/paid uncertain",
    );
  });
});
