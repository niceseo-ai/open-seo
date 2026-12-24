import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAiVisibilityCheck } from "./runAiVisibilityCheck";

const mocks = vi.hoisted(() => ({
  getValidatedConfig: vi.fn(),
  requireAiVisibilityAccess: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getActivePromptsForConfig: vi.fn(),
  updateConfig: vi.fn(),
  failPendingRun: vi.fn(),
  beginAiVisibilityRun: vi.fn(),
  getBrandLookup: vi.fn(),
  explorePrompt: vi.fn(),
  admitAiVisibilityRun: vi.fn(),
}));

vi.mock("./AiVisibilityManagementService", () => ({
  AiVisibilityManagementService: {
    getValidatedConfig: mocks.getValidatedConfig,
    requireAiVisibilityAccess: mocks.requireAiVisibilityAccess,
  },
}));
vi.mock("@/server/features/projects/repositories/ProjectRepository", () => ({
  ProjectRepository: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock("../repositories/AiVisibilityRepository", () => ({
  AiVisibilityRepository: {
    getActivePromptsForConfig: mocks.getActivePromptsForConfig,
    updateConfig: mocks.updateConfig,
    failPendingRun: mocks.failPendingRun,
  },
}));
vi.mock("../repositories/aiVisibilityRunCounts", () => ({
  admitAiVisibilityRun: mocks.admitAiVisibilityRun,
}));
vi.mock("./aiVisibilityRunGuards", () => ({
  beginAiVisibilityRun: mocks.beginAiVisibilityRun,
  failRunIfActive: vi.fn(),
}));
vi.mock("@/server/features/ai-search/services/brandLookup", () => ({
  getBrandLookup: mocks.getBrandLookup,
}));
vi.mock("@/server/features/ai-search/services/promptExplorer", () => ({
  explorePrompt: mocks.explorePrompt,
}));
vi.mock("./aiVisibilityReconciler", () => ({
  reclaimStaleRunsForConfig: vi.fn(),
}));
vi.mock("./jevBrandName", () => ({ askJevNamed: vi.fn() }));

const billingCustomer = {
  userId: "user_1",
  userEmail: "user@test.com",
  organizationId: "org_1",
  projectId: "project_1",
};

describe("runAiVisibilityCheck admission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAiVisibilityAccess.mockResolvedValue(undefined);
    mocks.getValidatedConfig.mockResolvedValue({
      id: "config_1",
      projectId: "project_1",
      brand: "Acme",
      competitors: "[]",
      platforms: '["google"]',
      scheduleInterval: "weekly",
      promptSetVersion: 1,
      isActive: true,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    mocks.getProjectForOrganization.mockResolvedValue({
      locationCode: 2840,
      languageCode: "en",
    });
    mocks.beginAiVisibilityRun.mockResolvedValue({ ok: true, runId: "run_1" });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "prompt_1", prompt: "best tools" },
    ]);
  });

  it("makes no paid call and fails the run unspent when admission is refused", async () => {
    mocks.admitAiVisibilityRun.mockResolvedValue(false);
    mocks.failPendingRun.mockResolvedValue(true);

    const result = await runAiVisibilityCheck({
      configId: "config_1",
      projectId: "project_1",
      billingCustomer,
      trigger: "scheduled",
    });

    expect(result).toEqual({ ok: true, runId: "run_1", outcome: "capped" });
    expect(mocks.admitAiVisibilityRun).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run_1", configId: "config_1" }),
    );
    expect(mocks.failPendingRun).toHaveBeenCalledWith(
      "run_1",
      expect.stringContaining("run cap"),
    );
    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    expect(mocks.explorePrompt).not.toHaveBeenCalled();
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("fails closed with no paid call when admission state is unreadable", async () => {
    mocks.admitAiVisibilityRun.mockRejectedValue(new Error("D1 unavailable"));

    await expect(
      runAiVisibilityCheck({
        configId: "config_1",
        projectId: "project_1",
        billingCustomer,
        trigger: "scheduled",
      }),
    ).rejects.toThrow("D1 unavailable");
    expect(mocks.failPendingRun).toHaveBeenCalledWith(
      "run_1",
      "AI visibility check failed (INTERNAL_ERROR)",
    );
    expect(mocks.getBrandLookup).not.toHaveBeenCalled();
    expect(mocks.explorePrompt).not.toHaveBeenCalled();
  });
});
