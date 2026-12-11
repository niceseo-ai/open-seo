import { fetchExternalAgencyMetrics } from "./externalAgencyMetrics";
import { parseExternalAiVisibility } from "./externalAiVisibility";
import { z } from "zod";
import { formatPromptResultLines } from "@/server/features/ai-visibility/services/aiVisibilityPromptResults";
import {
  getEngineCoverage,
  getLatestResults,
  getPromptResults,
  getTrend,
} from "@/server/features/ai-visibility/services/aiVisibilityResults";
import { formatMentionsDisplay } from "@/shared/ai-visibility-mentions";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import {
  looseObjectOutputSchema,
  optionalMetaOutputSchema,
} from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { projectIdSchema } from "@/server/mcp/schemas";

const inputSchema = {
  projectId: projectIdSchema,
  configId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Tracked AI visibility config ID. If omitted, uses the first active config in the project.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum completed runs to return (default 20)."),
  includePromptResults: z
    .boolean()
    .optional()
    .describe(
      "When true, also returns promptResults: per tracked question and model, whether the answer named the brand, the citations and the answer text (cut to 1,500 characters). Default false.",
    ),
  runId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Completed run to read promptResults from. Must belong to this project (and to configId when given). Default: latest completed run. Only used with includePromptResults.",
    ),
} as const;

type Args = z.infer<z.ZodObject<typeof inputSchema>>;

function formatNullable(value: number | null | undefined): string {
  return value == null ? "not measured" : String(value);
}

export const getAiVisibilityTrendTool = {
  name: "get_ai_visibility_trend",
  config: {
    title: "Get AI visibility trend",
    description:
      "Read-only view of tracked AI visibility runs and deltas for a project. Uses stored check results only — never triggers a new run and uses no credits. Deltas appear only between consecutive completed runs with the same prompt-set version; a prompt change starts a new baseline. When nothing has been measured yet, reports not measured — never zero-filled numbers. Also reads separately labeled Hermes ChatGPT answers and Google brand-scan availability from the existing agency feed; no comparisons are inferred across these sources. `engineCoverage` lists, for the run reported on (the promptResults run when requested, else the latest completed run), which expected engines answered every question. A decided low-confidence grade counts as an answer. An undecided grade or invalid run can also put an engine in `failed`. Only a full sweep of the current prompts can be `complete`.",
    inputSchema,
    outputSchema: z
      .object({
        measured: z.boolean(),
        source: z.literal("dataforseo_llm_mentions"),
        latest: looseObjectOutputSchema.nullable(),
        trend: looseObjectOutputSchema,
        engineCoverage: z.object({
          expected: z.array(z.string()),
          succeeded: z.array(z.string()),
          failed: z.array(z.string()),
          complete: z.boolean(),
        }),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: Args, context) => {
    const [latest, trend, feed, promptResults] = await Promise.all([
      getLatestResults(args.projectId, args.configId),
      getTrend(args.projectId, args.configId, args.limit ?? 20),
      fetchExternalAgencyMetrics(context.project.domain),
      args.includePromptResults
        ? getPromptResults(args.projectId, args.configId, args.runId)
        : undefined,
    ]);
    // Same run the response reports on: the requested promptResults run, else
    // the latest completed run read above (pinned by id when one exists).
    const engineCoverage = await getEngineCoverage(
      args.projectId,
      args.configId,
      promptResults?.runId ?? latest.latestRun?.id ?? null,
    );

    const externalObservations = parseExternalAiVisibility(
      feed.ai,
      context.project.domain ?? "",
      new Date(),
    );
    const text = latest.measured
      ? [
          `Tracked AI visibility for ${latest.config?.brand ?? "project"}`,
          `Fetched at: ${latest.fetchedAt}`,
          `Total mentions: ${formatMentionsDisplay(
            latest.latestRun?.totalMentions ?? null,
            latest.latestRun?.partialMentions ?? false,
          )}`,
          `Share of voice: ${formatNullable(latest.latestRun?.shareOfVoicePct)}${latest.latestRun?.shareOfVoicePct == null ? "" : "%"}`,
          `Prompts with brand: ${formatNullable(latest.latestRun?.promptsWithBrand)} / ${formatNullable(latest.latestRun?.promptsChecked)}`,
          ...(latest.latestRun?.sweep && latest.latestRun.sweep !== "legacy"
            ? [`Sweep: ${latest.latestRun.sweep}`]
            : []),
          `Trend runs: ${trend.runs.length}`,
        ].join("\n")
      : "AI visibility: not measured yet for this project.";
    const promptResultsText =
      promptResults === undefined
        ? ""
        : "\n\n" +
          (promptResults
            ? formatPromptResultLines(promptResults)
            : ["Prompt results: not measured yet for this project."]
          ).join("\n");

    return mcpResponse({
      text:
        text +
        (latest.activeRun
          ? `\nCurrent check ${latest.activeRun.id}: ${latest.activeRun.status === "pending" ? "queued for the background worker" : "running"}.`
          : "") +
        (!latest.activeRun && latest.latestAttempt?.status === "failed"
          ? `\nLatest check ${latest.latestAttempt.id}: failed. This run was not restarted automatically.`
          : "") +
        `\n\nHermes AI observations: ${externalObservations.status}; ${externalObservations.answers.length} saved ChatGPT answers; measured ${externalObservations.measuredAt ?? "unknown"}; run ${externalObservations.runStatus ?? "unknown"}. ${feed.error ?? externalObservations.note}` +
        promptResultsText,
      meta: buildProjectMeta(
        context,
        args.projectId,
        `/p/${args.projectId}/ai-visibility`,
      ),
      structuredContent: {
        measured: latest.measured,
        source: "dataforseo_llm_mentions" as const,
        latest,
        trend,
        engineCoverage,
        externalObservations,
        // Key only present on request so the default output stays unchanged.
        ...(promptResults === undefined ? {} : { promptResults }),
      },
    });
  }),
};
