import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as RunCountsModule from "./aiVisibilityRunCounts";

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "d1" },
}));
vi.mock("@/db/pg/client", () => ({ pgDb: {} }));

let client: Client;
let runCounts: typeof RunCountsModule;

const NOW = "2026-02-01T12:00:00.000Z";
const TODAY = "2026-02-01T09:00:00.000Z";
const YESTERDAY = "2026-01-31T11:59:59.999Z";
const WINDOW_START = "2026-01-31T12:00:00.000Z";

beforeAll(async () => {
  client = createClient({ url: "file::memory:" });
  const testDb = drizzle(client);
  vi.doMock("@/db", () => ({ db: testDb }));
  runCounts = await import("./aiVisibilityRunCounts");
});

afterAll(() => {
  client.close();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  // Only the columns the count and the admission read or write.
  await client.executeMultiple(`
    DROP TABLE IF EXISTS ai_visibility_runs;
    CREATE TABLE ai_visibility_runs (
      id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT
    );
  `);
});

afterEach(() => {
  vi.useRealTimers();
});

async function insertRun(
  id: string,
  configId: string,
  status: string,
  startedAt: string | null,
) {
  await client.execute({
    sql: "INSERT INTO ai_visibility_runs (id, config_id, status, started_at) VALUES (?, ?, ?, ?)",
    args: [id, configId, status, startedAt],
  });
}

async function startedSince(sinceIso: string) {
  const rs = await client.execute({
    sql: "SELECT count(*) AS n FROM ai_visibility_runs WHERE started_at >= ?",
    args: [sinceIso],
  });
  return Number(rs.rows[0]?.n);
}

async function statusOf(id: string) {
  const rs = await client.execute({
    sql: "SELECT status, started_at FROM ai_visibility_runs WHERE id = ?",
    args: [id],
  });
  return rs.rows[0];
}

describe("countAiVisibilityRunsSince", () => {
  beforeEach(async () => {
    await insertRun("before", "config_1", "completed", YESTERDAY);
    await insertRun("at", "config_1", "failed", WINDOW_START);
    await insertRun("after", "config_1", "completed", TODAY);
    await insertRun("other", "config_2", "running", TODAY);
    // Queued or held rows never spent, so they do not use the cap.
    await insertRun("queued", "config_2", "pending", null);
  });

  it("counts every config's started runs from the cutoff on", async () => {
    await expect(
      runCounts.countAiVisibilityRunsSince(WINDOW_START),
    ).resolves.toBe(3);
  });

  it("counts only one config's runs when given its id", async () => {
    await expect(
      runCounts.countAiVisibilityRunsSince(WINDOW_START, "config_1"),
    ).resolves.toBe(2);
  });
});

describe("admitAiVisibilityRun", () => {
  it("lets overlapping workers fill the estate to 100 and no further", async () => {
    // 97 paid runs today across many configs, plus older runs that no longer count.
    for (let i = 0; i < 97; i++)
      await insertRun(`today_${i}`, `busy_${i}`, "completed", TODAY);
    for (let i = 0; i < 5; i++)
      await insertRun(`old_${i}`, `busy_${i}`, "completed", YESTERDAY);
    for (let i = 0; i < 10; i++)
      await insertRun(`candidate_${i}`, `due_${i}`, "pending", null);

    // Every worker saw the same 3 slots left before any of them claimed one,
    // which is how the old read-then-claim budget overspent.
    const observedRemaining = 100 - (await startedSince(WINDOW_START));
    expect(observedRemaining).toBe(3);
    const admitted = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        runCounts.admitAiVisibilityRun({
          runId: `candidate_${i}`,
          configId: `due_${i}`,
          startedAt: NOW,
        }),
      ),
    );

    expect(admitted.filter(Boolean)).toHaveLength(3);
    expect(await startedSince(WINDOW_START)).toBe(100);
    const refused = admitted.findIndex((ok) => !ok);
    expect(await statusOf(`candidate_${refused}`)).toMatchObject({
      status: "pending",
      started_at: null,
    });
  });

  it("refuses a 4th paid run for a config that already has 3 today", async () => {
    for (let i = 0; i < 3; i++)
      await insertRun(`spent_${i}`, "config_1", "failed", TODAY);
    await insertRun("fourth", "config_1", "pending", null);
    await insertRun("neighbour", "config_2", "pending", null);

    await expect(
      runCounts.admitAiVisibilityRun({
        runId: "fourth",
        configId: "config_1",
        startedAt: NOW,
      }),
    ).resolves.toBe(false);
    expect(await statusOf("fourth")).toMatchObject({
      status: "pending",
      started_at: null,
    });
    // Another config with room is unaffected.
    await expect(
      runCounts.admitAiVisibilityRun({
        runId: "neighbour",
        configId: "config_2",
        startedAt: NOW,
      }),
    ).resolves.toBe(true);
    expect(await statusOf("neighbour")).toMatchObject({
      status: "running",
      started_at: NOW,
    });
  });

  it("lets only one of two overlapping workers take a config's last slot", async () => {
    for (let i = 0; i < 2; i++)
      await insertRun(`spent_${i}`, "config_1", "failed", TODAY);
    // The partial unique index normally allows one in-flight row per config;
    // two here prove the count, not that index, holds the line.
    await insertRun("worker_a", "config_1", "pending", null);
    await insertRun("worker_b", "config_1", "pending", null);

    const admitted = await Promise.all(
      ["worker_a", "worker_b"].map((runId) =>
        runCounts.admitAiVisibilityRun({
          runId,
          configId: "config_1",
          startedAt: NOW,
        }),
      ),
    );

    expect(admitted.filter(Boolean)).toHaveLength(1);
  });

  it("never admits a run that is no longer pending", async () => {
    await insertRun("reclaimed", "config_1", "failed", null);
    await expect(
      runCounts.admitAiVisibilityRun({
        runId: "reclaimed",
        configId: "config_1",
        startedAt: NOW,
      }),
    ).resolves.toBe(false);
    expect(await statusOf("reclaimed")).toMatchObject({ status: "failed" });
  });

  it("throws, admitting nothing, when the run table is unreadable", async () => {
    await client.execute("DROP TABLE ai_visibility_runs");
    await expect(
      runCounts.admitAiVisibilityRun({
        runId: "any",
        configId: "config_1",
        startedAt: NOW,
      }),
    ).rejects.toThrow();
  });
});
