import { AiVisibilityRepository } from "@/server/features/ai-visibility/repositories/AiVisibilityRepository";
import { AppError } from "@/server/lib/errors";
import {
  computeEngineCoverage,
  extractPromptResults,
  type EngineCoverage,
  type PromptResults,
} from "@/server/features/ai-visibility/services/aiVisibilityPromptResults";
import {
  parseCompetitorsJson,
  parsePlatformsJson,
  promptExplorerModelsForPlatforms,
} from "@/shared/ai-visibility";
import type {
  AiVisibilityLatestResults,
  AiVisibilityRunSweep,
  AiVisibilityTrend,
  AiVisibilityTrendPoint,
} from "@/types/schemas/ai-visibility";

const SOURCE = "dataforseo_llm_mentions" as const;

function sweepFromRunDetail(
  detail: string | null | undefined,
): AiVisibilityRunSweep {
  if (!detail) return "legacy";
  try {
    const parsed: unknown = JSON.parse(detail);
    if (!parsed || typeof parsed !== "object") return "legacy";
    const sweep = (parsed as { sweep?: unknown }).sweep;
    if (sweep === "full" || sweep === "pulse") return sweep;
    return "legacy";
  } catch {
    return "legacy";
  }
}

function parsePartialMentionsFromDetail(detail: string | null): boolean {
  if (!detail) return false;
  try {
    const parsed: unknown = JSON.parse(detail);
    if (!parsed || typeof parsed !== "object") return false;
    const brandLookup = (
      parsed as { brandLookup?: { partialMentions?: boolean } }
    ).brandLookup;
    return Boolean(brandLookup?.partialMentions);
  } catch {
    return false;
  }
}

function notMeasuredLatest(): AiVisibilityLatestResults {
  return {
    measured: false,
    source: SOURCE,
    fetchedAt: null,
    config: null,
    latestRun: null,
  };
}

function diffCount(next: number | null, prev: number | null): number | null {
  return next == null || prev == null ? null : next - prev;
}

function computeDelta(
  current: Awaited<
    ReturnType<typeof AiVisibilityRepository.getCompletedRunsForConfig>
  >[number],
  previous: Awaited<
    ReturnType<typeof AiVisibilityRepository.getCompletedRunsForConfig>
  >[number],
): AiVisibilityTrendPoint["delta"] {
  if (current.promptSetVersion !== previous.promptSetVersion) {
    return null;
  }

  return {
    totalMentions: diffCount(current.totalMentions, previous.totalMentions),
    shareOfVoicePct: diffCount(
      current.shareOfVoicePct,
      previous.shareOfVoicePct,
    ),
    promptsWithBrand: diffCount(
      current.promptsWithBrand,
      previous.promptsWithBrand,
    ),
    promptsChecked: diffCount(current.promptsChecked, previous.promptsChecked),
  };
}

async function resolveConfig(projectId: string, configId?: string) {
  if (configId) {
    return AiVisibilityRepository.getConfigById({ configId, projectId });
  }
  const configs = await AiVisibilityRepository.getConfigsForProject(projectId);
  if (configs.length > 1) {
    // Never pick silently: the oldest config may track a different brand
    // (a test config, a previous business on the same project).
    throw new AppError(
      "VALIDATION_ERROR",
      `project has ${configs.length} active AI visibility configs; pass configId (brands: ${configs
        .map((c) => c.brand)
        .join(", ")})`,
    );
  }
  return configs[0] ?? null;
}

export async function getLatestResults(
  projectId: string,
  configId?: string,
): Promise<AiVisibilityLatestResults> {
  const config = await resolveConfig(projectId, configId);
  if (!config) return notMeasuredLatest();

  const [prompts, latestRun, active, attempt] = await Promise.all([
    AiVisibilityRepository.getPromptsForConfig(config.id),
    AiVisibilityRepository.getLatestCompletedRunForConfig(config.id),
    AiVisibilityRepository.getActiveRunForConfig(config.id),
    AiVisibilityRepository.getLatestAttemptForConfig(config.id),
  ]);
  const latestAttempt = attempt
    ? {
        id: attempt.id,
        status: attempt.status,
        createdAt: attempt.createdAt,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
        error:
          attempt.status === "failed"
            ? "The check did not complete. This run was not restarted automatically."
            : null,
      }
    : null;
  const activeRun = active
    ? {
        id: active.id,
        status: active.status,
        createdAt: active.createdAt,
        startedAt: active.startedAt,
        finishedAt: active.finishedAt,
        error: null,
      }
    : null;

  if (!latestRun) {
    return {
      activeRun,
      latestAttempt,
      measured: false,
      source: SOURCE,
      fetchedAt: null,
      config: {
        id: config.id,
        brand: config.brand,
        competitors: parseCompetitorsJson(config.competitors),
        platforms: parsePlatformsJson(config.platforms),
        scheduleInterval: config.scheduleInterval,
        promptSetVersion: config.promptSetVersion,
        prompts: prompts.map((row) => ({
          id: row.id,
          prompt: row.prompt,
          isActive: row.isActive,
        })),
      },
      latestRun: null,
    };
  }

  const partialMentions = parsePartialMentionsFromDetail(latestRun.detail);

  return {
    activeRun,
    latestAttempt,
    measured: true,
    source: SOURCE,
    fetchedAt: latestRun.finishedAt,
    config: {
      id: config.id,
      brand: config.brand,
      competitors: parseCompetitorsJson(config.competitors),
      platforms: parsePlatformsJson(config.platforms),
      scheduleInterval: config.scheduleInterval,
      promptSetVersion: config.promptSetVersion,
      prompts: prompts.map((row) => ({
        id: row.id,
        prompt: row.prompt,
        isActive: row.isActive,
      })),
    },
    latestRun: {
      id: latestRun.id,
      status: latestRun.status,
      finishedAt: latestRun.finishedAt,
      totalMentions: latestRun.totalMentions,
      partialMentions,
      shareOfVoicePct: latestRun.shareOfVoicePct,
      promptsWithBrand: latestRun.promptsWithBrand,
      promptsChecked: latestRun.promptsChecked,
      promptSetVersion: latestRun.promptSetVersion,
      costNote: latestRun.costNote,
      error: latestRun.error,
      sweep: sweepFromRunDetail(latestRun.detail),
    },
  };
}

export async function getTrend(
  projectId: string,
  configId?: string,
  limit = 20,
): Promise<AiVisibilityTrend> {
  const config = await resolveConfig(projectId, configId);
  if (!config) {
    return {
      measured: false,
      source: SOURCE,
      configId: null,
      promptSetVersion: null,
      runs: [],
    };
  }

  const runs = await AiVisibilityRepository.getCompletedRunsForConfig(
    config.id,
    limit,
  );
  if (runs.length === 0) {
    return {
      measured: false,
      source: SOURCE,
      configId: config.id,
      promptSetVersion: config.promptSetVersion,
      runs: [],
    };
  }

  const points: AiVisibilityTrendPoint[] = runs.map((run, index) => {
    const sweep = sweepFromRunDetail(run.detail);
    const previous = runs
      .slice(index + 1)
      .find((older) => sweepFromRunDetail(older.detail) === sweep);
    return {
      id: run.id,
      finishedAt: run.finishedAt,
      fetchedAt: run.finishedAt,
      source: SOURCE,
      promptSetVersion: run.promptSetVersion,
      totalMentions: run.totalMentions,
      partialMentions: parsePartialMentionsFromDetail(run.detail),
      shareOfVoicePct: run.shareOfVoicePct,
      promptsWithBrand: run.promptsWithBrand,
      promptsChecked: run.promptsChecked,
      sweep,
      delta: previous ? computeDelta(run, previous) : null,
    };
  });

  return {
    measured: true,
    source: SOURCE,
    configId: config.id,
    promptSetVersion: runs[0]?.promptSetVersion ?? config.promptSetVersion,
    runs: points,
  };
}

async function resolveCompletedRun(
  projectId: string,
  configId: string | undefined,
  runId: string | undefined,
) {
  if (!runId) {
    const config = await resolveConfig(projectId, configId);
    return config
      ? AiVisibilityRepository.getLatestCompletedRunForConfig(config.id)
      : null;
  }
  const run = await AiVisibilityRepository.getRunById(runId);
  // Same miss for another project's run as for no run: never confirm it exists.
  if (
    !run ||
    run.projectId !== projectId ||
    (configId && run.configId !== configId) ||
    run.status !== "completed"
  ) {
    throw new AppError("NOT_FOUND", "AI visibility run not found");
  }
  return run;
}

/**
 * Per-question results of one completed run, read from stored detail only.
 * Null when the project has no completed run yet.
 */
export async function getPromptResults(
  projectId: string,
  configId?: string,
  runId?: string,
): Promise<PromptResults | null> {
  const run = await resolveCompletedRun(projectId, configId, runId);
  if (!run) return null;
  return extractPromptResults(run.detail, {
    runId: run.id,
    completedAt: run.finishedAt,
    promptSetVersion: run.promptSetVersion,
  });
}

/**
 * Engine coverage of one completed run (the latest when runId is omitted),
 * from its stored per-question answers. No run: every expected engine failed.
 */
export async function getEngineCoverage(
  projectId: string,
  configId?: string,
  runId?: string | null,
): Promise<EngineCoverage> {
  // Null pins a response with no run, even if a check finishes during this read.
  const run =
    runId === null
      ? null
      : await resolveCompletedRun(projectId, configId, runId);
  const config = await resolveConfig(projectId, configId ?? run?.configId);
  const configEngines = config
    ? promptExplorerModelsForPlatforms(parsePlatformsJson(config.platforms))
    : [];
  if (
    !config ||
    !run ||
    !config.isActive ||
    !run.promptSetVersion ||
    run.promptSetVersion !== config.promptSetVersion ||
    run.error
  ) {
    return computeEngineCoverage(run?.detail ?? null, configEngines, []);
  }
  const active = await AiVisibilityRepository.getActivePromptsForConfig(
    config.id,
  );
  return computeEngineCoverage(
    run.detail,
    configEngines,
    run.promptsChecked === active.length ? active : [],
  );
}

/** Latest completed-run summary for agency score export. */
export async function getAgencyExportBlock(projectId: string) {
  let config: Awaited<ReturnType<typeof resolveConfig>>;
  try {
    config = await resolveConfig(projectId);
  } catch (error) {
    // Several configs (several brands) on one project: the export cannot
    // know which brand is the client's, so it reports "not measured" rather
    // than the oldest config's numbers.
    if (error instanceof AppError && error.code === "VALIDATION_ERROR") {
      return null;
    }
    throw error;
  }
  if (!config) return null;
  const runs = await AiVisibilityRepository.getCompletedRunsForConfig(
    config.id,
    8,
  );
  const chosen =
    runs.find((run) => sweepFromRunDetail(run.detail) !== "pulse") ?? runs[0];
  if (!chosen) return null;
  return {
    capturedAt: chosen.finishedAt,
    source: SOURCE,
    totalMentions: chosen.totalMentions,
    partialMentions: parsePartialMentionsFromDetail(chosen.detail),
    shareOfVoicePct: chosen.shareOfVoicePct,
    promptsWithBrand: chosen.promptsWithBrand,
    promptsChecked: chosen.promptsChecked,
    promptSetVersion: chosen.promptSetVersion,
  };
}
