import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), d1All: vi.fn() }));

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "postgres" },
}));
vi.mock("@/db", () => ({ db: { all: mocks.d1All } }));
vi.mock("@/db/pg/client", () => ({
  pgDb: { transaction: mocks.transaction },
}));

import { runSerializedWrite } from "./serializedWrite";

type Execute = (query: SQL) => Promise<Array<{ id: string }>>;

describe("runSerializedWrite on Postgres", () => {
  it("takes the advisory lock before the write, on the same transaction", async () => {
    const execute = vi
      .fn<Execute>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "run_1" }]);
    mocks.transaction.mockImplementation(
      (work: (tx: { execute: Execute }) => Promise<number>) =>
        work({ execute }),
    );
    const write = sql`update t set x = 1 returning id`;

    await expect(runSerializedWrite(42, write)).resolves.toBe(1);

    const dialect = new PgDialect();
    const [lock, run] = execute.mock.calls.map(([query]) =>
      dialect.sqlToQuery(query),
    );
    expect(lock).toMatchObject({
      sql: "select pg_advisory_xact_lock($1)",
      params: [42],
    });
    expect(run?.sql).toBe("update t set x = 1 returning id");
    expect(mocks.d1All).not.toHaveBeenCalled();
  });
});
