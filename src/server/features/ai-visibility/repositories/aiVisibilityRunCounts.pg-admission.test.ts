import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  directExecute: vi.fn(),
  d1All: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "postgres" },
}));
vi.mock("@/db", () => ({ db: { all: mocks.d1All } }));
vi.mock("@/db/pg/client", () => ({
  pgDb: { transaction: mocks.transaction, execute: mocks.directExecute },
}));

import { admitAiVisibilityRun } from "./aiVisibilityRunCounts";

const candidate = {
  runId: "run_candidate",
  configId: "config_example",
  startedAt: "2026-02-01T12:00:00.000Z",
};
type Execute = (query: SQL) => Promise<Array<{ id: string }>>;
type Transaction = { execute: Execute };

describe("Postgres atomic AI visibility admission", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(candidate.startedAt));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("awaits the transaction lock before the capped claim on the same handle", async () => {
    let releaseLock!: () => void;
    let lockStarted!: () => void;
    const lockPending = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockSeen = new Promise<void>((resolve) => {
      lockStarted = resolve;
    });
    const execute = vi
      .fn<Execute>()
      .mockImplementationOnce(async () => {
        lockStarted();
        await lockPending;
        return [];
      })
      .mockResolvedValueOnce([{ id: candidate.runId }]);
    mocks.transaction.mockImplementation(
      (work: (tx: Transaction) => Promise<boolean>) => work({ execute }),
    );

    const result = admitAiVisibilityRun(candidate);
    await lockSeen;
    try {
      expect(execute).toHaveBeenCalledTimes(1);
      const lock = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
      expect(lock.sql).toBe("select pg_advisory_xact_lock(734629106)");
    } finally {
      releaseLock();
    }
    await expect(result).resolves.toBe(true);

    expect(execute).toHaveBeenCalledTimes(2);
    const claim = new PgDialect().sqlToQuery(execute.mock.calls[1][0]);
    expect(claim.sql).toMatch(
      /^update "ai_visibility_runs" set status = 'running'/,
    );
    expect(claim.sql).toContain("status = 'pending'");
    expect(claim.sql).toContain('"ai_visibility_runs"."started_at" >= $3');
    expect(claim.sql).toContain('"ai_visibility_runs"."config_id" = $5');
    expect(claim.params).toEqual([
      candidate.startedAt,
      candidate.runId,
      "2026-01-31T12:00:00.000Z",
      100,
      candidate.configId,
      "2026-01-31T12:00:00.000Z",
      3,
    ]);
    expect(mocks.directExecute).not.toHaveBeenCalled();
    expect(mocks.d1All).not.toHaveBeenCalled();
  });

  it("refuses when the locked claim returns no row", async () => {
    const execute = vi.fn<Execute>().mockResolvedValue([]);
    mocks.transaction.mockImplementation(
      (work: (tx: Transaction) => Promise<boolean>) => work({ execute }),
    );

    await expect(admitAiVisibilityRun(candidate)).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("does not claim or fall back to an unlocked path when the lock fails", async () => {
    mocks.directExecute.mockClear();
    mocks.d1All.mockClear();
    const execute = vi
      .fn<Execute>()
      .mockRejectedValue(new Error("lock unavailable"));
    mocks.transaction.mockImplementation(
      (work: (tx: Transaction) => Promise<boolean>) => work({ execute }),
    );

    await expect(admitAiVisibilityRun(candidate)).rejects.toThrow(
      "lock unavailable",
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(mocks.directExecute).not.toHaveBeenCalled();
    expect(mocks.d1All).not.toHaveBeenCalled();
  });
});
