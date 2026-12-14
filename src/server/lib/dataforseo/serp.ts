/* eslint-disable max-lines -- rank-check parsing stays in this DataForSEO module */
import { z } from "zod";
import {
  SerpGoogleLocalFinderLiveAdvancedRequestInfo,
  SerpGoogleMapsLiveAdvancedRequestInfo,
  SerpGoogleOrganicLiveAdvancedRequestInfo,
  SerpGoogleOrganicTaskPostRequestInfo,
} from "dataforseo-client";
import { serpApi } from "@/server/lib/dataforseo/core";
import { MAX_TASKS_PER_POST } from "@/server/lib/dataforseo/shared";
import {
  assertOk,
  buildTaskBilling,
  DataforseoChargedTaskError,
  isNoResultsTask,
  isTaskInProgress,
  parseTaskItems,
  type DataforseoApiResponse,
} from "@/server/lib/dataforseo/envelope";
import { AppError } from "@/server/lib/errors";

/** DataForSEO bills SERPs in pages of 10; depth outside 10-100 is rejected. */
function clampSerpDepth(depth: number): number {
  return Math.min(100, Math.max(10, depth));
}

// Rank checks deliberately do NOT send stop_crawl_on_match / find_targets_in.
// Since Dec 1, 2026 DataForSEO rejects stop_crawl_on_match for Google organic
// with 40501 "Invalid Field", which failed every rank check task. The full
// crawl costs a little more for page-1 rankings but is correct:
// buildRankCheckResult still matches strictly on item.type === "organic", so a
// sitelink or PAA mention can never be recorded as the ranking.
//
// Leaving the fields unset is not enough: dataforseo-client@2.0.19's toJSON()
// always writes "stop_crawl_on_match": null. This strips both keys from the
// wire body of every Google organic request.
function omitUnsupportedGoogleSerpFields<
  T extends
    | SerpGoogleOrganicLiveAdvancedRequestInfo
    | SerpGoogleOrganicTaskPostRequestInfo,
>(req: T): T {
  const toJSON = req.toJSON.bind(req);
  req.toJSON = () => {
    // toJSON(data) fills the object it is given; its own return is untyped.
    const out: Record<string, unknown> = {};
    toJSON(out);
    delete out.stop_crawl_on_match;
    delete out.find_targets_in;
    return out;
  };
  return req;
}

// Kept as a hand-written schema: the SDK's BaseSerpApiElementItem type omits
// etv / estimated_paid_traffic_cost / backlinks_info / rank_changes, which we
// rely on. The fields survive deserialization (the SDK copies unknown keys), so
// validating here is both our type-safety guard and how we read those fields.
const serpSnapshotItemSchema = z
  .object({
    type: z.string(),
    rank_group: z.number().nullable().optional(),
    rank_absolute: z.number().nullable().optional(),
    domain: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    url: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    breadcrumb: z.string().nullable().optional(),
    etv: z.number().nullable().optional(),
    estimated_paid_traffic_cost: z.number().nullable().optional(),
    backlinks_info: z
      .object({
        referring_domains: z.number().nullable().optional(),
        backlinks: z.number().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    rank_changes: z
      .object({
        previous_rank_absolute: z.number().nullable().optional(),
        is_new: z.boolean().nullable().optional(),
        is_up: z.boolean().nullable().optional(),
        is_down: z.boolean().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export type SerpLiveItem = z.infer<typeof serpSnapshotItemSchema>;

export async function fetchLiveSerp(input: {
  keyword: string;
  locationCode: number;
  languageCode: string;
}): Promise<DataforseoApiResponse<SerpLiveItem[]>> {
  const response = await serpApi().googleOrganicLiveAdvanced([
    omitUnsupportedGoogleSerpFields(
      new SerpGoogleOrganicLiveAdvancedRequestInfo({
        keyword: input.keyword,
        location_code: input.locationCode,
        language_code: input.languageCode,
        device: "desktop",
        os: "windows",
        depth: 100,
      }),
    ),
  ]);
  const task = assertOk(response);
  return {
    data: parseTaskItems(
      "google-organic-live-advanced",
      task,
      serpSnapshotItemSchema,
    ),
    billing: buildTaskBilling(task),
  };
}

export interface RankCheckResult {
  keywordId: string;
  keyword: string;
  position: number | null;
  url: string | null;
  serpFeatures: string[];
}

function normalizedHost(value: string): string {
  return value.toLowerCase().replace(/^www\./, "");
}

function hostMatchesTarget(host: string, target: string): boolean {
  const domain = normalizedHost(host);
  const site = normalizedHost(target);
  return domain === site || domain.endsWith(`.${site}`);
}

function referenceCitesTarget(reference: unknown, target: string): boolean {
  if (!reference || typeof reference !== "object") return false;
  const ref = reference as { domain?: unknown; url?: unknown };
  if (
    typeof ref.domain === "string" &&
    ref.domain.trim() &&
    hostMatchesTarget(ref.domain, target)
  ) {
    return true;
  }
  if (typeof ref.url !== "string" || !ref.url) return false;
  try {
    return hostMatchesTarget(new URL(ref.url).hostname, target);
  } catch {
    return false;
  }
}

function unknownArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function aiOverviewCitesTarget(items: SerpLiveItem[], target: string): boolean {
  for (const item of items) {
    if (item.type !== "ai_overview") continue;
    const references = [
      ...unknownArray(item.references),
      ...unknownArray(item.items).flatMap((element) => {
        if (!element || typeof element !== "object") return [];
        return unknownArray((element as { references?: unknown }).references);
      }),
    ];
    if (
      references.some((reference) => referenceCitesTarget(reference, target))
    ) {
      return true;
    }
  }
  return false;
}

function isGoogleWrapperDomain(domain: string | null | undefined): boolean {
  return normalizedHost(domain ?? "") === "google.com";
}

// Since Dec 2026 DataForSEO reports organic results as domain "google.com"
// (or "www.google.com") with a google.com/goto?url=<token> link. The real
// site is only in breadcrumb ("https://www.site.ca › page", or a schemeless
// "www.site.ca › page"), so unwrap it before matching the client.
function unwrapGoogleBreadcrumb(breadcrumb: string | null | undefined): {
  domain: string;
  url: string;
} | null {
  const token = breadcrumb?.trim().split(/\s/)[0] ?? "";
  if (!token) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(token);
  // A bare word ("Reddit") is not a host. Skip it instead of throwing.
  if (!hasScheme && !token.includes(".")) return null;
  const candidate = hasScheme ? token : `https://${token}`;
  try {
    if (!URL.canParse(candidate)) return null;
    const parsed = new URL(candidate);
    if (!parsed.hostname.includes(".")) return null;
    return { domain: parsed.hostname, url: hasScheme ? token : candidate };
  } catch {
    return null;
  }
}

function organicSite(item: SerpLiveItem) {
  if (isGoogleWrapperDomain(item.domain)) {
    const unwrapped = unwrapGoogleBreadcrumb(item.breadcrumb);
    if (unwrapped) return unwrapped;
  }
  return { domain: item.domain, url: item.url };
}

export function buildRankCheckResult(
  input: { keywordId: string; keyword: string; targetDomain: string },
  items: SerpLiveItem[],
): RankCheckResult {
  const target = input.targetDomain.toLowerCase();
  const organicMatch = items.find((item) => {
    if (item.type !== "organic") return false;
    const domain = organicSite(item).domain;
    if (!domain) return false;
    return hostMatchesTarget(domain, target);
  });

  const serpFeatures = [
    ...new Set(items.map((item) => item.type).filter(Boolean)),
  ];
  if (aiOverviewCitesTarget(items, target)) {
    serpFeatures.push("ai_overview_cited");
  }

  return {
    keywordId: input.keywordId,
    keyword: input.keyword,
    // rank_group = position among organic results only (what users count as
    // "my ranking"). rank_absolute would also count SERP features (local
    // pack, PAA, AI overviews) and reads as worse than what users see.
    position: organicMatch
      ? (organicMatch.rank_group ?? organicMatch.rank_absolute ?? null)
      : null,
    url: organicMatch ? (organicSite(organicMatch).url ?? null) : null,
    serpFeatures,
  };
}

export async function fetchRankCheckSerp(input: {
  keyword: string;
  keywordId: string;
  locationCode: number;
  languageCode: string;
  locationName?: string;
  device: "desktop" | "mobile";
  targetDomain: string;
  depth: number;
}): Promise<DataforseoApiResponse<RankCheckResult>> {
  const depth = clampSerpDepth(input.depth);
  const locationParams = input.locationName
    ? { location_name: input.locationName }
    : { location_code: input.locationCode };
  const response = await serpApi().googleOrganicLiveAdvanced([
    omitUnsupportedGoogleSerpFields(
      new SerpGoogleOrganicLiveAdvancedRequestInfo({
        keyword: input.keyword,
        ...locationParams,
        language_code: input.languageCode,
        device: input.device,
        os: input.device === "desktop" ? "windows" : "android",
        depth,
        // Desktop only (+$0.002 a check): without it the AI Overview arrives
        // without references, so ai_overview_cited could never be set.
        load_async_ai_overview: input.device === "desktop",
      }),
    ),
  ]);

  // A "no search results" status (matched on message text by isNoResultsTask;
  // DataForSEO has sent it as 40102 and 40501) is valid for obscure/new
  // keywords — treat it as an empty result set. Other 40501s, such as
  // "Invalid Field", are request validation failures and still throw.
  const task = assertOk(response, { treatNoResultsAsEmpty: true });
  const items = parseTaskItems(
    "google-organic-live-advanced",
    task,
    serpSnapshotItemSchema,
  );

  return {
    data: buildRankCheckResult(input, items),
    billing: buildTaskBilling(task),
  };
}

// ---------------------------------------------------------------------------
// Task-queue rank checks (scheduled runs). DataForSEO's standard queue costs
// ~30% of the live endpoint; tasks complete in ~5 minutes on average. The flow
// is task_post (charged) -> poll task_get (free) -> live fallback for
// stragglers, orchestrated by the rank check workflow.
// ---------------------------------------------------------------------------

export interface RankCheckTaskInput {
  keyword: string;
  keywordId: string;
  device: "desktop" | "mobile";
}

export interface PostedRankCheckTask extends RankCheckTaskInput {
  taskId: string;
}

export async function postRankCheckTasks(input: {
  tasks: RankCheckTaskInput[];
  locationCode: number;
  languageCode: string;
  locationName?: string;
  depth: number;
  /** Unused since stop_crawl_on_match was dropped; kept so callers compile. */
  targetDomain: string;
}): Promise<DataforseoApiResponse<PostedRankCheckTask[]>> {
  if (input.tasks.length === 0 || input.tasks.length > MAX_TASKS_PER_POST) {
    throw new AppError(
      "INTERNAL_ERROR",
      `task_post accepts 1-${MAX_TASKS_PER_POST} tasks, got ${input.tasks.length}`,
    );
  }
  const depth = clampSerpDepth(input.depth);
  const locationParams = input.locationName
    ? { location_name: input.locationName }
    : { location_code: input.locationCode };
  const response = await serpApi().googleOrganicTaskPost(
    input.tasks.map((task) =>
      omitUnsupportedGoogleSerpFields(
        new SerpGoogleOrganicTaskPostRequestInfo({
          keyword: task.keyword,
          ...locationParams,
          language_code: input.languageCode,
          device: task.device,
          os: task.device === "desktop" ? "windows" : "android",
          depth,
          // No stop_crawl_on_match: DataForSEO rejects it for Google (see the
          // note at the top of this file). Billed and metered at post time.
          // Desktop only, see fetchRankCheckSerp.
          load_async_ai_overview: task.device === "desktop",
          // Echoed back on the response entry and task_get; used to map a
          // DataForSEO task id back to our keyword without relying on order.
          tag: `${task.keywordId}:${task.device}`,
        }),
      ),
    ),
  );

  if (!response || response.status_code !== 20000) {
    throw new AppError(
      "INTERNAL_ERROR",
      response?.status_message || "DataForSEO task_post failed",
    );
  }

  // One response entry per submitted task; accepted entries have status 20100
  // "Task Created" and their own cost (charged at post time). Cost is summed
  // over every entry — accepted or not — so anything DataForSEO charged is
  // metered. Rejected entries get no posted task; the workflow falls back to
  // the live endpoint for any keyword/device pair missing from the result.
  const byTag = new Map(
    input.tasks.map((task) => [`${task.keywordId}:${task.device}`, task]),
  );
  const posted: PostedRankCheckTask[] = [];
  let costUsd = 0;
  let validationRejection:
    | { status_code?: number; status_message?: string }
    | undefined;
  for (const entry of response.tasks ?? []) {
    costUsd += entry.cost ?? 0;
    const tag: unknown = entry.data?.tag;
    const task = typeof tag === "string" ? byTag.get(tag) : undefined;
    if (entry.status_code !== 20100 || !entry.id || !task) {
      console.warn(
        `dataforseo.task_post.rejected-entry (${entry.status_code}): ${entry.status_message}`,
      );
      if (!validationRejection && isValidationRejection(entry)) {
        validationRejection = entry;
      }
      continue;
    }
    posted.push({ ...task, taskId: entry.id });
  }

  const billing = {
    path: ["v3", "serp", "google", "organic", "task_post"],
    costUsd,
  };

  // Every entry rejected because our request is malformed: the live fallback
  // and the next chunk would fail the same way, so fail loudly instead.
  // meterDataforseoCall still meters any cost and maps an unbilled rejection
  // to VALIDATION_ERROR. Partial acceptance (e.g. 20100 + 40006) still returns
  // normally so the workflow can fall back for the missing pairs.
  if (posted.length === 0 && validationRejection) {
    throw new DataforseoChargedTaskError(
      `DataForSEO task_post validation rejection (${validationRejection.status_code}): ${validationRejection.status_message ?? "Invalid Field"}`,
      billing,
      true,
    );
  }

  return { data: posted, billing };
}

function isValidationRejection(entry: {
  status_code?: number;
  status_message?: string;
}): boolean {
  return (
    (entry.status_code === 40501 && !isNoResultsTask(entry)) ||
    /Invalid Field/i.test(entry.status_message ?? "")
  );
}

type RankCheckTaskOutcome =
  | { status: "pending" }
  | { status: "failed"; message: string }
  | { status: "completed"; result: RankCheckResult };

/**
 * Collect one queued task's result. Deliberately not metered and not wrapped
 * in the billing envelope: collection is free (the task was charged at
 * task_post), and the task_get response carries the task's settled cost
 * (which can differ from the post-time amount) — running it
 * through the metering seam would charge the customer twice.
 */
export async function fetchRankCheckTaskResult(input: {
  taskId: string;
  keywordId: string;
  keyword: string;
  targetDomain: string;
}): Promise<RankCheckTaskOutcome> {
  const response = await serpApi().googleOrganicTaskGetAdvanced(input.taskId);
  const task = response?.tasks?.[0];
  if (!response || response.status_code !== 20000 || !task) {
    throw new AppError(
      "INTERNAL_ERROR",
      response?.status_message || "DataForSEO task_get failed",
    );
  }

  if (isTaskInProgress(task)) {
    return { status: "pending" };
  }

  if (task.status_code !== 20000) {
    // "No Search Results" is valid for obscure/new keywords — same treatment
    // as the live path's treatNoResultsAsEmpty.
    if (!isNoResultsTask(task)) {
      return {
        status: "failed",
        message:
          task.status_message || `DataForSEO task failed (${task.status_code})`,
      };
    }
    return {
      status: "completed",
      result: buildRankCheckResult(input, []),
    };
  }

  const items = parseTaskItems(
    "google-organic-task-get-advanced",
    task,
    serpSnapshotItemSchema,
  );
  return { status: "completed", result: buildRankCheckResult(input, items) };
}

export async function fetchLocalSerp(input: {
  keyword: string;
  locationCoordinate?: string;
  languageCode: string;
  searchType: "maps" | "local_finder";
  device: "desktop" | "mobile";
  depth: number;
  searchPlaces?: boolean;
}): Promise<DataforseoApiResponse<Record<string, unknown>[]>> {
  const os = input.device === "desktop" ? "windows" : "android";

  // Maps and Local Finder return different SDK item models; both carry an index
  // signature, so the typed items assign cleanly to the generic row shape.
  if (input.searchType === "maps") {
    const response = await serpApi().googleMapsLiveAdvanced([
      new SerpGoogleMapsLiveAdvancedRequestInfo({
        keyword: input.keyword,
        location_coordinate: input.locationCoordinate,
        language_code: input.languageCode,
        device: input.device,
        os,
        depth: input.depth,
        search_places: input.searchPlaces,
      }),
    ]);
    // 40501 = billed empty SERP; DataForSEO returns it for some coordinate-only
    // Maps and Local Finder queries (both paths below opt in).
    const task = assertOk(response, { treatNoResultsAsEmpty: true });
    return {
      data: task.result?.[0]?.items ?? [],
      billing: buildTaskBilling(task),
    };
  }

  const response = await serpApi().googleLocalFinderLiveAdvanced([
    new SerpGoogleLocalFinderLiveAdvancedRequestInfo({
      keyword: input.keyword,
      location_coordinate: input.locationCoordinate,
      language_code: input.languageCode,
      device: input.device,
      os,
      depth: input.depth,
    }),
  ]);
  const task = assertOk(response, { treatNoResultsAsEmpty: true });
  return {
    data: task.result?.[0]?.items ?? [],
    billing: buildTaskBilling(task),
  };
}
