/* eslint-disable max-lines */
import { z } from "zod";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import { optionalMetaOutputSchema } from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { formatMcpTable, type McpTableColumn } from "@/server/mcp/table";
import {
  isBoundedInt,
  isIsoCalendarDate,
  isoCalendarDateSchema,
  projectIdSchema,
} from "@/server/mcp/schemas";
import { buildDashboardUrl } from "@/server/mcp/urls";
import { hasSelfHostedGoogleOAuthConfig } from "@/server/features/google/oauth-config";
import { isHostedServerAuthMode } from "@/server/lib/runtime-env";
import { GscService } from "@/server/features/gsc/services/GscService";
import {
  GSC_DATE_RANGES,
  GSC_DEFAULT_ROW_LIMIT,
  GSC_DIMENSIONS,
  GSC_FILTER_OPERATORS,
  GSC_GENERATIVE_AI_START_DATE,
  GSC_MAX_ROW_LIMIT,
  GSC_SEARCH_SCOPES,
  GSC_SEARCH_TYPES,
  validateSearchAnalyticsInput,
  type GscPerformanceInput,
  type GscSearchScope,
} from "@/server/features/gsc/searchAnalytics";
import {
  GscApiError,
  GscNotConnectedError,
  GscTokenError,
} from "@/server/lib/gscErrors";
import { GSC_SELF_HOSTED_SETUP_DOCS_URL } from "@/shared/gsc";

const TEXT_SUMMARY_ROWS = 15;

type GscPerfRow = {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position?: number;
};

const GSC_PERF_COLUMNS_NO_POSITION: McpTableColumn<GscPerfRow>[] = [
  { header: "key", value: (row) => row.keys?.join(" / ") ?? "(total)" },
  { header: "clicks", value: (row) => row.clicks },
  { header: "impressions", value: (row) => row.impressions },
  {
    header: "CTR",
    value: (row) => row.ctr,
    format: (value) =>
      typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "—",
  },
];

const GSC_PERF_COLUMNS: McpTableColumn<GscPerfRow>[] = [
  ...GSC_PERF_COLUMNS_NO_POSITION,
  {
    header: "position",
    value: (row) => row.position,
    format: (value) => (typeof value === "number" ? value.toFixed(1) : "—"),
  },
];

type ProjectAuthContext = {
  auth: { organizationId: string };
  baseUrl: string;
};

function connectGscUrl(baseUrl: string, projectId: string): string {
  // GSC Insights hosts the connection card AND the data the user came for,
  // so land them there rather than in settings.
  return buildDashboardUrl(baseUrl, `/p/${projectId}/search-performance`);
}

/** Self-hosted GSC requires the operator to provide a Google OAuth client and
 *  BETTER_AUTH_SECRET. Hosted mode always has both; self-hosted tools return this
 *  setup nudge before attempting a token lookup when either is missing. */
async function missingSelfHostedGoogleClientResponse(
  context: ProjectAuthContext,
  projectId: string,
) {
  const [hosted, configured] = await Promise.all([
    isHostedServerAuthMode(),
    hasSelfHostedGoogleOAuthConfig(),
  ]);
  if (hosted || configured) return null;

  return mcpResponse({
    text: `This self-hosted OpenSEO deployment is not configured for Search Console yet. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and BETTER_AUTH_SECRET, then reconnect Search Console from the project's settings page. Setup docs: ${GSC_SELF_HOSTED_SETUP_DOCS_URL}`,
    meta: buildProjectMeta(context, projectId),
    structuredContent: {
      ok: false,
      connected: false,
      reason: "gsc_oauth_not_configured",
      setupDocsUrl: GSC_SELF_HOSTED_SETUP_DOCS_URL,
    },
  });
}

function invalidRequest(
  meta: ReturnType<typeof buildProjectMeta>,
  message: string,
  extra?: { scope?: GscSearchScope; availability?: "unavailable" },
) {
  return mcpResponse({
    text: message,
    meta,
    structuredContent: { ok: false, reason: "invalid_request", ...extra },
  });
}

// One thousand rows per page. A million is 1,000 pages, past any real query.
const GSC_MAX_START_ROW = 1_000_000;

function describeGscStatus(status: number): string {
  if (status === 401 || status === 403) {
    return "Search Console denied access to this property (no verified permission, or the connection was revoked).";
  }
  if (status === 429) {
    return "Search Console rate limit reached. Retry shortly.";
  }
  if (status === 404) {
    return "Search Console property not found. It may have been removed in Search Console.";
  }
  if (status === 0) {
    return "Search Console did not respond in time. Retry shortly.";
  }
  if (status >= 400 && status < 500) {
    return "Search Console rejected the request. Check the date range, filters, or URLs.";
  }
  return "Search Console reporting is temporarily unavailable.";
}

function describeGscError(error: unknown): string {
  if (error instanceof GscNotConnectedError) {
    return "Search Console is not connected for this project.";
  }
  if (error instanceof GscTokenError) {
    return "The Search Console connection has expired or was revoked. Reconnect it to continue.";
  }
  if (error instanceof GscApiError) return describeGscStatus(error.status);
  return "Search Console request failed.";
}

function searchConsoleNeedsReconnect(error: unknown): boolean {
  if (error instanceof GscTokenError) return true;
  return (
    error instanceof GscApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

function searchConsoleFollowUp(error: unknown, connectUrl: string): string {
  if (error instanceof GscNotConnectedError) {
    return ` Connect it here: ${connectUrl}`;
  }
  if (searchConsoleNeedsReconnect(error)) {
    return ` (reconnect at ${connectUrl})`;
  }
  return "";
}

function searchConsoleFailure(
  error: unknown,
  meta: ReturnType<typeof buildProjectMeta>,
  connectUrl: string,
  extra?: { scope?: GscSearchScope; availability?: "unavailable" },
) {
  console.error("mcp.search_console:", error);
  return mcpResponse({
    text: `${describeGscError(error)}${searchConsoleFollowUp(error, connectUrl)}`,
    meta,
    structuredContent: {
      ok: false,
      reason:
        error instanceof GscNotConnectedError ? "not_connected" : "api_error",
      connectUrl,
      ...extra,
    },
  });
}

const GSC_API_ERROR_STATUS = /^Search Console API error \((\d{3})\b/;

const KNOWN_GSC_MESSAGES = new Set<string>([
  "Search Console is not connected for this project.",
  "Search Console is not connected for this project",
  "The Search Console connection has expired or was revoked. Reconnect it to continue.",
  describeGscStatus(401),
  describeGscStatus(429),
  describeGscStatus(404),
  describeGscStatus(0),
  describeGscStatus(400),
  describeGscStatus(500),
  "Search Console request failed.",
  "Inspection failed",
  "URL inspection failed.",
]);

function sanitizeInspectionError(error: string): string {
  const statusText = GSC_API_ERROR_STATUS.exec(error)?.[1];
  if (statusText !== undefined) return describeGscStatus(Number(statusText));
  if (KNOWN_GSC_MESSAGES.has(error)) return error;
  return "URL inspection failed.";
}

// ---------------------------------------------------------------------------
// get_search_console_performance
// ---------------------------------------------------------------------------

const filterSchema = z.object({
  dimension: z.enum(GSC_DIMENSIONS),
  operator: z.enum(GSC_FILTER_OPERATORS).default("equals"),
  expression: z.string().min(1),
});

const perfInputSchema = {
  discoveryOnly: z
    .boolean()
    .optional()
    .describe(
      "List only the exact connected property from the saved Google grant, without a performance query.",
    ),
  projectId: projectIdSchema,
  dimensions: z
    .array(z.enum(GSC_DIMENSIONS))
    .min(0)
    .max(4)
    .optional()
    .describe(
      "Group rows by these dimensions. Default ['query'] for ordinary/overall web queries. Pass [] (or omit with scope 'generativeAi') for exact ungrouped property-level totals. Use ['page'] for top pages, ['query','page'] for query-page mapping (overall only), ['date'] for a time series.",
    ),
  dateRange: z
    .enum(GSC_DATE_RANGES)
    .optional()
    .describe(
      "Convenience window (default last_28_days). End is set ~3 days back for GSC data lag. Ignored if startDate+endDate are given. Max lookback is 16 months.",
    ),
  startDate: isoCalendarDateSchema
    .optional()
    .describe("Explicit start (YYYY-MM-DD, Pacific Time). Use with endDate."),
  endDate: isoCalendarDateSchema
    .optional()
    .describe("Explicit end (YYYY-MM-DD, Pacific Time). Use with startDate."),
  filters: z
    .array(filterSchema)
    .max(5)
    .optional()
    .describe(
      "AND-combined filters. To get the queries for one page: [{dimension:'page',operator:'equals',expression:'https://example.com/post'}] with dimensions ['query'].",
    ),
  rowLimit: z
    .number()
    .int()
    .min(1)
    .max(GSC_MAX_ROW_LIMIT)
    .optional()
    .describe(
      "Rows per call (default 1000, max 1000). GSC sorts by clicks desc and can't filter by position — filter 'striking distance' positions client-side, and paginate with startRow when hasMore is true.",
    ),
  startRow: z
    .number()
    .int()
    .min(0)
    .max(GSC_MAX_START_ROW)
    .optional()
    .describe("Pagination offset (0 to 1000000)."),
  type: z
    .enum(GSC_SEARCH_TYPES)
    .optional()
    .describe(
      "Search type (default web). webMultimodal covers visual/image searches and cannot group or filter by query.",
    ),
  scope: z
    .enum(GSC_SEARCH_SCOPES)
    .optional()
    .describe(
      `Performance scope: 'overall' (default, includes generative AI) or 'generativeAi' (AI Overviews, AI Mode in Search, or Discover AI features only). Supported for type 'web', 'webMultimodal', or 'discover' on dates >= ${GSC_GENERATIVE_AI_START_DATE}. Omits position; rejects query/searchAppearance (and device on discover). Omit dimensions or pass [] for exact property-level totals.`,
    ),
  dataState: z
    .enum(["all", "final"])
    .optional()
    .describe("'all' (default) includes fresh/incomplete recent data."),
} as const;

type PerfArgs = z.infer<z.ZodObject<typeof perfInputSchema>>;

function formatPerformanceSuccess(
  result: Awaited<ReturnType<typeof GscService.getPerformance>>,
  meta: ReturnType<typeof buildProjectMeta>,
) {
  const appliedScope: GscSearchScope = result.request.scope ?? "overall";
  const isGenerativeAi = appliedScope === "generativeAi";
  const dimensions = result.request.dimensions ?? [];
  // rowLimit is clamped to the agent cap in buildSearchAnalyticsRequest, so
  // result.rows is already <= the cap — every count below reflects what we return.
  // For generativeAi, omit position completely even if an upstream/mock row carried one.
  const rows: GscPerfRow[] = isGenerativeAi
    ? result.rows.map(({ position: _position, ...rest }) => rest)
    : result.rows;
  const requestedLimit = result.request.rowLimit ?? GSC_DEFAULT_ROW_LIMIT;
  const hasMore = dimensions.length > 0 && rows.length >= requestedLimit;
  const nextStartRow = (result.request.startRow ?? 0) + rows.length;
  const isEmptyLaterPage =
    (result.request.startRow ?? 0) > 0 && rows.length === 0;
  const availability: "available" | "unavailable" =
    isGenerativeAi && rows.length === 0 && !isEmptyLaterPage
      ? "unavailable"
      : "available";
  const hasFilters = (result.request.dimensionFilterGroups?.length ?? 0) > 0;
  const dimLabel =
    dimensions.length > 0
      ? dimensions.join("+")
      : hasFilters
        ? "filtered-total"
        : "property-total";
  const scopeText = isGenerativeAi ? " · generativeAi" : "";
  const columns = isGenerativeAi
    ? GSC_PERF_COLUMNS_NO_POSITION
    : GSC_PERF_COLUMNS;

  const header =
    `${result.siteUrl}${scopeText} · ${dimLabel} · ${result.request.startDate}→${result.request.endDate} · ` +
    `${rows.length} row${rows.length === 1 ? "" : "s"}${hasMore ? " (more available — paginate with startRow)" : ""}`;
  const emptyText = isEmptyLaterPage
    ? `${header}\nNo further rows at this startRow offset.`
    : isGenerativeAi
      ? `${header}\nNo generativeAi rows returned by Search Console (unavailable or no reported generative AI metrics for this scope/window — not coerced to 0).`
      : `${header}\nNo rows for this query/date range.`;
  const text =
    rows.length > 0 ? `${header}\n${formatMcpTable(rows, columns)}` : emptyText;

  return mcpResponse({
    text,
    meta,
    structuredContent: {
      ok: true,
      siteUrl: result.siteUrl,
      scope: appliedScope,
      type: result.request.type ?? "web",
      availability,
      startDate: result.request.startDate,
      endDate: result.request.endDate,
      dimensions,
      rowCount: rows.length,
      rows,
      hasMore,
      nextStartRow: hasMore ? nextStartRow : undefined,
    },
  });
}

export const getSearchConsolePerformanceTool = {
  name: "get_search_console_performance",
  config: {
    title: "Get Google Search Console performance",
    description:
      "Query the connected Search Console property's Search Analytics: clicks, impressions, CTR, and average position by query/page/country/device/date (or exact property-level totals when dimensions is []). Optional scope 'generativeAi' queries AI Overviews, AI Mode, and Discover generative AI metrics (type web/webMultimodal/discover, dates >= 2026-05-18, omits position, rejects query/searchAppearance). First-party data — ctr is a 0-1 fraction; position is a 1-based average (omitted for discover, googleNews, and generativeAi); dates are Pacific Time; the last ~3 days may be incomplete. Read-only; uses no credits.",
    inputSchema: perfInputSchema,
    outputSchema: {
      ok: z.boolean(),
      reason: z.string().optional(),
      connectUrl: z.string().optional(),
      setupDocsUrl: z.string().optional(),
      permissionLevel: z.string().optional(),
      platformProperty: z
        .object({
          platform: z.string().optional(),
          handle: z.string().optional(),
        })
        .optional(),
      siteUrl: z.string().optional(),
      scope: z.enum(GSC_SEARCH_SCOPES).optional(),
      type: z.enum(GSC_SEARCH_TYPES).optional(),
      availability: z.enum(["available", "unavailable"]).optional(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
      dimensions: z.array(z.string()).optional(),
      rowCount: z.number().optional(),
      rows: z
        .array(
          z
            .object({
              keys: z.array(z.string()).optional(),
              clicks: z.number(),
              impressions: z.number(),
              ctr: z.number(),
              position: z.number().optional(),
            })
            .passthrough(),
        )
        .optional(),
      hasMore: z.boolean().optional(),
      nextStartRow: z.number().optional(),
      ...optionalMetaOutputSchema,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: PerfArgs, context) => {
    const blocked = await missingSelfHostedGoogleClientResponse(
      context,
      args.projectId,
    );
    if (blocked) return blocked;

    const connectUrl = connectGscUrl(context.baseUrl, args.projectId);
    const meta = buildProjectMeta(
      context,
      args.projectId,
      `/p/${args.projectId}/settings/integrations`,
    );
    const requestedScope: GscSearchScope = args.scope ?? "overall";
    const aiErrorExtra =
      requestedScope === "generativeAi"
        ? {
            scope: "generativeAi" as const,
            availability: "unavailable" as const,
          }
        : undefined;

    // A half-specified explicit range would silently fall back to a default window.
    if (Boolean(args.startDate) !== Boolean(args.endDate)) {
      return invalidRequest(
        meta,
        "Provide both startDate and endDate, or neither (use dateRange instead).",
        aiErrorExtra,
      );
    }
    if (
      (args.startDate !== undefined && !isIsoCalendarDate(args.startDate)) ||
      (args.endDate !== undefined && !isIsoCalendarDate(args.endDate)) ||
      (args.startDate !== undefined &&
        args.endDate !== undefined &&
        args.startDate > args.endDate)
    ) {
      return invalidRequest(
        meta,
        "startDate and endDate must be real YYYY-MM-DD dates, with startDate on or before endDate.",
        aiErrorExtra,
      );
    }
    if (
      args.startRow !== undefined &&
      !isBoundedInt(args.startRow, 0, GSC_MAX_START_ROW)
    ) {
      return invalidRequest(
        meta,
        `startRow must be an integer from 0 to ${GSC_MAX_START_ROW}.`,
        aiErrorExtra,
      );
    }
    const validationError = validateSearchAnalyticsInput(args);
    if (validationError) {
      return invalidRequest(meta, validationError, aiErrorExtra);
    }

    try {
      if (args.discoveryOnly) {
        const site = await GscService.discoverConnectedSite(args.projectId);
        if (!site)
          return invalidRequest(
            meta,
            "Connected property has no unique match in sites.list.",
          );
        const { siteUrl, permissionLevel, platformProperty } = site;
        const ok = ["siteOwner", "siteFullUser", "siteRestrictedUser"].includes(
          permissionLevel,
        );
        return mcpResponse({
          text: JSON.stringify({ siteUrl, permissionLevel, platformProperty }),
          meta,
          structuredContent: {
            ok,
            siteUrl,
            permissionLevel,
            platformProperty,
            ...(!ok && { reason: "unverified_permission" }),
          },
        });
      }
      const result = await GscService.getPerformance(
        args satisfies GscPerformanceInput,
      );
      if (
        requestedScope === "generativeAi" &&
        result.request.scope !== "generativeAi"
      ) {
        return searchConsoleFailure(
          new Error("Requested generativeAi scope was not applied."),
          meta,
          connectUrl,
          aiErrorExtra,
        );
      }
      return formatPerformanceSuccess(result, meta);
    } catch (error) {
      if (
        requestedScope === "generativeAi" &&
        error instanceof GscApiError &&
        error.status === 400
      ) {
        return invalidRequest(
          meta,
          `Google rejected this generativeAi request. Generative AI performance supports type 'web', 'webMultimodal', or 'discover' on dates >= ${GSC_GENERATIVE_AI_START_DATE}, using property-level totals or page/country/device (Search only)/date without query, searchAppearance, or position.`,
          aiErrorExtra,
        );
      }
      return searchConsoleFailure(error, meta, connectUrl, aiErrorExtra);
    }
  }),
};

// ---------------------------------------------------------------------------
// inspect_urls
// ---------------------------------------------------------------------------

const inspectInputSchema = {
  projectId: projectIdSchema,
  urls: z
    .array(z.string().url())
    .min(1)
    .max(10)
    .describe(
      "1–10 absolute URLs to inspect. Each must belong to the connected property.",
    ),
  languageCode: z
    .string()
    .optional()
    .describe("BCP-47 language for the inspection result (e.g. 'en-US')."),
} as const;

type InspectArgs = z.infer<z.ZodObject<typeof inspectInputSchema>>;

export const inspectUrlsTool = {
  name: "inspect_urls",
  config: {
    title: "Inspect URLs in Google Search Console",
    description:
      "Run Google Search Console's URL Inspection on up to 10 URLs of the connected property: index/coverage state, last crawl time, Google-selected vs declared canonical, and mobile/rich-results verdicts. Use it to answer 'is this page indexed? why not?'. Per-URL failures are reported inline. Read-only; uses no credits.",
    inputSchema: inspectInputSchema,
    outputSchema: {
      ok: z.boolean(),
      reason: z.string().optional(),
      connectUrl: z.string().optional(),
      setupDocsUrl: z.string().optional(),
      siteUrl: z.string().optional(),
      results: z
        .array(
          z
            .object({
              url: z.string(),
              result: z.unknown().nullable().optional(),
              error: z.string().optional(),
            })
            .passthrough(),
        )
        .optional(),
      ...optionalMetaOutputSchema,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: InspectArgs, context) => {
    const blocked = await missingSelfHostedGoogleClientResponse(
      context,
      args.projectId,
    );
    if (blocked) return blocked;

    const connectUrl = connectGscUrl(context.baseUrl, args.projectId);
    const meta = buildProjectMeta(
      context,
      args.projectId,
      `/p/${args.projectId}/settings/integrations`,
    );

    try {
      const { siteUrl, results } = await GscService.inspectUrls({
        projectId: args.projectId,
        urls: args.urls,
        languageCode: args.languageCode,
      });

      const safeResults = results.map((row) =>
        typeof row.error === "string"
          ? { ...row, error: sanitizeInspectionError(row.error) }
          : row,
      );
      const summaryLines = safeResults.slice(0, TEXT_SUMMARY_ROWS).map((r) => {
        if (r.error) return `  ${r.url} — error: ${r.error}`;
        const index = r.result?.indexStatusResult;
        const verdict = index?.verdict ?? "UNKNOWN";
        const coverage = index?.coverageState ?? "—";
        const canonical = index?.googleCanonical
          ? `, google-canonical ${index.googleCanonical}`
          : "";
        return `  ${r.url} — ${verdict}: ${coverage}${canonical}`;
      });
      const text =
        `${siteUrl} · inspected ${safeResults.length} URL${safeResults.length === 1 ? "" : "s"}\n` +
        summaryLines.join("\n");

      return mcpResponse({
        text,
        meta,
        structuredContent: { ok: true, siteUrl, results: safeResults },
      });
    } catch (error) {
      return searchConsoleFailure(error, meta, connectUrl);
    }
  }),
};
