import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/lib/errors";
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
  failPendingRun: vi.fn(),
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

function okCell(model: PromptExplorerModel): PromptExplorerModelResult {
  return {
    status: "success",
    model,
    modelName: MODEL_NAMES[model],
    text: `Example Studio is a verified answer from ${model}.`,
    citations: [],
    fanOutQueries: [],
    brandMentioned: true,
    outputTokens: 42,
    webSearch: true,
  };
}

function errCell(
  model: PromptExplorerModel,
  message = "unavailable",
): PromptExplorerModelResult {
  return { status: "error", model, errorCode: "UPSTREAM_ERROR", message };
}

function runTwaCheck(
  trigger: "manual" | "scheduled" = "manual",
  configId = TWA_SET43_GUARD_CONFIG_ID,
  projectId = TWA_SET43_GUARD_PROJECT_ID,
) {
  return runAiVisibilityCheck({
    configId,
    projectId,
    billingCustomer: BILLING,
    trigger,
  });
}

function explorerPayload(
  prompt: string,
  results: PromptExplorerModelResult[] = TWA_SET43_GUARD_MODELS.map(okCell),
): PromptExplorerResult {
  return {
    prompt,
    highlightBrand: "Example Studio",
    fetchedAt: "2026-12-27T04:00:00.000Z",
    results,
  };
}

function lastRunUpdate(): Record<string, unknown> | undefined {
  const calls = mocks.updateRunIfInFlight.mock.calls;
  return calls[calls.length - 1]?.[1];
}

function resetDefaults() {
  vi.clearAllMocks();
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

describe("guarded TWA Set 43 manual 10x4 Q1 stop", () => {
  it.each<[string, () => Promise<PromptExplorerResult>, string]>([
    [
      "missing engine row",
      async () =>
        explorerPayload(
          TEN_PROMPTS[0].prompt,
          TWA_SET43_GUARD_MODELS.filter((m) => m !== "gemini").map(okCell),
        ),
      "gemini:missing",
    ],
    [
      "blank answer text",
      async () =>
        explorerPayload(
          TEN_PROMPTS[0].prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            m === "claude" ? { ...okCell(m), text: "   \n\t " } : okCell(m),
          ),
        ),
      "claude:empty_answer",
    ],
    [
      "failed engine row with raw upstream message",
      async () =>
        explorerPayload(
          TEN_PROMPTS[0].prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            m === "perplexity"
              ? errCell(m, "raw https://secret.example/token=leak123")
              : okCell(m),
          ),
        ),
      "perplexity:error",
    ],
    [
      "4/4 failed engines (proving no Q1 retry)",
      async () =>
        explorerPayload(
          TEN_PROMPTS[0].prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            errCell(m, "raw https://secret.example/token=leak444"),
          ),
        ),
      "chat_gpt:error",
    ],
    [
      "unnamed model (null modelName)",
      async () =>
        explorerPayload(
          TEN_PROMPTS[0].prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            m === "chat_gpt" ? { ...okCell(m), modelName: null } : okCell(m),
          ),
        ),
      "chat_gpt:missing_model_name",
    ],
    [
      "thrown exception with raw URL and secret",
      async () => {
        throw new AppError(
          "UPSTREAM_UNAVAILABLE",
          "boom https://secret.example/token=leak999",
        );
      },
      "chat_gpt:prompt_exception",
    ],
  ])(
    "stops before Q2 without retrying on Q1 %s, saving sanitized failure and no completed timestamp",
    async (_label, q1Impl, expectedTag) => {
      mocks.explorePrompt.mockImplementationOnce(q1Impl);
      const res = await runTwaCheck();

      expect(res).toMatchObject({ ok: true, outcome: "failed" });
      expect(mocks.explorePrompt).toHaveBeenCalledTimes(1);
      expect(mocks.getBrandLookup).not.toHaveBeenCalled();
      expect(mocks.askJevNamed).not.toHaveBeenCalled();
      expect(mocks.updateConfig).not.toHaveBeenCalled();

      const update = lastRunUpdate();
      expect(update?.status).toBe("failed");
      expect(update).not.toHaveProperty("promptsChecked");
      expect(update).not.toHaveProperty("promptsWithBrand");
      expect(update).not.toHaveProperty("completedAt");
      expect(String(update?.error)).toContain("Stopped before question 2");
      expect(String(update?.error)).toContain(expectedTag);
      expect(String(update?.error)).not.toContain("secret.example");
      expect(String(update?.detail)).not.toContain("secret.example");
      expect(JSON.parse(String(update?.detail))).toMatchObject({
        abortedAfterFirstPrompt: true,
        promptsAttempted: 1,
      });
    },
  );
});

describe("guarded TWA Set 43 completeness, scoping, and full success", () => {
  it("fails instead of falsely completing when later questions (Q2-Q10) have missing, blank, failed, unnamed, or throwing rows", async () => {
    mocks.explorePrompt.mockImplementation(async ({ prompt }) => {
      if (prompt === TEN_PROMPTS[3].prompt) {
        throw new Error("raw https://secret.example/q4-leak");
      }
      if (prompt === TEN_PROMPTS[4].prompt) {
        return explorerPayload(
          prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            m === "claude" ? { ...okCell(m), text: "  " } : okCell(m),
          ),
        );
      }
      if (prompt === TEN_PROMPTS[6].prompt) {
        return explorerPayload(
          prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            m === "gemini" ? { ...okCell(m), modelName: "  " } : okCell(m),
          ),
        );
      }
      if (prompt === TEN_PROMPTS[7].prompt) {
        return explorerPayload(
          prompt,
          TWA_SET43_GUARD_MODELS.filter((m) => m !== "chat_gpt").map(okCell),
        );
      }
      if (prompt === TEN_PROMPTS[8].prompt) {
        return explorerPayload(
          prompt,
          TWA_SET43_GUARD_MODELS.map((m) =>
            m === "perplexity"
              ? errCell(m, "raw https://secret.example/q9-leak")
              : okCell(m),
          ),
        );
      }
      return explorerPayload(prompt);
    });

    const res = await runTwaCheck();

    expect(res).toMatchObject({ ok: true, outcome: "failed" });
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(10);
    expect(mocks.updateConfig).not.toHaveBeenCalled();
    const update = lastRunUpdate();
    expect(update?.status).toBe("failed");
    expect(String(update?.error)).toContain("Run incomplete (5/10 prompts)");
    expect(String(update?.error)).toContain("Q4 (chat_gpt:prompt_exception");
    expect(String(update?.error)).toContain("Q5 (claude:empty_answer)");
    expect(String(update?.error)).toContain("Q7 (gemini:missing_model_name)");
    expect(String(update?.error)).toContain("Q8 (chat_gpt:missing)");
    expect(String(update?.error)).toContain("Q9 (perplexity:error)");
    expect(String(update?.error)).not.toContain("secret.example");
    expect(String(update?.detail)).not.toContain("secret.example");
    expect(update).not.toHaveProperty("promptsChecked");
  });

  it("completes and advances lastRunAt when all 40 answers (10x4) are named and nonempty", async () => {
    mocks.explorePrompt.mockImplementation(async ({ prompt }) =>
      explorerPayload(prompt),
    );

    const res = await runTwaCheck();

    expect(res).toMatchObject({ ok: true, outcome: "completed" });
    expect(mocks.explorePrompt).toHaveBeenCalledTimes(10);
    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    const update = lastRunUpdate();
    expect(update).toMatchObject({
      status: "completed",
      promptsChecked: 10,
      promptsWithBrand: 10,
    });
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      TWA_SET43_GUARD_CONFIG_ID,
      TWA_SET43_GUARD_PROJECT_ID,
      expect.objectContaining({ lastRunAt: update?.finishedAt }),
    );
  });

  it("leaves other configs, other prompt set versions, and scheduled triggers strictly unchanged", async () => {
    const failedQ1 = () =>
      explorerPayload(
        TEN_PROMPTS[0].prompt,
        TWA_SET43_GUARD_MODELS.map((m) =>
          m === "claude" ? errCell(m) : okCell(m),
        ),
      );
    const runVariant = async (
      configPatch: Partial<typeof baseConfig>,
      trigger: "manual" | "scheduled",
      promptCount = 10,
    ) => {
      resetDefaults();
      const cfg = { ...baseConfig, ...configPatch };
      mocks.getValidatedConfig.mockResolvedValue(cfg);
      mocks.getActivePromptsForConfig.mockResolvedValue(
        TEN_PROMPTS.slice(0, promptCount),
      );
      mocks.explorePrompt.mockImplementation(async ({ prompt }) =>
        prompt === TEN_PROMPTS[0].prompt ? failedQ1() : explorerPayload(prompt),
      );
      const res = await runTwaCheck(trigger, cfg.id, cfg.projectId);
      expect(res).toMatchObject({ ok: true, outcome: "completed" });
      expect(mocks.explorePrompt).toHaveBeenCalledTimes(promptCount);
      expect(mocks.updateConfig).toHaveBeenCalledTimes(1);
    };

    await runVariant({ id: "other-config-id" }, "manual");
    await runVariant({ projectId: "other-project-id" }, "manual");
    await runVariant({ promptSetVersion: 44 }, "manual");
    await runVariant({ scheduleInterval: "monthly" }, "manual");
    await runVariant({ platforms: '["chat_gpt","perplexity"]' }, "manual");
    await runVariant({}, "manual", 9);
    await runVariant({}, "scheduled");
  });
});
