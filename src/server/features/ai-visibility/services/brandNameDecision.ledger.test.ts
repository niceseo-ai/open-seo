import { describe, expect, it, vi } from "vitest";

import {
  WEEKLY_JEV_CAP_USD,
  estimateJevCostUsd,
  gradeAnswerName,
  jevDecisionBody,
  type JevDecisionBody,
  type JevLedger,
  type JevNamedAnswer,
} from "@/server/features/ai-visibility/services/brandNameDecision";

const BRAND = "Truewoods";
const WEBSITE = "truewoodstimber.com";
const TEXT = "Truewood Timber & Furniture.";
const ESTIMATE = estimateJevCostUsd(jevDecisionBody(BRAND, WEBSITE, TEXT));

/** An in-memory ledger with the repository's contract: reserve is capped. */
function memoryLedger(capUsd: number, startUsd = 0) {
  const state = { recordedUsd: startUsd, log: [] as string[] };
  const ledger: JevLedger = {
    reserve: vi.fn(async (usd: number) => {
      if (state.recordedUsd + usd > capUsd) return false;
      state.recordedUsd += usd;
      state.log.push("reserve");
      return true;
    }),
    settle: vi.fn(async (usd: number) => {
      state.recordedUsd += usd;
      state.log.push("settle");
    }),
  };
  return { state, ledger };
}

function grade(
  askJev: (body: JevDecisionBody) => Promise<JevNamedAnswer>,
  ledger: JevLedger,
  budget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD },
) {
  return gradeAnswerName({
    brand: BRAND,
    website: WEBSITE,
    text: TEXT,
    askJev,
    budget,
    ledger,
  });
}

describe("gradeAnswerName Jev ledger", () => {
  it("records a billed invalid reply before returning it as undecided", async () => {
    const { state, ledger } = memoryLedger(WEEKLY_JEV_CAP_USD);
    const budget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD };
    const askJev = vi.fn(async (_body: JevDecisionBody) => {
      state.log.push("call");
      return { p: Number.NaN, costUsd: 0.00003 };
    });

    const result = await grade(askJev, ledger, budget);

    expect(result).toMatchObject({ named: null, source: "matcher_fallback" });
    expect(state.log).toEqual(["reserve", "call", "settle"]);
    expect(state.recordedUsd).toBeCloseTo(0.00003, 12);
    expect(budget.spentUsd).toBeCloseTo(0.00003, 12);
  });

  it("keeps the estimate charged when an invalid reply reports no cost", async () => {
    const { state, ledger } = memoryLedger(WEEKLY_JEV_CAP_USD);
    const budget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD };
    await grade(async () => ({ p: 7, costUsd: 0 }), ledger, budget);
    expect(state.recordedUsd).toBe(ESTIMATE);
    expect(budget.spentUsd).toBe(ESTIMATE);
    expect(ledger.settle).not.toHaveBeenCalled();
  });

  it("keeps the estimate charged when the call throws after it may have billed", async () => {
    const { state, ledger } = memoryLedger(WEEKLY_JEV_CAP_USD);
    await grade(async () => {
      throw new Error("jev_missing_probability");
    }, ledger);
    expect(state.recordedUsd).toBe(ESTIMATE);
  });

  it("cannot pass the cap with repeated invalid replies across passes", async () => {
    // Room for exactly three estimates in the window.
    const { state, ledger } = memoryLedger(ESTIMATE * 3.5);
    const askJev = vi.fn(async () => ({ p: -1, costUsd: 0 }));
    for (let pass = 0; pass < 10; pass += 1) {
      // Each pass builds a fresh in-memory budget, like the scheduler.
      await grade(askJev, ledger);
    }
    expect(askJev).toHaveBeenCalledTimes(3);
    expect(state.recordedUsd).toBeLessThanOrEqual(ESTIMATE * 3.5);
  });

  it("asks Jev nothing when the ledger refuses or cannot be read", async () => {
    const askJev = vi.fn(async () => ({ p: 0.9, costUsd: 0.00001 }));
    const full = memoryLedger(WEEKLY_JEV_CAP_USD, WEEKLY_JEV_CAP_USD);
    expect(await grade(askJev, full.ledger)).toMatchObject({ named: null });
    const broken: JevLedger = {
      reserve: async () => {
        throw new Error("d1 down");
      },
      settle: async () => undefined,
    };
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    expect(await grade(askJev, broken)).toMatchObject({ named: null });
    expect(askJev).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("ledger unreadable"),
      expect.any(Error),
    );
  });

  it("settles a valid reply to its reported cost", async () => {
    const { state, ledger } = memoryLedger(WEEKLY_JEV_CAP_USD);
    const budget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD };
    const result = await grade(
      async () => ({ p: 0.97, costUsd: 0.00002 }),
      ledger,
      budget,
    );
    expect(result).toMatchObject({ named: true, source: "jev" });
    expect(state.recordedUsd).toBeCloseTo(0.00002, 12);
    expect(budget.spentUsd).toBeCloseTo(0.00002, 12);
  });
});
