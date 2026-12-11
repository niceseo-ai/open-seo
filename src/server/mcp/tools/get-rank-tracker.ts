import { fetchExternalAgencyMetrics } from "./externalAgencyMetrics";
import { parseExternalRankObservations } from "./externalRankObservations";
import { z } from "zod";
import { RankTrackingService } from "@/server/features/rank-tracking/services/RankTrackingService";
import { mcpResponse } from "@/server/mcp/formatters";
import { buildProjectMeta } from "@/server/mcp/context";
import {
  looseObjectOutputSchema,
  optionalMetaOutputSchema,
} from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import {
  formatMcpTable,
  readPath,
  type McpTableColumn,
} from "@/server/mcp/table";
import { projectIdSchema } from "@/server/mcp/schemas";

const RANK_RESULT_COLUMNS: McpTableColumn<unknown>[] = [
  { header: "keyword", value: (row) => readPath(row, "keyword") },
  { header: "desktop", value: (row) => readPath(row, "desktop", "position") },
  {
    header: "prev (desktop)",
    value: (row) => readPath(row, "desktop", "previousPosition"),
  },
  { header: "mobile", value: (row) => readPath(row, "mobile", "position") },
  {
    header: "prev (mobile)",
    value: (row) => readPath(row, "mobile", "previousPosition"),
  },
];

const inputSchema = {
  projectId: projectIdSchema,
  trackerId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Rank tracker config ID. If omitted, lists all rank trackers in the project.",
    ),
} as const;

type Args = z.infer<z.ZodObject<typeof inputSchema>>;

export const getRankTrackerTool = {
  name: "get_rank_tracker",
  config: {
    title: "Get rank tracker",
    description:
      "Read-only access to rank tracker configs and their latest results. With `trackerId`, returns config + latest snapshot per keyword, including `trackingKeywordId` for removals. Without it, lists all trackers in the project. Uses no credits. Use create_rank_tracker when no tracker exists; then use add_rank_tracking_keywords, remove_rank_tracking_keywords, estimate_rank_tracker_cost, or run_rank_tracker to manage it. `lastCheckedAt` shows native position freshness. Each row's `desktop`/`mobile` carries the `runId` and `checkedAt` of the snapshot shown (null when never checked); compare them with `results.run` (`id`, `status`, `completedAt`, `isSubsetRun`) to reject partial or older rows. Includes separate stored Hermes observations from the agency feed; unknown collector method/device/depth cannot support rank-change comparisons.",
    inputSchema,
    outputSchema: z
      .object({
        configs: z.array(looseObjectOutputSchema).optional(),
        config: looseObjectOutputSchema.optional(),
        results: z
          .object({
            rows: z.array(looseObjectOutputSchema),
            run: z
              .object({
                id: z.string(),
                lastCheckedAt: z.string().nullable(),
                status: z.enum(["pending", "running", "completed", "failed"]),
                errorMessage: z.string().nullable(),
                completedAt: z.string().nullable(),
                isSubsetRun: z.boolean(),
              })
              .nullable(),
          })
          .passthrough()
          .optional(),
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
    const feed = await fetchExternalAgencyMetrics(context.project.domain);
    const externalObservations = parseExternalRankObservations(
      feed.rank,
      new Date(),
    );
    const externalText = `Hermes observations: ${externalObservations.status}; measured ${externalObservations.updatedAt ?? "unknown"}; ${externalObservations.rows.length} keyword/country rows. ${feed.error ?? externalObservations.note}`;
    if (!args.trackerId) {
      const configs = await RankTrackingService.getConfigs(args.projectId);
      const text =
        configs.length === 0
          ? "No rank trackers configured for this project."
          : `Rank trackers (${configs.length}):\n` +
            configs
              .map(
                (c) =>
                  `- ${c.id}  ${c.domain}  loc:${c.locationCode}  schedule:${c.scheduleInterval}`,
              )
              .join("\n");
      return mcpResponse({
        text: text + "\n\n" + externalText,
        meta: buildProjectMeta(
          context,
          args.projectId,
          `/p/${args.projectId}/rank-tracking`,
        ),
        structuredContent: { configs, externalObservations },
      });
    }

    const { config, results } = await RankTrackingService.getTracker(
      args.trackerId,
      args.projectId,
    );
    const text = [
      `Tracker ${config.id} (${config.domain}):`,
      `Schedule: ${config.scheduleInterval}, devices: ${config.devices}, depth: ${config.serpDepth}`,
      `Latest run: ${results.run?.lastCheckedAt ?? "never"}`,
      results.run?.status === "failed"
        ? `Latest run failed: ${results.run.errorMessage ?? "Unknown error"}`
        : null,
      `Keywords (${results.rows.length}):`,
      results.rows.length === 0
        ? "No keywords tracked yet."
        : formatMcpTable(results.rows, RANK_RESULT_COLUMNS),
    ]
      .filter((line): line is string => line !== null)
      .join("\n");
    return mcpResponse({
      text: text + "\n\n" + externalText,
      meta: buildProjectMeta(
        context,
        args.projectId,
        `/p/${args.projectId}/rank-tracking/${args.trackerId}`,
      ),
      structuredContent: { config, results, externalObservations },
    });
  }),
};
