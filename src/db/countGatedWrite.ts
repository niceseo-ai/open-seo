import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { pgDb } from "@/db/pg/client";
import { getDatabaseProvider } from "@/db/provider";

/**
 * Run one count-gated write (an INSERT/UPDATE whose WHERE counts the same
 * table) serialized against every caller using the same lock key, and return
 * how many rows its RETURNING clause gave. One SQLite statement is already
 * atomic on D1; Postgres statement snapshots do not serialize the counts, so
 * it takes a transaction advisory lock first and never falls back unlocked.
 */
export async function runCountGatedWrite(
  lockKey: number,
  query: SQL,
): Promise<number> {
  if (getDatabaseProvider() === "postgres") {
    return pgDb.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${sql.raw(String(lockKey))})`,
      );
      const rows = await tx.execute(query);
      return rows.length;
    });
  }
  const rows = await db.all(query);
  return rows.length;
}
