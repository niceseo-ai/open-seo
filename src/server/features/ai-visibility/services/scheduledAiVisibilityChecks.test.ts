import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NameBudget } from "@/server/features/ai-visibility/services/brandNameDecision";
import { isFullSweepWeek } from "./aiVisibilitySweep";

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
  () => ({ countAiVisibilityRunsSince: mocks.countAiVisibilityRunsSince }),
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

describe("runScheduledAiVisibilityChecks", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.isHostedServerAuthMode.mockResolvedValue(true);
    mocks.customerHasPaidPlan.mockResolvedValue(true);
    mocks.claimDueConfig.mockResolvedValue(true);
    mocks.updateConfig.mockResolvedValue(undefined);
    mocks.countAiVisibilityRunsSince.mockResolvedValue(0);
    mocks.runAiVisibilityCheck.mockResolvedValue({ ok: true, runId: "run_1" });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "prompt_1", prompt: "best tools" },
    ]);
    mocks.getDueConfigsWithOrganization.mockResolvedValue([]);
  });

  it("makes zero engine calls when nothing is due", async () => {
    await runTick();
    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
    expect(mocks.claimDueConfig).not.toHaveBeenCalled();
  });

  it("advances configs with no active prompts without running checks", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.getActivePromptsForConfig.mockResolvedValue([]);

    await runTick();

    expect(mocks.claimDueConfig).toHaveBeenCalledTimes(1);
    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
  });

  it("runs due configs with active prompts", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);

    await runTick();

    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(1);
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "scheduled",
        nameBudget: { spentUsd: 0, capUsd: 0.1 },
      }),
    );
  });

  it("backs off nextRunAt by one hour when a scheduled run throws", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-01T12:00:00.000Z"));
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.runAiVisibilityCheck.mockRejectedValue(new Error("upstream failed"));

    await runTick();

    // Backoff is a CAS write on the claimed slot, never a blind updateConfig.
    expect(mocks.updateConfig).not.toHaveBeenCalled();
    expect(mocks.claimDueConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        configId: "config_1",
        projectId: "project_1",
        nextRunAt: "2026-02-01T13:00:00.000Z",
      }),
    );
    vi.useRealTimers();
  });

  it("starts no paid run once the estate used its daily run cap", async () => {
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.countAiVisibilityRunsSince.mockResolvedValue(100);

    await runTick();

    // Never claimed, so the config stays due for when the day frees room.
    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
    expect(mocks.claimDueConfig).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_visibility_scheduler_summary",
        stoppedByRunCap: true,
      }),
    );
  });

  it("stops starting runs mid-tick when the daily budget runs out", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([
      dueConfig(),
      dueConfig({ id: "config_2", projectId: "project_2" }),
    ]);
    mocks.countAiVisibilityRunsSince.mockResolvedValue(99);

    await runTick();

    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(1);
    expect(mocks.claimDueConfig).toHaveBeenCalledTimes(1);
    expect(mocks.claimDueConfig).toHaveBeenCalledWith(
      expect.objectContaining({ configId: "config_1" }),
    );
  });

  it("fails closed, without throwing, when the daily run count is unreadable", async () => {
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.countAiVisibilityRunsSince.mockRejectedValue(
      new Error("D1 unavailable"),
    );

    // Resolving matters: the Sam loop scheduler runs after this one.
    await expect(runTick()).resolves.toBeUndefined();
    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
    expect(mocks.claimDueConfig).not.toHaveBeenCalled();
  });

  it("keeps the regular slot when a failed config's run history is unreadable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-01T12:00:00.000Z"));
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.countAiVisibilityRunsSince.mockImplementation(
      async (_sinceIso, configId) => {
        if (configId) throw new Error("D1 unavailable");
        return 0;
      },
    );
    mocks.runAiVisibilityCheck.mockRejectedValue(new Error("upstream failed"));

    await runTick();

    // The weekly slot after 2026-01-01 that follows now; no early retry.
    expect(mocks.claimDueConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        observedNextRunAt: "2026-02-05T00:00:00.000Z",
        nextRunAt: "2026-02-05T00:00:00.000Z",
      }),
    );
    vi.useRealTimers();
  });
});

describe("legacy weekly configs (no pulse)", () => {
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

  function weekFor(configId: string, slot: boolean): Date {
    const start = Date.parse("2026-06-01T12:00:00.000Z");
    for (let i = 0; i < 8; i++) {
      const candidate = new Date(start + i * WEEK_MS);
      if (isFullSweepWeek(configId, candidate) === slot) return candidate;
    }
    throw new Error(`no ${slot ? "slot" : "off"} week for ${configId}`);
  }

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
    mocks.claimDueConfig.mockResolvedValue(true);
    mocks.runAiVisibilityCheck.mockResolvedValue({ ok: true, runId: "run_1" });
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "prompt_1", prompt: "best tools" },
    ]);
  });

  async function tickAt(now: Date, overrides: Partial<DueConfigRow>) {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const lastRunAt = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    mocks.getDueConfigsWithOrganization.mockResolvedValue([
      dueConfig({ lastRunAt: lastRunAt.toISOString(), ...overrides }),
    ]);
    try {
      await runTick();
    } finally {
      vi.useRealTimers();
    }
  }

  it("advances a weekly config off its slot week with zero engine calls", async () => {
    await tickAt(weekFor("config_1", false), {});

    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
    expect(mocks.claimDueConfig).toHaveBeenCalledTimes(1);
    expect(mocks.claimDueConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        configId: "config_1",
        observedNextRunAt: "2026-01-01T00:00:00.000Z",
      }),
    );
  });

  it("runs a weekly config on its slot week", async () => {
    await tickAt(weekFor("config_1", true), {});
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(1);
  });

  it("runs a weekly config off its slot week when its last run is stale or missing", async () => {
    const now = weekFor("config_1", false);
    await tickAt(now, { lastRunAt: null });
    await tickAt(now, {
      lastRunAt: new Date(
        now.getTime() - 36 * 24 * 60 * 60 * 1000,
      ).toISOString(),
    });
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(2);
  });

  it("runs a monthly config whatever the week", async () => {
    await tickAt(weekFor("config_1", false), { scheduleInterval: "monthly" });
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "throws",
      () =>
        mocks.runAiVisibilityCheck.mockRejectedValueOnce(
          new Error("upstream failed"),
        ),
    ],
    [
      "is reclaimed",
      () =>
        mocks.runAiVisibilityCheck.mockResolvedValueOnce({
          ok: true,
          outcome: "reclaimed",
        }),
    ],
  ])(
    "keeps the one-hour retry when a slot-week run %s just before the week ends",
    async (_label, failFirstRun) => {
      // Fail 30 minutes before the slot week ends; the retry lands in the next week.
      let slotEnd = Date.parse("2026-06-04T00:00:00.000Z");
      while (!isFullSweepWeek("config_1", new Date(slotEnd - 1))) {
        slotEnd += WEEK_MS;
      }
      const failedAt = new Date(slotEnd - 30 * 60 * 1000);
      const retryAt = new Date(failedAt.getTime() + 60 * 60 * 1000);
      const lastRunAt = new Date(
        failedAt.getTime() - 4 * WEEK_MS,
      ).toISOString();
      failFirstRun();

      await tickAt(failedAt, { nextRunAt: failedAt.toISOString(), lastRunAt });
      expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(1);
      expect(mocks.claimDueConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({ nextRunAt: retryAt.toISOString() }),
      );

      await tickAt(retryAt, { nextRunAt: retryAt.toISOString(), lastRunAt });
      expect(isFullSweepWeek("config_1", retryAt)).toBe(false);
      expect(mocks.runAiVisibilityCheck).toHaveBeenCalledTimes(2);
    },
  );
});

describe("manual queue shares the scheduled tick", () => {
  it("passes one budget object to the manual worker and scheduled engine", async () => {
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p", prompt: "test" },
    ]);
    mocks.claimDueConfig.mockResolvedValue(true);
    mocks.runAiVisibilityCheck.mockResolvedValue({ ok: true, runId: "r" });
    mocks.runQueuedManualAiVisibilityChecks.mockImplementation(
      async (budget) => {
        budget.spentUsd = 0.001;
      },
    );
    await runTick();
    const budget = mocks.runQueuedManualAiVisibilityChecks.mock.lastCall?.[0];
    expect(mocks.runAiVisibilityCheck).toHaveBeenLastCalledWith(
      expect.objectContaining({ nameBudget: budget }),
    );
    expect(budget?.spentUsd).toBe(0.001);
  });
  it("a manual queue error does not suppress due scheduled work", async () => {
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
    mocks.getDueConfigsWithOrganization.mockResolvedValue([dueConfig()]);
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p", prompt: "test" },
    ]);
    mocks.claimDueConfig.mockResolvedValue(true);
    mocks.runAiVisibilityCheck.mockResolvedValue({ ok: true, runId: "r" });
    mocks.runQueuedManualAiVisibilityChecks.mockRejectedValue(
      new Error("queue read unavailable"),
    );
    await runTick();
    expect(mocks.runAiVisibilityCheck).toHaveBeenCalled();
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
