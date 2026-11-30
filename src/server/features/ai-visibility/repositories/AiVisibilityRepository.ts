import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  like,
  ne,
  notInArray,
  sql,
} from "drizzle-orm";
import type { InferInsertModel } from "drizzle-orm";
import { db } from "@/db";
import { getDatabaseProvider } from "@/db/provider";
import { pausedScheduledSeoProjects } from "@/server/features/projects/services/scheduledSeoPauses";
import {
  aiVisibilityConfigs,
  aiVisibilityPrompts,
  aiVisibilityRuns,
  projects,
} from "@/db/schema";
import { MAX_ACTIVE_PROMPTS_PER_CONFIG } from "@/shared/ai-visibility";

import { MANUAL_AI_QUEUE_PREFIX } from "@/server/features/ai-visibility/services/manualAiVisibilityQueueContract";

const DUE_CONFIGS_PER_TICK = 500;

async function getConfigsForProject(projectId: string) {
  return db
    .select()
    .from(aiVisibilityConfigs)
    .where(
      and(
        eq(aiVisibilityConfigs.projectId, projectId),
        eq(aiVisibilityConfigs.isActive, true),
      ),
    )
    .orderBy(aiVisibilityConfigs.createdAt);
}

async function getConfigById({
  configId,
  projectId,
}: {
  configId: string;
  projectId: string;
}) {
  const rows = await db
    .select()
    .from(aiVisibilityConfigs)
    .where(
      and(
        eq(aiVisibilityConfigs.id, configId),
        eq(aiVisibilityConfigs.projectId, projectId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function getConfigByProjectBrand(projectId: string, brand: string) {
  const rows = await db
    .select()
    .from(aiVisibilityConfigs)
    .where(
      and(
        eq(aiVisibilityConfigs.projectId, projectId),
        eq(aiVisibilityConfigs.brand, brand),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function createConfig(
  data: InferInsertModel<typeof aiVisibilityConfigs>,
) {
  await db.insert(aiVisibilityConfigs).values(data);
}

async function updateConfig(
  configId: string,
  projectId: string,
  data: Partial<InferInsertModel<typeof aiVisibilityConfigs>>,
) {
  await db
    .update(aiVisibilityConfigs)
    .set(data)
    .where(
      and(
        eq(aiVisibilityConfigs.id, configId),
        eq(aiVisibilityConfigs.projectId, projectId),
      ),
    );
}

async function bumpPromptSetVersion(configId: string, projectId: string) {
  const config = await getConfigById({ configId, projectId });
  if (!config) return null;
  const nextVersion = config.promptSetVersion + 1;
  await updateConfig(configId, projectId, {
    promptSetVersion: nextVersion,
  });
  return nextVersion;
}

async function getDueConfigsWithOrganization(nowIso: string) {
  const pausedProjects = pausedScheduledSeoProjects(nowIso);
  return db
    .select({
      id: aiVisibilityConfigs.id,
      projectId: aiVisibilityConfigs.projectId,
      brand: aiVisibilityConfigs.brand,
      competitors: aiVisibilityConfigs.competitors,
      platforms: aiVisibilityConfigs.platforms,
      scheduleInterval: aiVisibilityConfigs.scheduleInterval,
      promptSetVersion: aiVisibilityConfigs.promptSetVersion,
      nextRunAt: aiVisibilityConfigs.nextRunAt,
      organizationId: projects.organizationId,
    })
    .from(aiVisibilityConfigs)
    .innerJoin(projects, eq(aiVisibilityConfigs.projectId, projects.id))
    .where(
      and(
        eq(aiVisibilityConfigs.isActive, true),
        ne(aiVisibilityConfigs.scheduleInterval, "manual"),
        lte(aiVisibilityConfigs.nextRunAt, nowIso),
        isNull(projects.archivedAt),
        pausedProjects.length
          ? notInArray(projects.id, pausedProjects)
          : undefined,
      ),
    )
    .orderBy(asc(aiVisibilityConfigs.nextRunAt), asc(aiVisibilityConfigs.id))
    .limit(DUE_CONFIGS_PER_TICK);
}

async function claimDueConfig(input: {
  configId: string;
  projectId: string;
  observedNextRunAt: string;
  nextRunAt: string;
}): Promise<boolean> {
  const claimed = await db
    .update(aiVisibilityConfigs)
    .set({ nextRunAt: input.nextRunAt })
    .where(
      and(
        eq(aiVisibilityConfigs.id, input.configId),
        eq(aiVisibilityConfigs.projectId, input.projectId),
        eq(aiVisibilityConfigs.isActive, true),
        eq(aiVisibilityConfigs.nextRunAt, input.observedNextRunAt),
      ),
    )
    .returning({ id: aiVisibilityConfigs.id });
  return claimed.length > 0;
}

async function tryCreateRun(data: {
  id: string;
  configId: string;
  projectId: string;
  promptSetVersion: number;
  detail?: string;
}) {
  const inserted = await db
    .insert(aiVisibilityRuns)
    .values({ ...data, status: "pending", createdAt: new Date().toISOString() })
    .onConflictDoNothing()
    .returning({ id: aiVisibilityRuns.id });
  return Boolean(inserted[0]);
}

async function updateRun(
  runId: string,
  data: Partial<InferInsertModel<typeof aiVisibilityRuns>>,
) {
  await db
    .update(aiVisibilityRuns)
    .set(data)
    .where(eq(aiVisibilityRuns.id, runId));
}

/** Compare-and-swap terminal updates so a reclaimed run cannot accept results. */
async function updateRunIfInFlight(
  runId: string,
  data: Partial<InferInsertModel<typeof aiVisibilityRuns>>,
  options: { requireRunning: boolean; requirePending?: boolean },
): Promise<boolean> {
  const statusFilter = options.requirePending
    ? eq(aiVisibilityRuns.status, "pending")
    : options.requireRunning
      ? eq(aiVisibilityRuns.status, "running")
      : inArray(aiVisibilityRuns.status, ["pending", "running"]);
  const updated = await db
    .update(aiVisibilityRuns)
    .set(data)
    .where(and(eq(aiVisibilityRuns.id, runId), statusFilter))
    .returning({ id: aiVisibilityRuns.id });
  return updated.length > 0;
}

async function getQueuedManualRuns() {
  return db
    .select()
    .from(aiVisibilityRuns)
    .where(
      and(
        eq(aiVisibilityRuns.status, "pending"),
        like(aiVisibilityRuns.detail, `${MANUAL_AI_QUEUE_PREFIX}%`),
      ),
    )
    .orderBy(asc(aiVisibilityRuns.createdAt), asc(aiVisibilityRuns.id))
    .limit(3);
}

async function failPendingRun(runId: string, error: string) {
  return updateRunIfInFlight(
    runId,
    { status: "failed", error, finishedAt: new Date().toISOString() },
    { requireRunning: false, requirePending: true },
  );
}

async function getLatestAttemptForConfig(configId: string) {
  const rows = await db
    .select({
      id: aiVisibilityRuns.id,
      status: aiVisibilityRuns.status,
      createdAt: aiVisibilityRuns.createdAt,
      startedAt: aiVisibilityRuns.startedAt,
      finishedAt: aiVisibilityRuns.finishedAt,
      error: aiVisibilityRuns.error,
    })
    .from(aiVisibilityRuns)
    .where(eq(aiVisibilityRuns.configId, configId))
    .orderBy(desc(aiVisibilityRuns.createdAt), desc(aiVisibilityRuns.id))
    .limit(1);
  return rows[0] ?? null;
}

async function getRunById(runId: string) {
  const rows = await db
    .select()
    .from(aiVisibilityRuns)
    .where(eq(aiVisibilityRuns.id, runId))
    .limit(1);
  return rows[0] ?? null;
}

async function getActiveRunForConfig(configId: string) {
  const rows = await db
    .select()
    .from(aiVisibilityRuns)
    .where(
      and(
        eq(aiVisibilityRuns.configId, configId),
        inArray(aiVisibilityRuns.status, ["pending", "running"]),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function getLatestCompletedRunForConfig(configId: string) {
  const rows = await db
    .select()
    .from(aiVisibilityRuns)
    .where(
      and(
        eq(aiVisibilityRuns.configId, configId),
        eq(aiVisibilityRuns.status, "completed"),
      ),
    )
    .orderBy(desc(aiVisibilityRuns.finishedAt))
    .limit(1);
  return rows[0] ?? null;
}

async function getCompletedRunsForConfig(configId: string, limit: number) {
  return db
    .select()
    .from(aiVisibilityRuns)
    .where(
      and(
        eq(aiVisibilityRuns.configId, configId),
        eq(aiVisibilityRuns.status, "completed"),
      ),
    )
    .orderBy(desc(aiVisibilityRuns.finishedAt))
    .limit(limit);
}

/**
 * Jev spend (`detail.jevSpendUsd`) of runs completed at or after `sinceIso`,
 * summed in SQL so answer text is never loaded. finishedAt is always app-
 * written ISO, so the text comparison is chronological in both databases.
 */
async function sumJevSpendSince(sinceIso: string): Promise<number> {
  const spend =
    getDatabaseProvider() === "postgres"
      ? sql<number>`coalesce(sum((${aiVisibilityRuns.detail}::jsonb ->> 'jevSpendUsd')::double precision), 0)`
      : sql<number>`coalesce(sum(json_extract(${aiVisibilityRuns.detail}, '$.jevSpendUsd')), 0)`;
  const [row] = await db
    .select({ spend })
    .from(aiVisibilityRuns)
    .where(
      and(
        eq(aiVisibilityRuns.status, "completed"),
        gte(aiVisibilityRuns.finishedAt, sinceIso),
      ),
    );
  return Number(row?.spend ?? 0);
}

async function getPromptsForConfig(configId: string) {
  return db
    .select()
    .from(aiVisibilityPrompts)
    .where(eq(aiVisibilityPrompts.configId, configId))
    .orderBy(aiVisibilityPrompts.createdAt);
}

async function getActivePromptsForConfig(configId: string) {
  return db
    .select()
    .from(aiVisibilityPrompts)
    .where(
      and(
        eq(aiVisibilityPrompts.configId, configId),
        eq(aiVisibilityPrompts.isActive, true),
      ),
    )
    .orderBy(asc(aiVisibilityPrompts.createdAt), asc(aiVisibilityPrompts.id));
}

async function countActivePromptsForConfig(configId: string) {
  const rows = await db
    .select({ value: count() })
    .from(aiVisibilityPrompts)
    .where(
      and(
        eq(aiVisibilityPrompts.configId, configId),
        eq(aiVisibilityPrompts.isActive, true),
      ),
    );
  return rows[0]?.value ?? 0;
}

async function addPrompt(data: {
  id: string;
  configId: string;
  prompt: string;
}) {
  const inserted = await db
    .insert(aiVisibilityPrompts)
    .values({ ...data, isActive: true })
    .onConflictDoNothing()
    .returning({ id: aiVisibilityPrompts.id });
  return inserted[0]?.id ?? null;
}

type AddPromptOutcome =
  | { ok: true; promptId: string }
  | { ok: false; reason: "duplicate" | "cap" };

async function repairActivePromptCap(
  configId: string,
  promptId: string,
  mode: "insert" | "activate",
): Promise<"ok" | "cap"> {
  const active = await getActivePromptsForConfig(configId);
  if (active.length <= MAX_ACTIVE_PROMPTS_PER_CONFIG) return "ok";
  const survivors = active
    .slice(0, MAX_ACTIVE_PROMPTS_PER_CONFIG)
    .map((row) => row.id);
  if (survivors.includes(promptId)) return "ok";
  if (mode === "insert") {
    await db
      .delete(aiVisibilityPrompts)
      .where(eq(aiVisibilityPrompts.id, promptId));
  } else {
    await db
      .update(aiVisibilityPrompts)
      .set({ isActive: false })
      .where(eq(aiVisibilityPrompts.id, promptId));
  }
  return "cap";
}

/**
 * Insert an active prompt, then self-repair when concurrent adds exceed the cap.
 * Post-commit ordering by (createdAt, id) ensures at most MAX survive.
 */
async function addPromptRespectingCap(data: {
  id: string;
  configId: string;
  prompt: string;
}): Promise<AddPromptOutcome> {
  const inserted = await db
    .insert(aiVisibilityPrompts)
    .values({ ...data, isActive: true })
    .onConflictDoNothing()
    .returning({ id: aiVisibilityPrompts.id });
  const promptId = inserted[0]?.id;
  if (!promptId) return { ok: false, reason: "duplicate" };

  const repaired = await repairActivePromptCap(
    data.configId,
    promptId,
    "insert",
  );
  if (repaired === "cap") return { ok: false, reason: "cap" };
  return { ok: true, promptId };
}

type ActivatePromptOutcome =
  | { ok: true }
  | { ok: false; reason: "not_found" | "cap" };

async function activatePromptRespectingCap(
  promptId: string,
  configId: string,
): Promise<ActivatePromptOutcome> {
  const updated = await db
    .update(aiVisibilityPrompts)
    .set({ isActive: true })
    .where(
      and(
        eq(aiVisibilityPrompts.id, promptId),
        eq(aiVisibilityPrompts.configId, configId),
        eq(aiVisibilityPrompts.isActive, false),
      ),
    )
    .returning({ id: aiVisibilityPrompts.id });
  if (!updated[0]) return { ok: false, reason: "not_found" };

  const repaired = await repairActivePromptCap(configId, promptId, "activate");
  if (repaired === "cap") return { ok: false, reason: "cap" };
  return { ok: true };
}

async function removePrompt(promptId: string, configId: string) {
  const removed = await db
    .delete(aiVisibilityPrompts)
    .where(
      and(
        eq(aiVisibilityPrompts.id, promptId),
        eq(aiVisibilityPrompts.configId, configId),
      ),
    )
    .returning({ id: aiVisibilityPrompts.id });
  return removed[0]?.id ?? null;
}

async function togglePrompt(
  promptId: string,
  configId: string,
  isActive: boolean,
) {
  const updated = await db
    .update(aiVisibilityPrompts)
    .set({ isActive })
    .where(
      and(
        eq(aiVisibilityPrompts.id, promptId),
        eq(aiVisibilityPrompts.configId, configId),
      ),
    )
    .returning({ id: aiVisibilityPrompts.id });
  return updated[0]?.id ?? null;
}

async function getPromptById(promptId: string, configId: string) {
  const rows = await db
    .select()
    .from(aiVisibilityPrompts)
    .where(
      and(
        eq(aiVisibilityPrompts.id, promptId),
        eq(aiVisibilityPrompts.configId, configId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export const AiVisibilityRepository = {
  getConfigsForProject,
  getConfigById,
  getConfigByProjectBrand,
  createConfig,
  updateConfig,
  bumpPromptSetVersion,
  getDueConfigsWithOrganization,
  claimDueConfig,
  tryCreateRun,
  getQueuedManualRuns,
  failPendingRun,
  getLatestAttemptForConfig,
  updateRun,
  updateRunIfInFlight,
  getRunById,
  getActiveRunForConfig,
  getLatestCompletedRunForConfig,
  getCompletedRunsForConfig,
  sumJevSpendSince,
  getPromptsForConfig,
  getActivePromptsForConfig,
  countActivePromptsForConfig,
  addPrompt,
  addPromptRespectingCap,
  activatePromptRespectingCap,
  removePrompt,
  togglePrompt,
  getPromptById,
};
