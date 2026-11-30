import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as RunCountsModule from "./aiVisibilityRunCounts";

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "d1" },
}));

let client: Client;
let countAiVisibilityRunsSince: typeof RunCountsModule.countAiVisibilityRunsSince;

beforeAll(async () => {
  client = createClient({ url: "file::memory:" });
  const testDb = drizzle(client);
  vi.doMock("@/db", () => ({ db: testDb }));

  // Only the columns the count reads. tryCreateRun writes ISO created_at.
  await client.executeMultiple(`
    CREATE TABLE ai_visibility_runs (
      id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO ai_visibility_runs (id, config_id, created_at) VALUES
      ('before', 'config_1', '2026-01-31T11:59:59.999Z'),
      ('at', 'config_1', '2026-01-31T12:00:00.000Z'),
      ('after', 'config_1', '2026-02-01T09:00:00.000Z'),
      ('other', 'config_2', '2026-02-01T10:00:00.000Z');
  `);

  ({ countAiVisibilityRunsSince } = await import("./aiVisibilityRunCounts"));
});

afterAll(() => {
  client.close();
});

describe("countAiVisibilityRunsSince", () => {
  it("counts every config's runs from the cutoff on", async () => {
    await expect(
      countAiVisibilityRunsSince("2026-01-31T12:00:00.000Z"),
    ).resolves.toBe(3);
  });

  it("counts only one config's runs when given its id", async () => {
    await expect(
      countAiVisibilityRunsSince("2026-01-31T12:00:00.000Z", "config_1"),
    ).resolves.toBe(2);
  });
});
