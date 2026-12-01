import { describe, expect, it } from "vitest";
import {
  FULL_SWEEP_EVERY_WEEKS,
  decideSweep,
  fullSweepSlot,
  isFullSweepWeek,
} from "./aiVisibilitySweep";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function weekOn(configId: string, full: boolean): Date {
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  for (let i = 0; i < FULL_SWEEP_EVERY_WEEKS * 2; i++) {
    const candidate = new Date(start + i * WEEK_MS);
    if (isFullSweepWeek(configId, candidate) === full) return candidate;
  }
  throw new Error(`no ${full ? "full" : "off"} week for ${configId}`);
}

describe("fullSweepSlot", () => {
  it("is stable for the same id and stays inside 0..3", () => {
    expect(fullSweepSlot("config-a")).toBe(fullSweepSlot("config-a"));
    // FNV-1a 32-bit of "a" is 0xe40c292c.
    expect(fullSweepSlot("a")).toBe(0xe40c292c % FULL_SWEEP_EVERY_WEEKS);
    for (const id of ["a", "b", "config-1"]) {
      const slot = fullSweepSlot(id);
      expect(slot).toBeGreaterThanOrEqual(0);
      expect(slot).toBeLessThan(FULL_SWEEP_EVERY_WEEKS);
    }
  });

  it("spreads a handful of ids across every week slot", () => {
    const slots = new Set<number>();
    for (let i = 0; i < 40; i++) slots.add(fullSweepSlot(`config-${i}`));
    expect(slots).toEqual(new Set([0, 1, 2, 3]));
  });
});

describe("isFullSweepWeek", () => {
  it("matches FNV-1a reference values and epoch week numbers", () => {
    // FNV-1a 32 of "a" is 0xe40c292c; of "config-a" is 0xe5a0892d (slot 1).
    expect(fullSweepSlot("a")).toBe(0xe40c292c % 4);
    expect(fullSweepSlot("config-a")).toBe(1);
    // Epoch weeks 2930..2934; 2933 % 4 === 1 is the only full week.
    expect(
      [
        "2026-03-01",
        "2026-03-08",
        "2026-03-15",
        "2026-03-22",
        "2026-03-29",
      ].map((day) =>
        isFullSweepWeek("config-a", new Date(`${day}T12:00:00.000Z`)),
      ),
    ).toEqual([false, false, false, true, false]);
  });
});

describe("decideSweep", () => {
  const configId = "config-a";

  function scheduled(overrides: {
    now?: Date;
    scheduleInterval?: string;
    lastRunAt?: string | null;
  }) {
    const now = overrides.now ?? weekOn(configId, false);
    return decideSweep({
      scheduleInterval: overrides.scheduleInterval ?? "weekly",
      configId,
      now,
      lastRunAt:
        overrides.lastRunAt === undefined
          ? new Date(now.getTime() - 2 * DAY_MS).toISOString()
          : overrides.lastRunAt,
    });
  }

  it("never returns pulse: every week over a year is full or skip", () => {
    const start = weekOn(configId, true);
    const seen = new Set<string>();
    for (let i = 0; i < 52; i++) {
      seen.add(scheduled({ now: new Date(start.getTime() + i * WEEK_MS) }));
    }
    expect(seen).toEqual(new Set(["full", "skip"]));
  });

  it("returns full for monthly configs and any non-weekly value", () => {
    expect(scheduled({ scheduleInterval: "monthly" })).toBe("full");
    expect(scheduled({ scheduleInterval: "manual" })).toBe("full");
  });

  it("runs a legacy weekly config on its slot week and skips the other three", () => {
    const start = weekOn(configId, true);
    const decisions = [0, 1, 2, 3, 4].map((i) =>
      scheduled({ now: new Date(start.getTime() + i * WEEK_MS) }),
    );
    expect(decisions).toEqual(["full", "skip", "skip", "skip", "full"]);
  });

  it("returns full off the slot week when there is no last run or it cannot be parsed", () => {
    expect(scheduled({ lastRunAt: null })).toBe("full");
    expect(scheduled({ lastRunAt: "not-a-date" })).toBe("full");
  });

  it("off the slot week, runs until a run has succeeded since the slot week began", () => {
    const slotStart = weekOn(configId, true).getTime();
    for (const weeksLater of [1, 2, 3]) {
      const now = new Date(slotStart + weeksLater * WEEK_MS + DAY_MS);
      expect(
        scheduled({ now, lastRunAt: new Date(slotStart - 1).toISOString() }),
      ).toBe("full");
      expect(
        scheduled({ now, lastRunAt: new Date(slotStart).toISOString() }),
      ).toBe("skip");
    }
  });
});
