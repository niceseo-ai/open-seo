/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- tests read stored run detail back with JSON.parse */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import { AppError } from "@/server/lib/errors";
import {
  executeAiVisibilityRun,
  runAiVisibilityCheck,
} from "./runAiVisibilityCheck";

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

const okCell = (model: keyof typeof DEC23_MODELS) => ({
  status: "success" as const,
  model,
  modelName: DEC23_MODELS[model],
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

const reply = (prompt: string, results: unknown[]) => ({
  prompt,
  highlightBrand: "Acme",
  fetchedAt: "2026-12-23T22:00:00.000Z",
  results,
});

describe("runAiVisibilityCheck retry boundaries and sanitized failure preservation", () => {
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

  it("never retries permanent 501 or 505 failures", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
    ]);
    mocks.explorePrompt.mockResolvedValueOnce(
      reply("q1", [
        okCell("chat_gpt"),
        errCell("claude", 501, "UPSTREAM_UNAVAILABLE"),
        errCell("gemini", 505, "UPSTREAM_UNAVAILABLE"),
        okCell("perplexity"),
      ]),
    );

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(mocks.explorePrompt).toHaveBeenCalledTimes(1);
    const completed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "completed",
    );
    const detail = JSON.parse(String(completed?.[1]?.detail));
    expect(detail.prompts[0].results).toMatchObject([
      { model: "chat_gpt", status: "success" },
      { model: "claude", status: "error", upstreamStatusCode: 501 },
      { model: "gemini", status: "error", upstreamStatusCode: 505 },
      { model: "perplexity", status: "success" },
    ]);
  });

  it("preserves final 40501 failure after an initial 503 retry and stops batch after Q1", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
      { id: "p2", prompt: "q2" },
    ]);
    mocks.explorePrompt
      .mockResolvedValueOnce(
        reply("q1", [
          okCell("chat_gpt"),
          okCell("claude"),
          errCell("gemini", 503, "UPSTREAM_UNAVAILABLE"),
          okCell("perplexity"),
        ]),
      )
      .mockResolvedValueOnce(reply("q1", [errCell("gemini", 40501, "40501")]));

    const outcome = await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(outcome).toEqual({ ok: true, runId: "run_1", outcome: "failed" });
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(2);
    expect(mocks.explorePrompt).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ models: ["gemini"] }),
      billingCustomer,
      { skipCacheRead: true },
    );

    const failed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "failed",
    );
    expect(failed?.[1]?.error).toBe(
      "Stopped batch after first prompt: engine failure on gemini:gemini-4-hydrogen(40501)",
    );
    const detail = JSON.parse(String(failed?.[1]?.detail));
    expect(detail.prompts[0].results).toMatchObject([
      { model: "chat_gpt", status: "success" },
      { model: "claude", status: "success" },
      {
        model: "gemini",
        status: "error",
        modelName: "gemini-4-hydrogen",
        upstreamStatusCode: 40501,
        upstreamErrorCode: "40501",
      },
      { model: "perplexity", status: "success" },
    ]);
  });

  it("excludes raw exception text from saved run results when explorePrompt throws", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
      { id: "p2", prompt: "q2" },
    ]);
    mocks.explorePrompt.mockRejectedValueOnce(
      new AppError(
        "UPSTREAM_UNAVAILABLE",
        "raw secret https://api.dataforseo.com/?token=super-secret-leak",
        { providerStatus: "502" },
      ),
    );

    const outcome = await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(outcome).toEqual({ ok: true, runId: "run_1", outcome: "failed" });
    const failed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "failed",
    );
    const serialized = JSON.stringify(failed?.[1] ?? {});
    expect(serialized).not.toContain("super-secret-leak");
    expect(serialized).not.toContain("https://api.dataforseo.com");
    const detail = JSON.parse(String(failed?.[1]?.detail));
    expect(detail.prompts[0].error).toBe(
      "Prompt explorer failed (UPSTREAM_UNAVAILABLE, status 502)",
    );
  });

  it("excludes raw exception text when a retry throws an AppError and keeps sanitized code", async () => {
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
    ]);
    mocks.explorePrompt
      .mockResolvedValueOnce(
        reply("q1", [
          okCell("chat_gpt"),
          okCell("claude"),
          errCell("gemini", 503, "UPSTREAM_UNAVAILABLE"),
          okCell("perplexity"),
        ]),
      )
      .mockRejectedValueOnce(
        new AppError(
          "AI_SEARCH_BILLING_ISSUE",
          "secret account balance leak https://billing.internal/key=999",
        ),
      );

    await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    const completed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "completed",
    );
    const serialized = JSON.stringify(completed?.[1] ?? {});
    expect(serialized).not.toContain("billing.internal");
    expect(serialized).not.toContain("key=999");
    const detail = JSON.parse(String(completed?.[1]?.detail));
    expect(detail.prompts[0].results[2]).toMatchObject({
      model: "gemini",
      status: "error",
      modelName: "gemini-4-hydrogen",
      upstreamStatusCode: null,
      upstreamErrorCode: "AI_SEARCH_BILLING_ISSUE",
    });
  });

  it("preflights all four requested engines before any paid dispatch when one catalog fails", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...baseConfig,
      skipBrandLookup: false,
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
      { id: "p2", prompt: "q2" },
    ]);
    mocks.resolveLatestLlmModelName.mockImplementation(
      async (slug: keyof typeof DEC23_MODELS) => {
        if (slug === "gemini") {
          throw new AppError("UPSTREAM_UNAVAILABLE", "catalog down");
        }
        return DEC23_MODELS[slug];
      },
    );

    const outcome = await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
    });

    expect(outcome).toEqual({ ok: true, runId: "run_1", outcome: "failed" });
    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    expect(mocks.explorePrompt).not.toHaveBeenCalled();
    expect(mocks.updateConfig).not.toHaveBeenCalled();
    const failed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "failed",
    );
    expect(failed?.[1]?.error).toBe(
      "Stopped before paid dispatch: free model catalog preflight failed for gemini",
    );
    expect(JSON.parse(String(failed?.[1]?.detail))).toMatchObject({
      preflightFailedModels: ["gemini"],
      promptsAttempted: 0,
      prompts: [],
    });
  });

  it("preflights explicit pinned overrides across all four engines before any paid dispatch", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...baseConfig,
      skipBrandLookup: false,
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
    ]);
    mocks.isKnownLlmModelName.mockImplementation(
      async (slug: string) => slug !== "claude",
    );

    const outcome = await executeAiVisibilityRun({
      runId: "run_1",
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "manual",
      nameBudget: { spentUsd: 0, capUsd: 1 },
      pinnedModels: { ...DEC23_MODELS },
    });

    expect(outcome).toBe("failed");
    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    expect(mocks.explorePrompt).not.toHaveBeenCalled();
    expect(mocks.resolveLatestLlmModelName).not.toHaveBeenCalled();
    const failed = mocks.updateRunIfInFlight.mock.calls.find(
      (call) => call[1]?.status === "failed",
    );
    expect(failed?.[1]?.error).toBe(
      "Stopped before paid dispatch: free model catalog preflight failed for claude",
    );
  });

  it("sanitizes outer exception messages saved to failRunIfActive", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...baseConfig,
      skipBrandLookup: false,
    });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q1" },
    ]);
    mocks.getBrandLookup.mockRejectedValueOnce(
      new AppError(
        "UPSTREAM_UNAVAILABLE",
        "https://secret.upstream/?api_key=never-save-me",
        { providerStatus: "503" },
      ),
    );

    await expect(
      executeAiVisibilityRun({
        runId: "run_1",
        configId: "config_1",
        projectId: "project_1",
        billingCustomer,
        trigger: "manual",
        nameBudget: { spentUsd: 0, capUsd: 1 },
      }),
    ).rejects.toThrow();

    expect(mocks.failRunIfActive).toHaveBeenCalledWith(
      "run_1",
      "AI visibility check failed (UPSTREAM_UNAVAILABLE, status 503)",
    );
    expect(JSON.stringify(mocks.failRunIfActive.mock.calls)).not.toContain(
      "never-save-me",
    );
  });
});
