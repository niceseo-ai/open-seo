import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WEEKLY_JEV_CAP_USD,
  estimateJevCostUsd,
  gradeAnswerName,
  jevDecisionBody,
  type JevLedger,
} from "@/server/features/ai-visibility/services/brandNameDecision";
import { askJevNamed } from "@/server/features/ai-visibility/services/jevBrandName";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: async () => "test-key",
}));

const BRAND = "Truewoods";
const WEBSITE = "truewoodstimber.com";
const TEXT = "Truewood Timber & Furniture.";
const ESTIMATE = estimateJevCostUsd(jevDecisionBody(BRAND, WEBSITE, TEXT));

/** named is raw JSON text, so a reply can carry 1e999 (Infinity once parsed). */
function replyWith(named: string) {
  const body = `{"answers":{"named":${named}},"usage":{"cost":0.00004}}`;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("askJevNamed through gradeAnswerName", () => {
  it.each([
    ["missing", "{}"],
    ["nonfinite", '{"noul":1e999}'],
    ["non-numeric", '{"noul":"0.9"}'],
  ])(
    "settles the reported cost of a billed reply with a %s probability",
    async (_label, named) => {
      replyWith(named);
      let recordedUsd = 0;
      const settled: number[] = [];
      const ledger: JevLedger = {
        reserve: async (usd) => {
          recordedUsd += usd;
          return true;
        },
        settle: async (usd) => {
          recordedUsd += usd;
          settled.push(usd);
        },
      };
      const budget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD };

      const result = await gradeAnswerName({
        brand: BRAND,
        website: WEBSITE,
        text: TEXT,
        askJev: askJevNamed,
        budget,
        ledger,
      });

      expect(result).toEqual({
        named: null,
        p: null,
        unsure: true,
        source: "matcher_fallback",
      });
      expect(settled).toHaveLength(1);
      expect(settled[0]).toBeCloseTo(0.00004 - ESTIMATE, 15);
      expect(recordedUsd).toBeCloseTo(0.00004, 15);
      expect(budget.spentUsd).toBeCloseTo(0.00004, 15);
      expect(budget).toMatchObject({ failures: 1 });
    },
  );

  it("reads a valid reply's probability and cost", async () => {
    replyWith('{"noul":0.97}');
    await expect(
      askJevNamed(jevDecisionBody(BRAND, WEBSITE, TEXT)),
    ).resolves.toEqual({ p: 0.97, costUsd: 0.00004 });
  });
});
