import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiVisibilityManagementService } from "./AiVisibilityManagementService";

const mocks = vi.hoisted(() => ({
  getConfigById: vi.fn(),
  getConfigByProjectBrand: vi.fn(),
  getConfigsForProject: vi.fn(),
  createConfig: vi.fn(),
  updateConfig: vi.fn(),
  bumpPromptSetVersion: vi.fn(),
  addPromptRespectingCap: vi.fn(),
  activatePromptRespectingCap: vi.fn(),
  removePrompt: vi.fn(),
  togglePrompt: vi.fn(),
  getPromptById: vi.fn(),
  countActivePromptsForConfig: vi.fn(),
  getPromptsForConfig: vi.fn(),
  isHostedServerAuthMode: vi.fn(),
  customerHasPaidPlan: vi.fn(),
}));

vi.mock(
  "@/server/features/ai-visibility/repositories/AiVisibilityRepository",
  () => ({ AiVisibilityRepository: mocks }),
);
vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: mocks.isHostedServerAuthMode,
}));
vi.mock("@/server/billing/subscription", () => ({
  customerHasPaidPlan: mocks.customerHasPaidPlan,
}));

const config = {
  id: "config_1",
  projectId: "project_1",
  brand: "Acme",
  competitors: "[]",
  platforms: '["chat_gpt","google"]',
  scheduleInterval: "weekly" as const,
  promptSetVersion: 3,
  isActive: true,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("AiVisibilityManagementService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigById.mockResolvedValue(config);
    mocks.getConfigsForProject.mockResolvedValue([]);
    mocks.bumpPromptSetVersion.mockResolvedValue(4);
  });

  it("bumps promptSetVersion when adding a prompt", async () => {
    mocks.addPromptRespectingCap.mockResolvedValue({
      ok: true,
      promptId: "prompt_1",
    });

    await AiVisibilityManagementService.addPrompt(
      "config_1",
      "project_1",
      "best seo tools",
    );

    expect(mocks.bumpPromptSetVersion).toHaveBeenCalledWith(
      "config_1",
      "project_1",
    );
  });

  it("rejects an 11th active prompt", async () => {
    mocks.addPromptRespectingCap.mockResolvedValue({
      ok: false,
      reason: "cap",
    });

    await expect(
      AiVisibilityManagementService.addPrompt(
        "config_1",
        "project_1",
        "eleventh prompt",
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.bumpPromptSetVersion).not.toHaveBeenCalled();
  });

  it("rejects activating a prompt when the cap is reached", async () => {
    mocks.getPromptById.mockResolvedValue({
      id: "prompt_1",
      isActive: false,
    });
    mocks.activatePromptRespectingCap.mockResolvedValue({
      ok: false,
      reason: "cap",
    });

    await expect(
      AiVisibilityManagementService.togglePrompt(
        "config_1",
        "project_1",
        "prompt_1",
        true,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("defaults a new config to chat_gpt, google, perplexity, gemini, and claude", async () => {
    mocks.getConfigByProjectBrand.mockResolvedValue(null);

    await AiVisibilityManagementService.createConfig({
      projectId: "project_1",
      brand: "Acme",
    });

    expect(mocks.createConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        platforms: JSON.stringify([
          "chat_gpt",
          "google",
          "perplexity",
          "gemini",
          "claude",
        ]),
      }),
    );
  });

  it("defaults a new config to a manual schedule with no next run", async () => {
    mocks.getConfigByProjectBrand.mockResolvedValue(null);

    await AiVisibilityManagementService.createConfig({
      projectId: "project_1",
      brand: "Acme",
    });

    expect(mocks.createConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleInterval: "manual",
        nextRunAt: null,
        skipBrandLookup: false,
      }),
    );
  });

  it("enables prompt-only checks on creation and reactivation", async () => {
    const input = {
      projectId: config.projectId,
      brand: config.brand,
      skipBrandLookup: true,
    };
    mocks.getConfigByProjectBrand
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...config, isActive: false });
    await AiVisibilityManagementService.createConfig(input);
    expect(mocks.createConfig).toHaveBeenCalledWith(
      expect.objectContaining(input),
    );
    await AiVisibilityManagementService.createConfig(input);
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      config.id,
      config.projectId,
      expect.objectContaining({ isActive: true, skipBrandLookup: true }),
    );
  });

  it.each([true, false])(
    "sets skipBrandLookup to %s on update",
    async (skipBrandLookup) => {
      await AiVisibilityManagementService.updateConfig(
        config.id,
        config.projectId,
        { skipBrandLookup },
      );
      expect(mocks.updateConfig).toHaveBeenCalledWith(
        config.id,
        config.projectId,
        { skipBrandLookup },
      );
    },
  );

  it("leaves the lookup setting alone on unrelated updates", async () => {
    await AiVisibilityManagementService.updateConfig(
      config.id,
      config.projectId,
      { competitors: [] },
    );
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      config.id,
      config.projectId,
      { competitors: "[]" },
    );
  });

  it("defaults a reactivated config to a manual schedule", async () => {
    mocks.getConfigByProjectBrand.mockResolvedValue({
      ...config,
      isActive: false,
    });

    await AiVisibilityManagementService.createConfig({
      projectId: "project_1",
      brand: "Acme",
    });

    expect(mocks.updateConfig).toHaveBeenCalledWith(
      "config_1",
      "project_1",
      expect.objectContaining({ scheduleInterval: "manual", nextRunAt: null }),
    );
  });

  it("keeps an explicit weekly schedule", async () => {
    mocks.getConfigByProjectBrand.mockResolvedValue(null);

    await AiVisibilityManagementService.createConfig({
      projectId: "project_1",
      brand: "Acme",
      scheduleInterval: "weekly",
    });

    expect(mocks.createConfig).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleInterval: "weekly" }),
    );
  });

  it("refuses a second active tracker under a different brand spelling", async () => {
    mocks.getConfigByProjectBrand.mockResolvedValue(null);
    mocks.getConfigsForProject.mockResolvedValue([
      { ...config, id: "config_old", brand: "TWA Studio" },
    ]);

    await expect(
      AiVisibilityManagementService.createConfig({
        projectId: "project_1",
        brand: "twa.studio",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.createConfig).not.toHaveBeenCalled();
  });

  it("refuses to switch a config back on while another is active", async () => {
    mocks.getConfigsForProject.mockResolvedValue([
      { ...config, id: "config_other", brand: "Other" },
    ]);

    await expect(
      AiVisibilityManagementService.updateConfig("config_1", "project_1", {
        isActive: true,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("lets the only active config be re-saved as active", async () => {
    mocks.getConfigsForProject.mockResolvedValue([config]);

    await AiVisibilityManagementService.updateConfig("config_1", "project_1", {
      isActive: true,
    });

    expect(mocks.updateConfig).toHaveBeenCalled();
  });

  it("refuses to reactivate an inactive same-brand config while another is active", async () => {
    mocks.getConfigByProjectBrand.mockResolvedValue({
      ...config,
      id: "config_off",
      isActive: false,
    });
    mocks.getConfigsForProject.mockResolvedValue([
      { ...config, id: "config_other", brand: "Other" },
    ]);

    await expect(
      AiVisibilityManagementService.createConfig({
        projectId: "project_1",
        brand: "Acme",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it("still lets a config be turned off or edited", async () => {
    mocks.getConfigsForProject.mockResolvedValue([
      { ...config, id: "config_other", brand: "Other" },
    ]);

    await AiVisibilityManagementService.updateConfig("config_1", "project_1", {
      isActive: false,
      competitors: ["Rival"],
    });

    expect(mocks.updateConfig).toHaveBeenCalled();
  });
});
