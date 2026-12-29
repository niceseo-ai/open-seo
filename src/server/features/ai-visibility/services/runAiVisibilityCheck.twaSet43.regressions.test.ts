import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as BrandNameDecision from "@/server/features/ai-visibility/services/brandNameDecision";
import {
  TWA_SET43_GUARD_CONFIG_ID,
  TWA_SET43_GUARD_MODELS,
  TWA_SET43_GUARD_PROJECT_ID,
  TWA_SET43_GUARD_PROMPT_SET_VERSION,
} from "./aiVisibilityRunDetail";
import { runAiVisibilityCheck } from "./runAiVisibilityCheck";
import type {
  PromptExplorerModel,
  PromptExplorerModelResult,
  PromptExplorerResult,
} from "@/types/schemas/ai-search";

const mocks = vi.hoisted(() => ({
  getBrandLookup: vi.fn(),
  explorePrompt:
    vi.fn<(args: { prompt: string }) => Promise<PromptExplorerResult>>(),
  askJevNamed: vi.fn(),
  gradeAnswerNameSpy: vi.fn<typeof BrandNameDecision.gradeAnswerName>(),
  requireAiVisibilityAccess: vi.fn(),
  getValidatedConfig: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getActivePromptsForConfig: vi.fn(),
  tryCreateRun: vi.fn(),
  admitAiVisibilityRun: vi.fn(),
  updateRunIfInFlight:
    vi.fn<
      (
        runId: string,
        data: Record<string, unknown>,
        opts: { requireRunning: boolean },
      ) => Promise<boolean>
    >(),
  updateConfig: vi.fn(),
  failPendingRun: vi.fn<(runId: string, error: string) => Promise<boolean>>(),
  getActiveRunForConfig: vi.fn(),
  getRunById: vi.fn(),
  addRunJevSpend: vi.fn(),
  reclaimStaleRunsForConfig: vi.fn(),
}));

vi.mock("@/server/features/ai-search/services/brandLookup", () => ({
  getBrandLookup: mocks.getBrandLookup,
}));
vi.mock("@/server/features/ai-search/services/promptExplorer", () => ({
  explorePrompt: mocks.explorePrompt,
}));
vi.mock("@/server/features/ai-visibility/services/jevBrandName", () => ({
  askJevNamed: mocks.askJevNamed,
}));
vi.mock(
  "@/server/features/ai-visibility/services/brandNameDecision",
  async (importOriginal) => {
    const actual = await importOriginal<typeof BrandNameDecision>();
    return {
      ...actual,
      gradeAnswerName: (
        input: Parameters<typeof BrandNameDecision.gradeAnswerName>[0],
      ) =>
        mocks.gradeAnswerNameSpy.getMockImplementation()
          ? mocks.gradeAnswerNameSpy(input)
          : actual.gradeAnswerName(input),
    };
  },
);
vi.mock(
  "@/server/features/ai-visibility/services/AiVisibilityManagementService",
  () => ({
    AiVisibilityManagementService: {
      requireAiVisibilityAccess: mocks.requireAiVisibilityAccess,
      getValidatedConfig: mocks.getValidatedConfig,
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
      tryCreateRun: mocks.tryCreateRun,
      updateRunIfInFlight: mocks.updateRunIfInFlight,
      updateConfig: mocks.updateConfig,
      failPendingRun: mocks.failPendingRun,
      getActiveRunForConfig: mocks.getActiveRunForConfig,
      getRunById: mocks.getRunById,
      addRunJevSpend: mocks.addRunJevSpend,
    },
  }),
);
vi.mock(
  "@/server/features/ai-visibility/repositories/aiVisibilityRunCounts",
  () => ({ admitAiVisibilityRun: mocks.admitAiVisibilityRun }),
);
vi.mock(
  "@/server/features/ai-visibility/services/aiVisibilityReconciler",
  () => ({ reclaimStaleRunsForConfig: mocks.reclaimStaleRunsForConfig }),
);

const BILLING = {
  organizationId: "org_1",
  userId: "user_1",
  userEmail: "owner@example.com",
};
const TEN_PROMPTS = Array.from({ length: 10 }, (_, idx) => ({
  id: `prompt_${idx + 1}`,
  prompt: `Synthetic local question ${idx + 1}`,
}));
const MODEL_NAMES: Record<PromptExplorerModel, string> = {
  chat_gpt: "gpt-5.4-mini-2026-03-17",
  claude: "claude-sonnet-4-6",
  gemini: "gemini-3.8-flash",
  perplexity: "sonar-reasoning-pro",
};

const baseConfig = {
  id: TWA_SET43_GUARD_CONFIG_ID,
  projectId: TWA_SET43_GUARD_PROJECT_ID,
  brand: "Example Studio",
  competitors: "[]",
  platforms: JSON.stringify([
    "chat_gpt",
    "google",
    "perplexity",
    "gemini",
    "claude",
  ]),
  scheduleInterval: "manual",
  promptSetVersion: TWA_SET43_GUARD_PROMPT_SET_VERSION,
  isActive: true,
  skipBrandLookup: true,
};

function cell(
  model: PromptExplorerModel,
  text: string,
): PromptExplorerModelResult {
  return {
    status: "success",
    model,
    modelName: MODEL_NAMES[model],
    text,
    citations: [],
    fanOutQueries: [],
    brandMentioned: null,
    outputTokens: 42,
    webSearch: true,
  };
}

function payload(
  prompt: string,
  text = "Example Studio is a verified answer.",
): PromptExplorerResult {
  return {
    prompt,
    highlightBrand: "Example Studio",
    fetchedAt: "2026-12-27T04:00:00.000Z",
    results: TWA_SET43_GUARD_MODELS.map((m) => cell(m, text)),
  };
}

function resetDefaults() {
  vi.clearAllMocks();
  mocks.gradeAnswerNameSpy.mockReset();
  mocks.requireAiVisibilityAccess.mockResolvedValue(undefined);
  mocks.reclaimStaleRunsForConfig.mockResolvedValue(0);
  mocks.getValidatedConfig.mockResolvedValue({ ...baseConfig });
  mocks.getProjectForOrganization.mockResolvedValue({
    id: TWA_SET43_GUARD_PROJECT_ID,
    domain: "example.com",
    locationCode: 2124,
    languageCode: "en",
  });
  mocks.getActivePromptsForConfig.mockResolvedValue(TEN_PROMPTS);
  mocks.tryCreateRun.mockResolvedValue(true);
  mocks.admitAiVisibilityRun.mockResolvedValue(true);
  mocks.updateRunIfInFlight.mockResolvedValue(true);
  mocks.updateConfig.mockResolvedValue(undefined);
  mocks.failPendingRun.mockResolvedValue(true);
  mocks.addRunJevSpend.mockResolvedValue(true);
  mocks.askJevNamed.mockResolvedValue({ p: 0.95, costUsd: 0.0001 });
}

beforeEach(resetDefaults);

describe("TWA Set 43 guard R2 scope & paid-grading regressions", () => {
  it("preserves per-question catch for thrown grading exceptions on other projects", async () => {
    mocks.getValidatedConfig.mockResolvedValue({
      ...baseConfig,
      id: "other-config",
      projectId: "other-project",
    });
    mocks.getProjectForOrganization.mockResolvedValue({
      id: "other-project",
      domain: "other.example",
      locationCode: 2124,
      languageCode: "en",
    });
    mocks.getActivePromptsForConfig.mockResolvedValue(TEN_PROMPTS.slice(0, 3));
    mocks.explorePrompt.mockImplementation(async ({ prompt }) =>
      payload(prompt),
    );
    let threwOnce = false;
    mocks.gradeAnswerNameSpy.mockImplementation(async () => {
      if (!threwOnce) {
        threwOnce = true;
        throw new Error("grading threw unexpectedly");
      }
      return { named: true, p: null, unsure: false, source: "literal" };
    });

    const res = await runAiVisibilityCheck({
      configId: "other-config",
      projectId: "other-project",
      billingCustomer: BILLING,
      trigger: "manual",
    });

    expect(res).toMatchObject({ ok: true, outcome: "completed" });
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(3);
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1);
    const update = mocks.updateRunIfInFlight.mock.calls.at(-1)?.[1];
    expect(update?.status).toBe("completed");
    expect(String(update?.detail)).toContain("grading threw unexpectedly");
  });

  it("preserves pre-claim pending error text on excluded runs and sanitizes only proven TWA Set 43 manual 10x4", async () => {
    const rawMsg = "db failed https://secret.example/preclaim-leak";

    // Excluded variants on exact TWA project/config: scheduled, version 44, 9 prompts
    for (const variant of [
      { patch: {}, trigger: "scheduled" as const, count: 10 },
      {
        patch: { promptSetVersion: 44 },
        trigger: "manual" as const,
        count: 10,
      },
      { patch: {}, trigger: "manual" as const, count: 9 },
    ]) {
      resetDefaults();
      mocks.getValidatedConfig.mockResolvedValue({
        ...baseConfig,
        ...variant.patch,
      });
      mocks.getActivePromptsForConfig.mockResolvedValue(
        TEN_PROMPTS.slice(0, variant.count),
      );
      mocks.admitAiVisibilityRun.mockRejectedValueOnce(new Error(rawMsg));

      await expect(
        runAiVisibilityCheck({
          configId: TWA_SET43_GUARD_CONFIG_ID,
          projectId: TWA_SET43_GUARD_PROJECT_ID,
          billingCustomer: BILLING,
          trigger: variant.trigger,
        }),
      ).rejects.toThrow(rawMsg);

      expect(mocks.failPendingRun).toHaveBeenCalledTimes(1);
      expect(mocks.failPendingRun.mock.calls[0]?.[1]).toBe(rawMsg);
    }

    // Proven exact TWA Set 43 manual 10x4 run: first pending CAS writes sanitized code only
    resetDefaults();
    let pendingState: { status: string; error: string | null } = {
      status: "pending",
      error: null,
    };
    mocks.failPendingRun.mockImplementation(async (_id, error) => {
      if (pendingState.status !== "pending") return false;
      pendingState = { status: "failed", error };
      return true;
    });
    mocks.admitAiVisibilityRun.mockRejectedValueOnce(new Error(rawMsg));

    await expect(
      runAiVisibilityCheck({
        configId: TWA_SET43_GUARD_CONFIG_ID,
        projectId: TWA_SET43_GUARD_PROJECT_ID,
        billingCustomer: BILLING,
        trigger: "manual",
      }),
    ).rejects.toThrow(rawMsg);

    expect(pendingState).toEqual({ status: "failed", error: "UPSTREAM_ERROR" });
  });

  it("suppresses paid Jev grading for TWA Set 43 manual 10x4 and keeps nonliteral grades explicitly unknown", async () => {
    mocks.explorePrompt.mockImplementation(async ({ prompt }) => {
      const idx = TEN_PROMPTS.findIndex((p) => p.prompt === prompt);
      return payload(
        prompt,
        idx < 5
          ? "Example Studio is recommended."
          : "A local boutique agency is recommended.",
      );
    });

    const budget = { spentUsd: 0, capUsd: 0.1 };
    const res = await runAiVisibilityCheck({
      configId: TWA_SET43_GUARD_CONFIG_ID,
      projectId: TWA_SET43_GUARD_PROJECT_ID,
      billingCustomer: BILLING,
      trigger: "manual",
      nameBudget: budget,
    });

    expect(res).toMatchObject({ ok: true, outcome: "completed" });
    expect(mocks.askJevNamed).not.toHaveBeenCalled();
    expect(mocks.addRunJevSpend).not.toHaveBeenCalled();
    expect(budget.spentUsd).toBe(0);

    const update = mocks.updateRunIfInFlight.mock.calls.at(-1)?.[1];
    expect(update).toMatchObject({
      status: "completed",
      promptsChecked: 5,
      promptsWithBrand: null,
    });
    expect(JSON.parse(String(update?.detail))).toMatchObject({
      promptsUndecided: 5,
      jevSpendUsd: 0,
    });
    expect(String(update?.detail)).toContain('"nameSource":"matcher_fallback"');
    expect(String(update?.detail)).toContain('"nameUnsure":true');
    expect(String(update?.detail)).toContain('"brandMentioned":null');
  });

  it("spends zero Jev when a later question fails on TWA Set 43, while unguarded runs still grade nonliteral answers", async () => {
    // Guarded run: Q1-Q6 nonliteral, Q7 fails -> 0 Jev calls, status failed, no lastRunAt
    mocks.explorePrompt.mockImplementation(async ({ prompt }) => {
      if (prompt === TEN_PROMPTS[6].prompt) {
        return {
          ...payload(prompt, "A local agency."),
          results: TWA_SET43_GUARD_MODELS.map((m) =>
            m === "claude"
              ? {
                  status: "error" as const,
                  model: m,
                  errorCode: "UPSTREAM_ERROR" as const,
                  message: "err",
                }
              : cell(m, "A local agency."),
          ),
        };
      }
      return payload(prompt, "A local agency without literal match.");
    });

    const guardedRes = await runAiVisibilityCheck({
      configId: TWA_SET43_GUARD_CONFIG_ID,
      projectId: TWA_SET43_GUARD_PROJECT_ID,
      billingCustomer: BILLING,
      trigger: "manual",
      nameBudget: { spentUsd: 0, capUsd: 0.1 },
    });
    expect(guardedRes).toMatchObject({ ok: true, outcome: "failed" });
    expect(mocks.askJevNamed).not.toHaveBeenCalled();
    expect(mocks.addRunJevSpend).not.toHaveBeenCalled();
    expect(mocks.updateConfig).not.toHaveBeenCalled();

    // Unguarded run: nonliteral answer still reaches askJevNamed as before
    resetDefaults();
    mocks.getValidatedConfig.mockResolvedValue({
      ...baseConfig,
      id: "other-config",
      projectId: "other-project",
    });
    mocks.getProjectForOrganization.mockResolvedValue({
      id: "other-project",
      domain: "other.example",
      locationCode: 2124,
      languageCode: "en",
    });
    mocks.getActivePromptsForConfig.mockResolvedValue(TEN_PROMPTS.slice(0, 1));
    mocks.explorePrompt.mockResolvedValueOnce(
      payload(TEN_PROMPTS[0].prompt, "A local agency without literal match."),
    );

    const otherRes = await runAiVisibilityCheck({
      configId: "other-config",
      projectId: "other-project",
      billingCustomer: BILLING,
      trigger: "manual",
      nameBudget: { spentUsd: 0, capUsd: 0.1 },
    });
    expect(otherRes).toMatchObject({ ok: true, outcome: "completed" });
    expect(mocks.askJevNamed).toHaveBeenCalledTimes(4);
  });
});
