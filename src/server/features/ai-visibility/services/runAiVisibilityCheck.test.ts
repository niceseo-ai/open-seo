/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- tests read stored run detail back with JSON.parse */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import { JEV_BUDGET_WINDOW_MS, WEEKLY_JEV_CAP_USD } from "./brandNameDecision";
import { runAiVisibilityCheck } from "./runAiVisibilityCheck";

const mocks = vi.hoisted(() => ({
  getValidatedConfig: vi.fn(),
  requireAiVisibilityAccess: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getActivePromptsForConfig: vi.fn(),
  getCompletedRunsForConfig: vi.fn(),
  addRunJevSpend: vi.fn<typeof AiVisibilityRepository.addRunJevSpend>(),
  updateRun: vi.fn(),
  updateRunIfInFlight:
    vi.fn<typeof AiVisibilityRepository.updateRunIfInFlight>(),
  updateConfig: vi.fn(),
  failPendingRun: vi.fn(),
  beginAiVisibilityRun: vi.fn(),
  failRunIfActive: vi.fn(),
  getBrandLookup: vi.fn(),
  explorePrompt: vi.fn(),
  reclaimStaleRunsForConfig: vi.fn(),
  askJevNamed: vi.fn(),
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
      addRunJevSpend: mocks.addRunJevSpend,
      updateRun: mocks.updateRun,
      updateRunIfInFlight: mocks.updateRunIfInFlight,
      updateConfig: mocks.updateConfig,
      failPendingRun: mocks.failPendingRun,
    },
  }),
);
vi.mock("../repositories/aiVisibilityRunCounts", () => ({
  admitAiVisibilityRun: async () => true,
}));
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

/** A successful explorer answer per entry, with only the fields grading reads. */
function explorerAnswer(
  answers: Array<{ model?: string; text: string; brandMentioned: boolean }>,
) {
  return {
    results: answers.map((answer) => ({
      status: "success",
      model: "chat_gpt",
      ...answer,
    })),
  };
}

/** The latest run's stored completion. */
function lastCompletion() {
  return mocks.updateRunIfInFlight.mock.calls.findLast(
    (call) => call[1]?.status === "completed",
  )?.[1];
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
    mocks.addRunJevSpend.mockResolvedValue(true);
  });

  it("uses a literal name without Jev, and does not count Hunter Exteriors", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...config,
      brand: "Jace-Xteriors",
      platforms: '["chat_gpt"]',
    });
    mocks.getProjectForOrganization.mockResolvedValue({
      locationCode: 2124,
      languageCode: "en",
      domain: "jacexteriors.net",
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "prompt_literal", prompt: "where" },
      { id: "prompt_near", prompt: "who else" },
    ]);
    mocks.askJevNamed.mockResolvedValue({ p: 0.04, costUsd: 0.00004 });
    mocks.explorePrompt
      .mockResolvedValueOnce({
        prompt: "where",
        highlightBrand: "Jace-Xteriors",
        fetchedAt: new Date().toISOString(),
        results: [
          {
            status: "success",
            model: "chat_gpt",
            modelName: "gpt",
            text: "Jace\u2011Xteriors serves Lumby.",
            citations: [],
            fanOutQueries: [],
            brandMentioned: false,
            outputTokens: 10,
            webSearch: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        prompt: "who else",
        highlightBrand: "Jace-Xteriors",
        fetchedAt: new Date().toISOString(),
        results: [
          {
            status: "success",
            model: "chat_gpt",
            modelName: "gpt",
            text: "Hunter Exteriors lists Lumby. https://jacexteriors.net/",
            citations: [],
            fanOutQueries: [],
            brandMentioned: true,
            outputTokens: 10,
            webSearch: true,
          },
        ],
      });

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(mocks.askJevNamed).toHaveBeenCalledTimes(1);
    const completedUpdate = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "completed",
    );
    expect(completedUpdate?.[1]).toMatchObject({
      promptsChecked: 2,
      promptsWithBrand: 1,
    });
    const detail = JSON.parse(String(completedUpdate?.[1]?.detail));
    expect(detail.prompts[0].results[0]).toMatchObject({
      brandMentioned: true,
      nameSource: "literal",
      nameProbability: null,
    });
    expect(detail.prompts[1].results[0]).toMatchObject({
      brandMentioned: false,
      nameSource: "jev",
      nameProbability: 0.04,
      nameUnsure: false,
    });
    expect(detail.jevSpendUsd).toBeCloseTo(0.00004);
  });

  it("records Jev being down as undecided, never as a measured 'not named'", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...config,
      brand: "Acme Timber",
      platforms: '["chat_gpt"]',
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "who" },
    ]);
    mocks.askJevNamed.mockRejectedValue(new Error("jev_timeout"));
    // promptExplorer matched only a citation link; Jev must rule on the name.
    mocks.explorePrompt.mockResolvedValueOnce(
      explorerAnswer([
        {
          text: "A timber shop in town is often recommended for live-edge tables.",
          brandMentioned: true,
        },
      ]),
    );

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    const completed = lastCompletion();
    // PR #39 stored promptsChecked 1, promptsWithBrand 0 here: a false drop.
    expect(completed).toMatchObject({
      promptsChecked: 0,
      promptsWithBrand: null,
    });
    const detail = JSON.parse(String(completed?.detail));
    expect(detail.promptsUndecided).toBe(1);
    expect(detail.prompts[0].results[0]).toMatchObject({
      brandMentioned: null,
      nameSource: "matcher_fallback",
      nameProbability: null,
      nameUnsure: true,
    });
  });

  it("leaves answers after a mid-pass cap hit undecided, so the count is unknown, not lower", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...config,
      brand: "Acme Timber",
      platforms: '["chat_gpt","claude"]',
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "first" },
      { id: "p2", prompt: "second" },
    ]);
    mocks.askJevNamed.mockResolvedValue({
      p: 0.04,
      costUsd: WEEKLY_JEV_CAP_USD - 0.000001,
    });
    const other = "A timber shop in town builds tables.";
    mocks.explorePrompt
      .mockResolvedValueOnce(
        explorerAnswer([{ text: other, brandMentioned: false }]),
      )
      .mockResolvedValueOnce(
        explorerAnswer([
          { text: other, brandMentioned: false },
          { model: "claude", text: other, brandMentioned: false },
        ]),
      );

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "scheduled",
      nameBudget: { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD },
    });

    expect(mocks.askJevNamed).toHaveBeenCalledTimes(1);
    const completed = lastCompletion();
    expect(completed).toMatchObject({
      promptsChecked: 1,
      promptsWithBrand: null,
    });
    const detail = JSON.parse(String(completed?.detail));
    expect(detail.promptsUndecided).toBe(1);
    expect(detail.prompts[1].results).toMatchObject([
      { brandMentioned: null },
      { brandMentioned: null },
    ]);
  });

  it("does not reset the weekly Jev cap on the next scheduler tick", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...config,
      brand: "Acme Timber",
      platforms: '["chat_gpt"]',
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "who" },
    ]);
    mocks.askJevNamed.mockResolvedValue({
      p: 0.97,
      costUsd: WEEKLY_JEV_CAP_USD - 0.000001,
    });
    // The durable ledger outlives each tick's in-memory budget.
    let recorded = 0;
    mocks.addRunJevSpend.mockImplementation(async ({ usd, capUsd }) => {
      if (capUsd !== undefined && recorded + usd > capUsd) return false;
      recorded += usd;
      return true;
    });
    const answer = () =>
      explorerAnswer([
        { text: "A timber shop in town builds tables.", brandMentioned: false },
      ]);
    // Each tick builds a fresh budget, exactly like runScheduledAiVisibilityChecks.
    const tick = () =>
      runAiVisibilityCheck({
        configId: "config_1",
        projectId: "project_1",
        billingCustomer,
        trigger: "scheduled",
        nameBudget: { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD },
      });

    mocks.explorePrompt.mockResolvedValueOnce(answer());
    await tick();
    const reserve = mocks.addRunJevSpend.mock.calls[0]?.[0];
    expect(reserve).toMatchObject({
      runId: "run_1",
      capUsd: WEEKLY_JEV_CAP_USD,
    });
    const since = Date.parse(String(reserve?.sinceIso));
    expect(Date.now() - since).toBeGreaterThanOrEqual(JEV_BUDGET_WINDOW_MS);
    expect(Date.now() - since).toBeLessThan(JEV_BUDGET_WINDOW_MS + 60_000);
    // Reserved before the call, so a run that dies after it still counts.
    expect(mocks.addRunJevSpend.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.askJevNamed.mock.invocationCallOrder[0],
    );
    const first = JSON.parse(String(lastCompletion()?.detail));
    expect(first.jevSpendUsd).toBeCloseTo(recorded, 12);

    mocks.explorePrompt.mockResolvedValueOnce(answer());
    await tick();

    expect(mocks.askJevNamed).toHaveBeenCalledTimes(1);
    const second = JSON.parse(String(lastCompletion()?.detail));
    expect(second.prompts[0].results[0].brandMentioned).toBeNull();
  });

  it("keeps the reserved spend of a run that fails after asking Jev", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...config,
      brand: "Acme Timber",
      platforms: '["chat_gpt"]',
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "who" },
    ]);
    mocks.askJevNamed.mockResolvedValue({ p: 0.97, costUsd: 0.00003 });
    mocks.explorePrompt.mockResolvedValueOnce(
      explorerAnswer([
        { text: "A timber shop in town builds tables.", brandMentioned: false },
      ]),
    );
    mocks.updateRunIfInFlight.mockImplementation(async (_id, data) => {
      if (data.status === "completed") throw new Error("d1 write failed");
      return true;
    });

    await expect(
      runAiVisibilityCheck({
        configId: "config_1",
        projectId: "project_1",
        billingCustomer,
        trigger: "scheduled",
        nameBudget: { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD },
      }),
    ).rejects.toThrow("d1 write failed");

    expect(mocks.askJevNamed).toHaveBeenCalledTimes(1);
    // Reserve, then settle to the reported cost, both on the run row before
    // it fails; failing the run leaves its detail (and spend) in place.
    const recorded = mocks.addRunJevSpend.mock.calls.reduce(
      (sum, [call]) => sum + call.usd,
      0,
    );
    expect(recorded).toBeCloseTo(0.00003, 12);
    expect(mocks.failRunIfActive).toHaveBeenCalledWith(
      "run_1",
      "AI visibility check failed (INTERNAL_ERROR)",
    );
  });
});
