import { and, count, eq, gte } from "drizzle-orm";
import { db } from "@/db";
import { aiVisibilityRuns } from "@/db/schema";

/**
 * AI visibility runs of any trigger created since `sinceIso`, optionally for
 * one config. A run row is written before its first paid call, so the count
 * includes runs that spent and then failed. Lives beside
 * AiVisibilityRepository to keep that file under the file-size limit.
 */
export async function countAiVisibilityRunsSince(
  sinceIso: string,
  configId?: string,
): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(aiVisibilityRuns)
    .where(
      and(
        gte(aiVisibilityRuns.createdAt, sinceIso),
        configId ? eq(aiVisibilityRuns.configId, configId) : undefined,
      ),
    );
  return Number(row?.value ?? 0);
}
