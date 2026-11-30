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
 * detail with the same total. startedAt is always app-written ISO text, so
 * the window comparison holds in both databases.
 *
 * Unknown spend is spent: a recorded spend that is not a finite number >= 0,
 * or a detail that is not a JSON object (invalid JSON, an array, a scalar or
 * JSON null, where setting the key would silently do nothing), reads as null,
 * which refuses every capped reservation in its window and every write to
 * that run. A SQL NULL detail or a missing or null jevSpendUsd is a run that
 * spent nothing.
 */
export async function addRunJevSpend(input: {
  runId: string;
  usd: number;
  sinceIso?: string;
  capUsd?: number;
}): Promise<boolean> {
  const postgres = getDatabaseProvider() === "postgres";
  // Postgres: a detail that is not JSON, or a spend past double range, fails
  // the cast and with it the whole write.
  const spendOf = (detail: SQL) => {
    if (postgres) {
      const value = sql`(${detail}::jsonb -> 'jevSpendUsd')`;
      const number = sql`(${detail}::jsonb ->> 'jevSpendUsd')::double precision`;
      return sql`(case
        when ${detail} is null then 0::double precision
        when jsonb_typeof(${detail}::jsonb) <> 'object' then null
        when ${value} is null or jsonb_typeof(${value}) = 'null' then 0::double precision
        when jsonb_typeof(${value}) = 'number' and ${number} between 0 and 1e308 then ${number}
      end)`;
    }
    const type = sql`json_type(${detail}, '$.jevSpendUsd')`;
    const number = sql`json_extract(${detail}, '$.jevSpendUsd')`;
    return sql`(case
      when ${detail} is null then 0
      when not json_valid(${detail}) then null
      when json_type(${detail}) <> 'object' then null
      when ${type} is null or ${type} = 'null' then 0
      when ${type} in ('integer', 'real') and ${number} between 0 and 1e308 then ${number}
    end)`;
  };
  const usd = postgres
    ? sql`${input.usd}::double precision`
    : sql`${input.usd}`;
  // Settling a call back to its reported cost subtracts its estimate, which
  // SQLite stored at 15 digits: floor the total at 0 so that rounding cannot
  // leave a negative, unreadable spend that would lock the whole window.
  const newDetail = postgres
    ? sql`jsonb_set(coalesce(detail, '{}')::jsonb, '{jevSpendUsd}', to_jsonb(greatest(${spendOf(sql`detail`)} + ${usd}, 0::double precision)))::text`
    : sql`json_set(coalesce(detail, '{}'), '$.jevSpendUsd', max(${spendOf(sql`detail`)} + ${usd}, 0))`;
  // sum() skips nulls, so an unreadable row nulls the total through the count.
  const withinCap =
    input.capUsd === undefined
      ? sql``
      : sql` and (select case when count(*) = count(spend) then coalesce(sum(spend), 0) end from (select ${spendOf(sql`ledger.detail`)} as spend from ${aiVisibilityRuns} ledger where ledger.started_at >= ${input.sinceIso ?? ""}) window_spend) + ${usd} <= ${input.capUsd}`;
  const written = await runSerializedWrite(
    JEV_LEDGER_LOCK,
    sql`update ${aiVisibilityRuns} set detail = ${newDetail}
      where id = ${input.runId} and status = 'running'
        and ${spendOf(sql`detail`)} is not null${withinCap}
      returning id`,
  );
  return written > 0;
}
