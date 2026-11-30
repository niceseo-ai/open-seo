import { sql, type SQL } from "drizzle-orm";
import { getDatabaseProvider } from "@/db/provider";
import { aiVisibilityRuns } from "@/db/schema";
import { runSerializedWrite } from "@/db/serializedWrite";

const JEV_LEDGER_LOCK = 734629106;

/**
 * Adds usd to a running run's Jev spend (`detail.jevSpendUsd`). With capUsd,
 * only while every run started since sinceIso, this one included, stays at
 * or under it, so concurrent runs cannot both take the last of the allowance.
 * Failed and reclaimed runs keep what they recorded; completion rewrites the
 * detail with the same total. startedAt and detail are always app-written
 * ISO text and JSON, so both comparisons hold in both databases.
 */
export async function addRunJevSpend(input: {
  runId: string;
  usd: number;
  sinceIso?: string;
  capUsd?: number;
}): Promise<boolean> {
  const postgres = getDatabaseProvider() === "postgres";
  const spendOf = (detail: SQL) =>
    postgres
      ? sql`coalesce((${detail}::jsonb ->> 'jevSpendUsd')::double precision, 0)`
      : sql`coalesce(json_extract(${detail}, '$.jevSpendUsd'), 0)`;
  const usd = postgres
    ? sql`${input.usd}::double precision`
    : sql`${input.usd}`;
  const newDetail = postgres
    ? sql`jsonb_set(coalesce(detail, '{}')::jsonb, '{jevSpendUsd}', to_jsonb(${spendOf(sql`detail`)} + ${usd}))::text`
    : sql`json_set(coalesce(detail, '{}'), '$.jevSpendUsd', ${spendOf(sql`detail`)} + ${usd})`;
  const withinCap =
    input.capUsd === undefined
      ? sql``
      : sql` and (select coalesce(sum(${spendOf(sql`ledger.detail`)}), 0) from ${aiVisibilityRuns} ledger where ledger.started_at >= ${input.sinceIso ?? ""}) + ${usd} <= ${input.capUsd}`;
  const written = await runSerializedWrite(
    JEV_LEDGER_LOCK,
    sql`update ${aiVisibilityRuns} set detail = ${newDetail}
      where id = ${input.runId} and status = 'running'${withinCap}
      returning id`,
  );
  return written > 0;
}
