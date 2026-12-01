import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { pgDb } from "@/db/pg/client";
import { getDatabaseProvider } from "@/db/provider";

/**
 * Runs one write whose WHERE reads other rows (a cap or count check) and
 * returns how many rows its RETURNING clause gave back. D1 runs each
 * statement alone, so that is already atomic. Postgres statement snapshots
 * do not serialize the read, so the write runs in a transaction after an
 * advisory lock on lockKey.
 */
export async function runSerializedWrite(
  lockKey: number,
  query: SQL,
): Promise<number> {
  if (getDatabaseProvider() === "postgres") {
    return pgDb.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${lockKey})`);
      return (await tx.execute(query)).length;
    });
  }
  return (await db.all(query)).length;
}
