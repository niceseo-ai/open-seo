/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- tests read stored run detail back with JSON.parse */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import { runAiVisibilityCheck } from "./runAiVisibilityCheck";

const mocks = vi.hoisted(() => ({
  getValidatedConfig: vi.fn(),
  requireAiVisibilityAccess: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getActivePromptsForConfig: vi.fn(),
  getLatestCompletedRunForConfig: vi.fn(),
  updateRunIfInFlight:
    vi.fn<typeof AiVisibilityRepository.updateRunIfInFlight>(),
  updateConfig: vi.fn(),
  beginAiVisibilityRun: vi.fn(),
  failRunIfActive: vi.fn(),
  getBrandLookup: vi.fn(),
  explorePrompt: vi.fn(),
  askJevNamed: vi.fn(),
  resolveLatestLlmModelName: vi.fn(),
  isKnownLlmModelName: vi.fn(),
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
      getLatestCompletedRunForConfig: mocks.getLatestCompletedRunForConfig,
      addRunJevSpend: vi.fn(async () => true),
      updateRunIfInFlight: mocks.updateRunIfInFlight,
      updateConfig: mocks.updateConfig,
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
vi.mock("./jevBrandName", () => ({ askJevNamed: mocks.askJevNamed }));
vi.mock("@/server/lib/dataforseo/llm-models", () => ({
  resolveLatestLlmModelName: mocks.resolveLatestLlmModelName,
  isKnownLlmModelName: mocks.isKnownLlmModelName,
}));

const billingCustomer = {
  userId: "user_1",
  userEmail: "user@test.com",
  organizationId: "org_1",
  projectId: "project_1",
};

const baseConfig = {
  id: "config_1",
  projectId: "project_1",
  brand: "Acme",
  competitors: "[]",
  platforms: '["chat_gpt","claude","gemini","perplexity"]',
  skipBrandLookup: true,
  scheduleInterval: "manual" as const,
  promptSetVersion: 43,
  isActive: true,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const DEC23_MODELS = {
  chat_gpt: "gpt-6-luna",
  claude: "claude-sonnet-5-6",
  gemini: "gemini-4-hydrogen",
  perplexity: "sonar-reasoning-pro",
} as const;

const okCell = (model: keyof typeof DEC23_MODELS, modelName?: string) => ({
  status: "success" as const,
  model,
  modelName: modelName ?? DEC23_MODELS[model],
  text: "Acme is recommended",
  citations: [],
  fanOutQueries: [],
  brandMentioned: true,
  outputTokens: 80,
  webSearch: true,
});

const errCell = (
  model: keyof typeof DEC23_MODELS,
  upstreamStatusCode: number,
  upstreamErrorCode: string,
) => ({
  status: "error" as const,
  model,
  modelName: DEC23_MODELS[model],
  errorCode: "UPSTREAM_ERROR" as const,
  upstreamStatusCode,
  upstreamErrorCode,
  message: "This model is temporarily unavailable. Please try again.",
});

const explorerReply = (prompt: string, results: unknown[]) => ({
  prompt,
  highlightBrand: "Acme",
  fetchedAt: "2026-12-23T21:15:00.000Z",
  results,
});

describe("runAiVisibilityCheck resilience, pinning, and Q1 stop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAiVisibilityAccess.mockResolvedValue(undefined);
    mocks.getValidatedConfig.mockResolvedValue(baseConfig);
    mocks.getProjectForOrganization.mockResolvedValue({
      locationCode: 2124,
      languageCode: "en",
      domain: "twa.studio",
    });
    mocks.beginAiVisibilityRun.mockResolvedValue({ ok: true, runId: "run_1" });
    mocks.updateRunIfInFlight.mockResolvedValue(true);
    mocks.getLatestCompletedRunForConfig.mockResolvedValue(null);
    mocks.resolveLatestLlmModelName.mockImplementation(
      async (slug: keyof typeof DEC23_MODELS) => DEC23_MODELS[slug],
    );
    mocks.isKnownLlmModelName.mockResolvedValue(true);
  });

  it("retries ONLY failed transient 5xx models once, never 40501 or successful cells", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "best web designer vernon" },
    ]);
    mocks.explorePrompt
      .mockResolvedValueOnce(
        explorerReply("best web designer vernon", [
          okCell("chat_gpt"),
          errCell("claude", 40501, "40501"),
          errCell("gemini", 503, "UPSTREAM_UNAVAILABLE"),
          okCell("perplexity"),
        ]),
      )
      .mockResolvedValueOnce(
        explorerReply("best web designer vernon", [okCell("gemini")]),
      );

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(2);
    expect(mocks.explorePrompt).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        models: ["gemini"],
        modelNameOverrides: DEC23_MODELS,
      }),
      billingCustomer,
      { skipCacheRead: true },
    );

    const completed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "completed",
    );
    const detail = JSON.parse(String(completed?.[1]?.detail));
    expect(detail.prompts[0].results).toMatchObject([
      { model: "chat_gpt", status: "success" },
      { model: "claude", status: "error", upstreamStatusCode: 40501 },
      { model: "gemini", status: "success" },
      { model: "perplexity", status: "success" },
    ]);
  });

  it("never retries a 40501 failure even when all engines fail", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...baseConfig,
      platforms: '["chat_gpt"]',
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "best tools" },
    ]);
    mocks.explorePrompt.mockResolvedValueOnce(
      explorerReply("best tools", [errCell("chat_gpt", 40501, "40501")]),
    );

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(mocks.explorePrompt).toHaveBeenCalledTimes(1);
  });

  it("pins resolved models from baseline across same-version runs and upgrades only retired pins", async () => {
    mocks.getLatestCompletedRunForConfig.mockResolvedValue({
      id: "run_t0",
      promptSetVersion: 43,
      detail: JSON.stringify({
        resolvedModels: {
          chat_gpt: "gpt-5.4-mini",
          claude: "claude-sonnet-4-6",
          gemini: "gemini-3.8-flash",
          perplexity: "sonar-reasoning-pro",
        },
      }),
    });
    mocks.isKnownLlmModelName.mockImplementation(
      async (_slug: string, name: string) => name !== "gemini-3.8-flash",
    );
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
      { id: "p2", prompt: "q2" },
    ]);
    const okFour = (prompt: string) =>
      explorerReply(prompt, [
        okCell("chat_gpt", "gpt-5.4-mini"),
        okCell("claude", "claude-sonnet-4-6"),
        okCell("gemini", "gemini-4-hydrogen"),
        okCell("perplexity", "sonar-reasoning-pro"),
      ]);
    mocks.explorePrompt
      .mockResolvedValueOnce(okFour("q1"))
      .mockResolvedValueOnce(okFour("q2"));

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    const expectedPinned = {
      chat_gpt: "gpt-5.4-mini",
      claude: "claude-sonnet-4-6",
      gemini: "gemini-4-hydrogen",
      perplexity: "sonar-reasoning-pro",
    };
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(2);
    for (let call = 1; call <= 2; call++) {
      expect(mocks.explorePrompt).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({ modelNameOverrides: expectedPinned }),
        billingCustomer,
        { skipCacheRead: true },
      );
    }
    const completed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "completed",
    );
    expect(JSON.parse(String(completed?.[1]?.detail)).resolvedModels).toEqual(
      expectedPinned,
    );
  });

  it("stops a 10-question 4-engine batch after question 1 if any engine errors, respecting skipBrandLookup", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue(
      Array.from({ length: 10 }, (_, idx) => ({
        id: `p_${idx + 1}`,
        prompt: `Question ${idx + 1}`,
      })),
    );
    mocks.explorePrompt.mockResolvedValueOnce(
      explorerReply("Question 1", [
        okCell("chat_gpt"),
        okCell("claude"),
        errCell("gemini", 40501, "40501"),
        okCell("perplexity"),
      ]),
    );

    const result = await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(result).toEqual({ ok: true, runId: "run_1", outcome: "failed" });
    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(1);
    expect(mocks.updateConfig).not.toHaveBeenCalled();

    const failed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "failed",
    );
    expect(failed?.[1]?.error).toBe(
      "Stopped batch after first prompt: engine failure on gemini:gemini-4-hydrogen(40501)",
    );
    const detail = JSON.parse(String(failed?.[1]?.detail));
    expect(detail).toMatchObject({
      abortedAfterFirstPrompt: true,
      firstPromptFailedModels: ["gemini"],
      brandLookup: null,
      brandLookupSkipped: true,
      promptsAttempted: 1,
      resolvedModels: DEC23_MODELS,
    });
    expect(detail.prompts).toHaveLength(1);
  });

  it("completes a 10-question 4-engine batch when question 1 transient 5xx recovers on retry", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue(
      Array.from({ length: 10 }, (_, idx) => ({
        id: `p_${idx + 1}`,
        prompt: `Question ${idx + 1}`,
      })),
    );
    mocks.explorePrompt
      .mockResolvedValueOnce(
        explorerReply("Question 1", [
          okCell("chat_gpt"),
          okCell("claude"),
          errCell("gemini", 503, "UPSTREAM_UNAVAILABLE"),
          okCell("perplexity"),
        ]),
      )
      .mockResolvedValueOnce(explorerReply("Question 1", [okCell("gemini")]));
    for (let i = 2; i <= 10; i++) {
      mocks.explorePrompt.mockResolvedValueOnce(
        explorerReply(`Question ${i}`, [
          okCell("chat_gpt"),
          okCell("claude"),
          okCell("gemini"),
          okCell("perplexity"),
        ]),
      );
    }

    const result = await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(result).toEqual({ ok: true, runId: "run_1", outcome: "completed" });
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(11);
    expect(mocks.explorePrompt).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ models: ["gemini"] }),
      billingCustomer,
      { skipCacheRead: true },
    );
    const completed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "completed",
    );
    expect(completed?.[1]).toMatchObject({
      promptsChecked: 10,
      promptsWithBrand: 10,
    });
  });
});
