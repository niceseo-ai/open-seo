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
import type * as LedgerModule from "@/server/features/ai-visibility/repositories/aiVisibilityJevLedger";
import {
  WEEKLY_JEV_CAP_USD,
  estimateJevCostUsd,
  gradeAnswerName,
  jevDecisionBody,
  type JevLedger,
} from "@/server/features/ai-visibility/services/brandNameDecision";
import { askJevNamed } from "@/server/features/ai-visibility/services/jevBrandName";

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "d1" },
}));
vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: async () => "test-key",
}));

const BRAND = "Truewoods";
const WEBSITE = "truewoodstimber.com";
const TEXT = "Truewood Timber & Furniture.";
const ESTIMATE = estimateJevCostUsd(jevDecisionBody(BRAND, WEBSITE, TEXT));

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
  ({ addRunJevSpend } =
    await import("@/server/features/ai-visibility/repositories/aiVisibilityJevLedger"));
});

afterAll(() => {
  client.close();
});

beforeEach(async () => {
  await client.execute("DELETE FROM ai_visibility_runs");
  await client.execute(
    "INSERT INTO ai_visibility_runs (id,config_id,project_id,prompt_set_version,status,started_at) VALUES ('run','c','p',1,'running','2026-11-28T00:00:00.000Z')",
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The run's ledger, as runAiVisibilityCheck builds it. */
const ledger = (): JevLedger => ({
  reserve: (usd) =>
    addRunJevSpend({
      runId: "run",
      usd,
      capUsd: WEEKLY_JEV_CAP_USD,
      sinceIso: "2026-11-21T00:00:00.000Z",
    }),
  settle: (usd) => addRunJevSpend({ runId: "run", usd }),
});

async function recordedUsd() {
  const { rows } = await client.execute(
    "SELECT json_extract(detail, '$.jevSpendUsd') AS usd FROM ai_visibility_runs WHERE id = 'run'",
  );
  return rows[0]?.usd;
}

/** Both parts are raw JSON text, so a reply can carry 1e999 or "0.1". */
async function gradeReply(named: string, usage: string) {
  const body = `{"answers":{"named":${named}},"usage":${usage}}`;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 200 })),
  );
  const budget = { spentUsd: 0, capUsd: WEEKLY_JEV_CAP_USD };
  const result = await gradeAnswerName({
    brand: BRAND,
    website: WEBSITE,
    text: TEXT,
    askJev: askJevNamed,
    budget,
    ledger: ledger(),
  });
  return { result, budget };
}

const PROBABILITIES = [
  ["a valid probability", '{"noul":0.97}'],
  ["a missing probability", "{}"],
  ["a malformed probability", '{"noul":"0.9"}'],
];

describe("askJevNamed reported cost on the durable ledger", () => {
  it.each(PROBABILITIES)(
    "settles an explicit zero cost with %s down to nothing",
    async (_label, named) => {
      const { budget } = await gradeReply(named, '{"cost":0}');
      expect(await recordedUsd()).toBe(0);
      expect(budget.spentUsd).toBe(0);
    },
  );

  it.each([
    ["missing", "{}"],
    ["null", '{"cost":null}'],
    ["negative", '{"cost":-0.00001}'],
    ["a string", '{"cost":"0.00001"}'],
    ["Infinity", '{"cost":1e999}'],
  ])("keeps the estimate when the cost is %s", async (_label, usage) => {
    const { budget } = await gradeReply('{"noul":0.97}', usage);
    expect(await recordedUsd()).toBeCloseTo(ESTIMATE, 15);
    expect(budget.spentUsd).toBe(ESTIMATE);
  });

  it.each([
    ["below", ESTIMATE / 4],
    ["above", ESTIMATE * 5],
  ])(
    "settles a positive cost %s the estimate to the exact cost",
    async (_label, cost) => {
      const { result, budget } = await gradeReply(
        '{"noul":0.97}',
        `{"cost":${cost}}`,
      );
      expect(result).toMatchObject({ named: true, source: "jev" });
      expect(await recordedUsd()).toBeCloseTo(cost, 15);
      expect(budget.spentUsd).toBeCloseTo(cost, 15);
    },
  );

  it("reads a negative zero cost as an explicit zero", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response('{"answers":{"named":{}},"usage":{"cost":-0}}', {
            status: 200,
          }),
      ),
    );
    const answer = await askJevNamed(jevDecisionBody(BRAND, WEBSITE, TEXT));
    expect(Object.is(answer.costUsd, 0)).toBe(true);
  });
});
