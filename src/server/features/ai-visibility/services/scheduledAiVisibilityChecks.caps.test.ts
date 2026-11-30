import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NameBudget } from "@/server/features/ai-visibility/services/brandNameDecision";

type DueConfigRow = {
  id: string;
  projectId: string;
  brand: string;
  competitors: string;
  platforms: string;
  scheduleInterval: "weekly" | "monthly" | "manual";
  promptSetVersion: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  organizationId: string;
};

type ClaimInput = {
  configId: string;
  projectId: string;
  observedNextRunAt: string;
  nextRunAt: string;
};

const mocks = vi.hoisted(() => ({
  getDueConfigsWithOrganization:
    vi.fn<(nowIso: string) => Promise<DueConfigRow[]>>(),
  getActivePromptsForConfig: vi.fn(),
  claimDueConfig: vi.fn<(input: ClaimInput) => Promise<boolean>>(),
  updateConfig: vi.fn(),
  countAiVisibilityRunsSince:
    vi.fn<(sinceIso: string, configId?: string) => Promise<number>>(),
  runAiVisibilityCheck: vi.fn(),
  runQueuedManualAiVisibilityChecks:
    vi.fn<(budget: NameBudget) => Promise<void>>(),
  customerHasPaidPlan: vi.fn(),
  isHostedServerAuthMode: vi.fn(),
}));

vi.mock("./manualAiVisibilityQueue", () => ({
  runQueuedManualAiVisibilityChecks: mocks.runQueuedManualAiVisibilityChecks,
}));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock(
  "@/server/features/ai-visibility/repositories/AiVisibilityRepository",
  () => ({
    AiVisibilityRepository: {
      getDueConfigsWithOrganization: mocks.getDueConfigsWithOrganization,
      getActivePromptsForConfig: mocks.getActivePromptsForConfig,
      claimDueConfig: mocks.claimDueConfig,
      updateConfig: mocks.updateConfig,
    },
  }),
);
vi.mock(
  "@/server/features/ai-visibility/repositories/aiVisibilityRunCounts",
  () => ({
    AI_VISIBILITY_DAILY_RUN_CAP: 100,
    MAX_RUNS_PER_CONFIG_PER_DAY: 3,
    countAiVisibilityRunsSince: mocks.countAiVisibilityRunsSince,
    dayAgoIso: () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
  }),
);
vi.mock(
  "@/server/features/ai-visibility/services/aiVisibilityReconciler",
  () => ({
    reconcileStaleAiVisibilityRuns: vi.fn().mockResolvedValue(undefined),
  }),
);
vi.mock(
  "@/server/features/ai-visibility/services/runAiVisibilityCheck",
  () => ({
    runAiVisibilityCheck: mocks.runAiVisibilityCheck,
  }),
);
vi.mock("@/server/billing/subscription", () => ({
  customerHasPaidPlan: mocks.customerHasPaidPlan,
}));
vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: mocks.isHostedServerAuthMode,
}));

function dueConfig(overrides: Partial<DueConfigRow> = {}): DueConfigRow {
  return {
    id: "config_1",
    projectId: "project_1",
    brand: "Acme",
    competitors: "[]",
    platforms: '["chat_gpt","google"]',
    scheduleInterval: "weekly",
    promptSetVersion: 1,
    nextRunAt: "2026-01-01T00:00:00.000Z",
    lastRunAt: null,
    organizationId: "org_1",
    ...overrides,
  };
}

async function runTick() {
  const { runScheduledAiVisibilityChecks } =
    await import("./scheduledAiVisibilityChecks");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scheduler under test never reads env bindings
  await runScheduledAiVisibilityChecks({} as Env);
}

describe("per-config and atomic admission caps", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
    mocks.claimDueConfig.mockResolvedValue(true);
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p", prompt: "test" },
    ]);
    mocks.runAiVisibilityCheck.mockResolvedValue({ ok: true, runId: "r" });
  });

  it("blocks a due config with 3 runs today before a 4th paid run starts", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([
      dueConfig(),
      dueConfig({ id: "config_2", projectId: "project_2" }),
    ]);
    mocks.countAiVisibilityRunsSince.mockImplementation(
      async (_sinceIso, configId) =>
        configId === "config_1" ? 3 : configId ? 0 : 3,
    );

    await runTick();

    // config_1 is never claimed, so it stays due; config_2 still runs.
    expect(mocks.claimDueConfig).toHaveBeenCalledTimes(1);
    expect(mocks.claimDueConfig).toHaveBeenCalledWith(
      expect.objectContaining({ configId: "config_2" }),
    );
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(1);
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledWith(
      expect.objectContaining({ configId: "config_2" }),
    );
  });

  it("starts nothing for a config whose own run count is unreadable", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.countAiVisibilityRunsSince.mockImplementation(
      async (_sinceIso, configId) => {
        if (configId) throw new Error("D1 unavailable");
        return 0;
      },
    );

    await expect(runTick()).resolves.toBeUndefined();
    expect(mocks.claimDueConfig).not.toHaveBeenCalled();
    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
  });

  it("gives the slot back when atomic admission refuses the run", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.countAiVisibilityRunsSince.mockResolvedValue(0);
    mocks.runAiVisibilityCheck.mockResolvedValue({
      ok: true,
      runId: "r",
      outcome: "capped",
    });

    await runTick();

    expect(mocks.claimDueConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        configId: "config_1",
        nextRunAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_visibility_scheduler_summary",
        stoppedByRunCap: true,
      }),
    );
  });
});

describe("a config that spends and then fails, over simulated days", () => {
  let nextRunAt: string;
  let runsCreatedAt: string[];

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    nextRunAt = "2026-02-01T00:00:00.000Z";
    runsCreatedAt = [];
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p", prompt: "test" },
    ]);
    // A one-config table: due while next_run_at <= now, claims are CAS.
    mocks.getDueConfigsWithOrganization.mockImplementation(async (nowIso) =>
      nextRunAt <= nowIso ? [dueConfig({ nextRunAt })] : [],
    );
    mocks.claimDueConfig.mockImplementation(async (input) => {
      if (input.observedNextRunAt !== nextRunAt) return false;
      nextRunAt = input.nextRunAt;
      return true;
    });
    // One config, so the estate count and the config count agree.
    mocks.countAiVisibilityRunsSince.mockImplementation(
      async (sinceIso) =>
        runsCreatedAt.filter((createdAt) => createdAt >= sinceIso).length,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Every 5 minutes, like the cron.
  async function tickUntil(endIso: string) {
    while (Date.now() < Date.parse(endIso)) {
      await runTick();
      vi.advanceTimersByTime(5 * 60 * 1000);
    }
  }

  it("is attempted 3 times a day, not 24, then waits for its weekly slot", async () => {
    // Like beginAiVisibilityRun: the run row exists before the paid work.
    mocks.runAiVisibilityCheck.mockImplementation(async () => {
      runsCreatedAt.push(new Date().toISOString());
      throw new Error("spent, then the result write failed");
    });

    await tickUntil("2026-02-02T00:00:00.000Z");
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(3);

    await tickUntil("2026-02-08T00:00:00.000Z");
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(3);

    // The next weekly slot (00:00 + 3 h of retries) gets the same 3 attempts.
    await tickUntil("2026-02-09T00:00:00.000Z");
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(6);
  });

  it("gets the same cap when paid results are discarded as reclaimed", async () => {
    mocks.runAiVisibilityCheck.mockImplementation(async () => {
      runsCreatedAt.push(new Date().toISOString());
      return { ok: true, runId: "run", outcome: "reclaimed" };
    });

    await tickUntil("2026-02-02T00:00:00.000Z");
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(3);
  });
});
