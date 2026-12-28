import { AppError } from "@/server/lib/errors";
import type { GscSearchAnalyticsRequest } from "@/server/lib/gscClient";
import {
  GSC_GENERATIVE_AI_START_DATE,
  GSC_SEARCH_SCOPES,
  type GscSearchScope,
} from "@/shared/gsc";

export { GSC_GENERATIVE_AI_START_DATE, GSC_SEARCH_SCOPES, type GscSearchScope };

// Shared option sets — also drive the MCP tool Zod schemas so the two stay in sync.
export const GSC_DIMENSIONS = [
  "query",
  "page",
  "country",
  "device",
  "date",
  "searchAppearance",
] as const;
export const GSC_FILTER_OPERATORS = [
  "equals",
  "notEquals",
  "contains",
  "notContains",
] as const;
export const GSC_SEARCH_TYPES = [
  "web",
  "webMultimodal",
  "image",
  "video",
  "news",
  "googleNews",
  "discover",
] as const;
/** Search types that support `scope: "generativeAi"` in Search Analytics. */
const GSC_GENERATIVE_AI_TYPES = ["web", "webMultimodal", "discover"] as const;
const GSC_GENERATIVE_AI_UNSUPPORTED_DIMENSIONS = new Set<string>([
  "query",
  "searchAppearance",
]);
export const GSC_DATE_RANGES = [
  "last_7_days",
  "last_28_days",
  "last_3_months",
  "last_6_months",
  "last_12_months",
  "last_16_months",
] as const;

export const GSC_DEFAULT_ROW_LIMIT = 1000;
// v1 caps rows-per-call at 1000 to protect the MCP context window. The GSC API
// supports up to 25000, but we keep fetched == returned so counts stay honest;
// the agent paginates with `startRow` for more.
export const GSC_MAX_ROW_LIMIT = 1000;
// GSC data trails by ~2-3 days; default the end of convenience ranges before it.
const GSC_DATA_LAG_DAYS = 3;

export type GscDimension = (typeof GSC_DIMENSIONS)[number];
type GscFilterOperator = (typeof GSC_FILTER_OPERATORS)[number];
export type GscSearchType = (typeof GSC_SEARCH_TYPES)[number];
export type GscDateRange = (typeof GSC_DATE_RANGES)[number];

export type GscPerformanceFilter = {
  dimension: GscDimension;
  operator: GscFilterOperator;
  expression: string;
};

export type GscPerformanceInput = {
  projectId: string;
  dimensions?: GscDimension[];
  dateRange?: GscDateRange;
  startDate?: string;
  endDate?: string;
  filters?: GscPerformanceFilter[];
  rowLimit?: number;
  startRow?: number;
  type?: GscSearchType;
  scope?: GscSearchScope;
  dataState?: "all" | "final";
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// Subtract calendar months in UTC, clamping the day to the target month's length.
function subtractUtcMonths(date: Date, months: number): Date {
  const day = date.getUTCDate();
  const d = new Date(date);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const daysInTargetMonth = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
  ).getUTCDate();
  d.setUTCDate(Math.min(day, daysInTargetMonth));
  return d;
}

function subtractRange(end: Date, range: GscDateRange): Date {
  const d = new Date(end);
  switch (range) {
    case "last_7_days":
      d.setUTCDate(d.getUTCDate() - 7);
      break;
    case "last_28_days":
      d.setUTCDate(d.getUTCDate() - 28);
      break;
    case "last_3_months":
      return subtractUtcMonths(d, 3);
    case "last_6_months":
      return subtractUtcMonths(d, 6);
    case "last_12_months":
      return subtractUtcMonths(d, 12);
    case "last_16_months":
      return subtractUtcMonths(d, 16);
  }
  return d;
}

function sixteenMonthFloor(today: Date): string {
  return formatDate(subtractUtcMonths(today, 16));
}

/** Resolve a convenience `dateRange` or explicit start/end into GSC dates.
 *  `today` is injectable for deterministic tests. */
export function resolveDateRange(
  input: Pick<GscPerformanceInput, "dateRange" | "startDate" | "endDate">,
  today: Date = new Date(),
): { startDate: string; endDate: string } {
  const floor = sixteenMonthFloor(today);

  if (input.startDate && input.endDate) {
    // Clamp the start to GSC's 16-month lower bound.
    const startDate = input.startDate < floor ? floor : input.startDate;
    return { startDate, endDate: input.endDate };
  }

  const end = new Date(today);
  end.setUTCDate(end.getUTCDate() - GSC_DATA_LAG_DAYS);
  const start = subtractRange(end, input.dateRange ?? "last_28_days");
  const startDate = formatDate(start);
  return {
    startDate: startDate < floor ? floor : startDate,
    endDate: formatDate(end),
  };
}

/** Validate Search Analytics input rules before dispatching to Google. */
export function validateSearchAnalyticsInput(
  input: Pick<
    GscPerformanceInput,
    | "dimensions"
    | "filters"
    | "type"
    | "scope"
    | "dateRange"
    | "startDate"
    | "endDate"
  >,
  today: Date = new Date(),
): string | null {
  if (
    input.dimensions &&
    new Set(input.dimensions).size !== input.dimensions.length
  ) {
    return "Duplicate dimensions are not allowed in Search Analytics queries.";
  }
  // GSC rejects searchAppearance combined with any other dimension.
  if (
    input.dimensions &&
    input.dimensions.includes("searchAppearance") &&
    input.dimensions.length > 1
  ) {
    return "searchAppearance must be the only dimension when used.";
  }
  // A half-specified explicit range would silently fall back to a default window.
  if (Boolean(input.startDate) !== Boolean(input.endDate)) {
    return "Provide both startDate and endDate, or neither (use dateRange instead).";
  }

  const type = input.type ?? "web";
  if (
    type === "webMultimodal" &&
    (input.dimensions?.includes("query") ||
      input.filters?.some((filter) => filter.dimension === "query"))
  ) {
    return "type 'webMultimodal' does not support the query dimension or filter.";
  }

  if (input.scope === "generativeAi") {
    if (!GSC_GENERATIVE_AI_TYPES.some((allowed) => allowed === type)) {
      return "scope 'generativeAi' is only supported when type is 'web', 'webMultimodal', or 'discover'.";
    }
    if (
      input.dimensions?.some((dimension) =>
        GSC_GENERATIVE_AI_UNSUPPORTED_DIMENSIONS.has(dimension),
      ) ||
      input.filters?.some((filter) =>
        GSC_GENERATIVE_AI_UNSUPPORTED_DIMENSIONS.has(filter.dimension),
      )
    ) {
      return "scope 'generativeAi' does not support query or searchAppearance dimensions or filters. Use property-level totals (dimensions omitted or []) or group/filter by page, country, device (Search only), or date.";
    }
    if (
      type === "discover" &&
      (input.dimensions?.includes("device") ||
        input.filters?.some((filter) => filter.dimension === "device"))
    ) {
      return "Discover does not support the device dimension or filter.";
    }
    if (
      (input.startDate !== undefined &&
        input.startDate < GSC_GENERATIVE_AI_START_DATE) ||
      (input.endDate !== undefined &&
        input.endDate < GSC_GENERATIVE_AI_START_DATE)
    ) {
      return `scope 'generativeAi' data starts on ${GSC_GENERATIVE_AI_START_DATE}. Choose a date range on or after ${GSC_GENERATIVE_AI_START_DATE}.`;
    }
    const resolved = resolveDateRange(input, today);
    if (
      resolved.startDate < GSC_GENERATIVE_AI_START_DATE ||
      resolved.endDate < GSC_GENERATIVE_AI_START_DATE
    ) {
      return `scope 'generativeAi' data starts on ${GSC_GENERATIVE_AI_START_DATE}. Choose a date range on or after ${GSC_GENERATIVE_AI_START_DATE}.`;
    }
  }

  return null;
}

/** Build the GSC `searchAnalytics.query` body from validated tool input.
 *  Critically, flat `filters` are wrapped into `dimensionFilterGroups` — GSC
 *  silently ignores a top-level `filters` field. */
export function buildSearchAnalyticsRequest(
  input: GscPerformanceInput,
  today: Date = new Date(),
): GscSearchAnalyticsRequest {
  const validationError = validateSearchAnalyticsInput(input, today);
  if (validationError) {
    throw new AppError("VALIDATION_ERROR", validationError);
  }

  const { startDate, endDate } = resolveDateRange(input, today);
  const type = input.type ?? "web";
  const isGenerativeAi = input.scope === "generativeAi";

  // Keep omitted-scope ordinary requests identical to prior behavior (default
  // `dimensions: ["query"]`). For `scope: "generativeAi"` (and explicit
  // `dimensions: []` or `webMultimodal` without dimensions), omit `dimensions`
  // so Google returns exact ungrouped property-level totals rather than summed
  // page rows.
  let dimensions: string[] | undefined;
  if (input.dimensions !== undefined) {
    dimensions = input.dimensions.length > 0 ? input.dimensions : undefined;
  } else if (!isGenerativeAi && type !== "webMultimodal") {
    dimensions = ["query"];
  }

  const request: GscSearchAnalyticsRequest = {
    startDate,
    endDate,
    ...(dimensions ? { dimensions } : {}),
    rowLimit: clamp(
      input.rowLimit ?? GSC_DEFAULT_ROW_LIMIT,
      1,
      GSC_MAX_ROW_LIMIT,
    ),
    type,
    ...(isGenerativeAi ? { scope: "generativeAi" as const } : {}),
    dataState: input.dataState ?? "all",
  };
  if (input.startRow && input.startRow > 0) {
    request.startRow = input.startRow;
  }
  if (input.filters && input.filters.length > 0) {
    request.dimensionFilterGroups = [
      { groupType: "and", filters: input.filters },
    ];
  }
  return request;
}
