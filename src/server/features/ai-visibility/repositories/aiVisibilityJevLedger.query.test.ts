import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as LedgerModule from "./aiVisibilityJevLedger";

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "d1" },
}));

let client: Client;
let addRunJevSpend: typeof LedgerModule.addRunJevSpend;

beforeAll(async () => {
  client = createClient({ url: "file::memory:" });
  const testDb = drizzle(client);
  vi.doMock("@/db", () => ({ db: testDb }));
  vi.doMock("@/db/provider", () => ({ getDatabaseProvider: () => "d1" }));
  await client.execute(`
    CREATE TABLE ai_visibility_runs (
      id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      prompt_set_version INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at TEXT,
      finished_at TEXT,
      total_mentions INTEGER,
      share_of_voice_pct REAL,
      prompts_with_brand INTEGER,
      prompts_checked INTEGER,
      detail TEXT,
      cost_note TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  ({ addRunJevSpend } = await import("./aiVisibilityJevLedger"));
});

afterAll(() => {
  client.close();
});

beforeEach(async () => {
  await client.execute("DELETE FROM ai_visibility_runs");
});

const SINCE = "2026-11-23T12:00:00.000Z";
const QUEUED = '{"queue":"manual_ai_visibility_v1","fingerprint":"x"}';
const spend = (usd: number) => JSON.stringify({ jevSpendUsd: usd });

async function insertRun(
  id: string,
  status: string,
  startedAt: string | null,
  detail: string | null,
) {
  await client.execute({
    sql: "INSERT INTO ai_visibility_runs (id,config_id,project_id,prompt_set_version,status,started_at,detail) VALUES (?,?,?,1,?,?,?)",
    args: [id, `c_${id}`, "project_1", status, startedAt, detail],
  });
}

async function stored(id: string) {
  const { rows } = await client.execute({
    sql: "SELECT detail, json_extract(detail, '$.jevSpendUsd') AS usd FROM ai_visibility_runs WHERE id = ?",
    args: [id],
  });
  const { detail, usd } = rows[0] ?? {};
  return {
    detail: typeof detail === "string" ? detail : "",
    usd: typeof usd === "number" ? usd : null,
  };
}

const reserve = (runId: string, usd: number) =>
  addRunJevSpend({ runId, usd, capUsd: 0.1, sinceIso: SINCE });

describe("weekly Jev spend ledger", () => {
  it("reserves only within the cap, counting completed, failed and running runs in the window", async () => {
    await insertRun(
      "done",
      "completed",
      "2026-11-25T10:00:00.000Z",
      spend(0.03),
    );
    // A run that failed after billed calls keeps what it recorded.
    await insertRun(
      "failed",
      "failed",
      "2026-11-26T00:00:00.000Z",
      spend(0.02),
    );
    await insertRun(
      "in_flight",
      "running",
      "2026-11-27T00:00:00.000Z",
      spend(0.01),
    );
    await insertRun(
      "too_old",
      "completed",
      "2026-11-23T11:59:59.999Z",
      spend(9),
    );
    await insertRun("queued", "pending", null, QUEUED);
    await insertRun("me", "running", "2026-11-28T00:00:00.000Z", QUEUED);

    // 0.06 already recorded in the window: 0.04 fits, then nothing more does.
    await expect(reserve("me", 0.041)).resolves.toBe(false);
    await expect(reserve("me", 0.04)).resolves.toBe(true);
    await expect(reserve("me", 0.000001)).resolves.toBe(false);
    const me = await stored("me");
    expect(me.usd).toBeCloseTo(0.04, 12);
    // The manual queue envelope survives next to the ledger key.
    expect(me.detail).toContain('"queue":"manual_ai_visibility_v1"');

    // Settling the real cost of a call already made has no cap check.
    await expect(addRunJevSpend({ runId: "me", usd: 0.005 })).resolves.toBe(
      true,
    );
    expect((await stored("me")).usd).toBeCloseTo(0.045, 12);
  });

  it("lets concurrent runs share, never overspend, the remaining allowance", async () => {
    await insertRun("a", "running", "2026-11-28T00:00:00.000Z", null);
    await insertRun("b", "running", "2026-11-28T00:00:01.000Z", null);
    const granted = await Promise.all(
      Array.from({ length: 40 }, (_, i) => reserve(i % 2 ? "b" : "a", 0.01)),
    );
    expect(granted.filter(Boolean)).toHaveLength(10);
    const total =
      ((await stored("a")).usd ?? 0) + ((await stored("b")).usd ?? 0);
    expect(total).toBeLessThanOrEqual(0.1 + 1e-12);
  });

  it("charges nothing to a run that is no longer running", async () => {
    await insertRun("ended", "failed", "2026-11-28T00:00:00.000Z", spend(0.01));
    await expect(reserve("ended", 0.01)).resolves.toBe(false);
    expect((await stored("ended")).usd).toBe(0.01);
  });

  it.each([
    ["a nonnumeric string", '{"jevSpendUsd":"unreadable"}'],
    ["a numeric string", '{"jevSpendUsd":"0.01"}'],
    ["a negative number", '{"jevSpendUsd":-5}'],
    ["Infinity", '{"jevSpendUsd":1e999}'],
    ["an object", '{"jevSpendUsd":{"usd":0.01}}'],
    ["an array", '{"jevSpendUsd":[0.01]}'],
    ["a boolean", '{"jevSpendUsd":true}'],
    ["invalid JSON", '{"jevSpendUsd":'],
  ])(
    "refuses to reserve while an in-window run records %s as spend",
    async (_label, detail) => {
      await insertRun("broken", "failed", "2026-11-26T00:00:00.000Z", detail);
      await insertRun("me", "running", "2026-11-28T00:00:00.000Z", null);
      await expect(reserve("me", 0.01)).resolves.toBe(false);
      expect((await stored("me")).detail).toBe("");
    },
  );

  it("still reserves past a corrupt run that is outside the window", async () => {
    await insertRun(
      "old",
      "failed",
      "2026-11-01T00:00:00.000Z",
      '{"jevSpendUsd":"unreadable"}',
    );
    await insertRun("me", "running", "2026-11-28T00:00:00.000Z", null);
    await expect(reserve("me", 0.01)).resolves.toBe(true);
  });

  it("keeps a run's own unreadable spend instead of overwriting it", async () => {
    const corrupt = '{"jevSpendUsd":"unreadable"}';
    await insertRun("me", "running", "2026-11-28T00:00:00.000Z", corrupt);
    await expect(addRunJevSpend({ runId: "me", usd: 0.005 })).resolves.toBe(
      false,
    );
    expect((await stored("me")).detail).toBe(corrupt);
  });

  const NON_OBJECT_ROOTS = [
    ["an array", "[]"],
    ["a string", '"hello"'],
    ["a number", "123"],
    ["JSON null", "null"],
    ["true", "true"],
    ["false", "false"],
  ];

  it.each(NON_OBJECT_ROOTS)(
    "refuses to reserve while an in-window run's detail is %s",
    async (_label, detail) => {
      await insertRun("broken", "failed", "2026-11-26T00:00:00.000Z", detail);
      await insertRun("me", "running", "2026-11-28T00:00:00.000Z", null);
      await expect(reserve("me", 0.01)).resolves.toBe(false);
      expect((await stored("me")).detail).toBe("");
    },
  );

  it.each(NON_OBJECT_ROOTS)(
    "never acknowledges a write to a run whose own detail is %s",
    async (_label, detail) => {
      // json_set on a non-object root is a silent no-op: it must not count.
      await insertRun("me", "running", "2026-11-28T00:00:00.000Z", detail);
      await expect(reserve("me", 0.06)).resolves.toBe(false);
      await expect(reserve("me", 0.06)).resolves.toBe(false);
      await expect(addRunJevSpend({ runId: "me", usd: 0.005 })).resolves.toBe(
        false,
      );
      expect((await stored("me")).detail).toBe(detail);
    },
  );

  it("reads legacy runs with no detail, no spend key or a null spend as zero", async () => {
    await insertRun("no_detail", "completed", "2026-11-25T00:00:00.000Z", null);
    await insertRun("empty", "completed", "2026-11-25T00:00:01.000Z", "{}");
    await insertRun(
      "null_spend",
      "failed",
      "2026-11-25T00:00:02.000Z",
      '{"jevSpendUsd":null}',
    );
    await insertRun("me", "running", "2026-11-28T00:00:00.000Z", QUEUED);
    await expect(reserve("me", 0.1)).resolves.toBe(true);
    expect((await stored("me")).usd).toBeCloseTo(0.1, 12);
  });
});
