import {
  type CreditFeature,
  mapDataforseoPathToCreditFeature,
} from "@/shared/billing-credit-features";
import {
  assertUsageCreditsAvailable,
  getOrCreateOrganizationCustomer,
  trackUsageCreditSpend,
} from "@/server/billing/subscription";
import type { BillingCustomerContext } from "@/server/billing/subscription";
// Type-only namespace import: erased at compile, so the section modules (and
// the SDK they pull in) still only load through loadDataforseoSections below.
import type * as sections from "@/server/lib/dataforseo/sections";
import {
  DataforseoChargedTaskError,
  type DataforseoApiCallCost,
  type DataforseoApiResponse,
} from "@/server/lib/dataforseo/envelope";
import { isHostedServerAuthMode } from "@/server/lib/runtime-env";
import { AppError } from "@/server/lib/errors";

export { mapDataforseoPathToCreditFeature };

/** The section-fetcher barrel (sections.ts), as a type for `meter` pickers. */
export type DataforseoSections = typeof sections;

let sectionsPromise: Promise<DataforseoSections> | undefined;

/** Single lazy boundary for the DataForSEO subtree: the section fetchers and
 * the ~3 MB dataforseo-client SDK they statically import stay out of the
 * eager isolate startup graph and load once, on the first API call. */
export function loadDataforseoSections(): Promise<DataforseoSections> {
  return (sectionsPromise ??= import("@/server/lib/dataforseo/sections"));
}

/**
 * Wraps a section fetcher with billing metering. Each entry on the client is
 * `meter(customer, (s) => s.fetchX, defaultFeature, onBilling)`, which returns
 * a function with the fetcher's own input type and resolves to its unwrapped
 * `.data`. The picker indirection (rather than the fetcher itself) keeps the
 * section modules behind loadDataforseoSections.
 *
 * `defaultFeature` is the fallback credit feature; a caller can override it per
 * call by passing `creditFeature` in the input (e.g. an MCP tool attributing
 * spend to its own feature). The extra field is ignored by the fetchers, which
 * read named fields rather than spreading the input.
 *
 * `onBilling` receives the exact DataForSEO cost of each call, including
 * self-hosted mode where no credits are charged.
 */
function meter<I, T>(
  customer: BillingCustomerContext,
  pick: (
    sections: DataforseoSections,
  ) => (input: I) => Promise<DataforseoApiResponse<T>>,
  defaultFeature?: CreditFeature,
  onBilling?: (billing: DataforseoApiCallCost) => void,
): (input: I & { creditFeature?: CreditFeature }) => Promise<T> {
  return (input) =>
    meterDataforseoCall(
      customer,
      async () => pick(await loadDataforseoSections())(input),
      input.creditFeature ?? defaultFeature,
      onBilling,
    );
}

export function createDataforseoClient(
  customer: BillingCustomerContext,
  options?: { onBilling?: (billing: DataforseoApiCallCost) => void },
) {
  const onBilling = options?.onBilling;
  const meterForCustomer = <I, T>(
    pick: (
      sections: DataforseoSections,
    ) => (input: I) => Promise<DataforseoApiResponse<T>>,
    defaultFeature?: CreditFeature,
  ) => meter(customer, pick, defaultFeature, onBilling);

  return {
    business: {
      businessListings: meterForCustomer(
        (s) => s.fetchBusinessListingsSearch,
        "local_seo",
      ),
      questionsAnswers: meterForCustomer(
        (s) => s.fetchQuestionsAnswers,
        "local_seo",
      ),
      myBusinessInfo: meterForCustomer(
        (s) => s.fetchMyBusinessInfo,
        "local_seo",
      ),
      // task_post is where DataForSEO charges; collection runs unmetered
      // through fetchBusinessDataTaskResult (see index.ts).
      reviewsTaskPost: meterForCustomer(
        (s) => s.postGoogleReviewsTask,
        "local_seo",
      ),
      updatesTaskPost: meterForCustomer(
        (s) => s.postMyBusinessUpdatesTask,
        "local_seo",
      ),
    },
    backlinks: {
      summary: meterForCustomer((s) => s.fetchBacklinksSummary),
      rows: meterForCustomer((s) => s.fetchBacklinksRows),
      referringDomains: meterForCustomer((s) => s.fetchReferringDomains),
      domainPages: meterForCustomer((s) => s.fetchDomainPagesSummary),
      history: meterForCustomer((s) => s.fetchBacklinksHistory),
    },
    keywords: {
      related: meterForCustomer((s) => s.fetchRelatedKeywords),
      suggestions: meterForCustomer((s) => s.fetchKeywordSuggestions),
      ideas: meterForCustomer((s) => s.fetchKeywordIdeas),
      // Google Ads endpoints for countries Labs doesn't support.
      adsIdeas: meterForCustomer((s) => s.fetchAdsKeywordIdeas),
      adsSearchVolume: meterForCustomer((s) => s.fetchAdsSearchVolume),
    },
    domain: {
      rankOverview: meterForCustomer((s) => s.fetchDomainRankOverview),
      rankedKeywords: meterForCustomer((s) => s.fetchRankedKeywords),
      relevantPages: meterForCustomer((s) => s.fetchRelevantPages),
    },
    serp: {
      live: meterForCustomer((s) => s.fetchLiveSerp),
      rankCheck: meterForCustomer((s) => s.fetchRankCheckSerp, "rank_tracking"),
      // Posts up to 100 queued rank check tasks; one metered charge covers the
      // whole batch (DataForSEO bills task_post at post time, collection is
      // free).
      rankCheckTaskPost: meterForCustomer(
        (s) => s.postRankCheckTasks,
        "rank_tracking",
      ),
      local: meterForCustomer((s) => s.fetchLocalSerp, "local_seo"),
    },
    labs: {
      // Callers (e.g. the keyword-metrics MCP tool) can attribute the spend to
      // their own feature by passing `creditFeature` in the input; defaults to
      // rank_tracking when omitted.
      keywordOverview: meterForCustomer(
        (s) => s.fetchKeywordOverview,
        "rank_tracking",
      ),
      serpCompetitors: meterForCustomer((s) => s.fetchSerpCompetitors),
    },
    lighthouse: {
      live: meterForCustomer((s) => s.fetchLighthouseResult),
    },
    measurement: {
      taskPost: meter(
        customer,
        (s) => s.postMeasurementTasks,
        "ai_prompt_responses",
      ),
    },
    aiSearch: {
      mentionsSearch: meterForCustomer((s) => s.fetchLlmMentionsSearch),
      aggregatedMetrics: meterForCustomer((s) => s.fetchLlmAggregatedMetrics),
      topPages: meterForCustomer((s) => s.fetchLlmTopPages),
      crossAggregatedMetrics: meterForCustomer(
        (s) => s.fetchLlmCrossAggregatedMetrics,
      ),
      llmResponse: meterForCustomer((s) => s.fetchLlmResponse),
    },
  } as const;
}

async function meterDataforseoCall<T>(
  customer: BillingCustomerContext,
  execute: () => Promise<DataforseoApiResponse<T>>,
  creditFeature?: CreditFeature,
  onBilling?: (billing: DataforseoApiCallCost) => void,
): Promise<T> {
  const isHostedMode = await isHostedServerAuthMode();

  if (!isHostedMode) {
    try {
      const result = await execute();
      onBilling?.(result.billing);
      return result.data;
    } catch (error) {
      // Match hosted mode: a billed failure still reports its cost before the
      // error propagates. Unbilled failures (costUsd <= 0) stay silent.
      if (
        error instanceof DataforseoChargedTaskError &&
        error.billing.costUsd > 0
      ) {
        onBilling?.(error.billing);
      }
      throw error;
    }
  }

  const billingCustomer = await getOrCreateOrganizationCustomer(customer);

  const { monthlyRemaining } = await assertUsageCreditsAvailable(
    billingCustomer.id,
  );

  let result: DataforseoApiResponse<T>;
  try {
    result = await execute();
  } catch (error) {
    if (error instanceof DataforseoChargedTaskError) {
      // A malformed request (DataForSEO "Invalid Field: ...") that DataForSEO
      // did not bill returns no value to the customer, so don't charge — surface
      // it as a non-reportable VALIDATION_ERROR. If DataForSEO still billed us
      // (costUsd > 0), fall through to the normal charge + capture path so the
      // spend stays metered and visible instead of silently eaten.
      if (error.isInvalidField && error.billing.costUsd <= 0) {
        throw new AppError("VALIDATION_ERROR", error.message);
      }
      await trackDataforseoCost({
        customer,
        customerId: billingCustomer.id,
        billing: error.billing,
        monthlyRemaining,
        creditFeature,
      });
      if (error.billing.costUsd > 0) {
        onBilling?.(error.billing);
      }
    }
    throw error;
  }

  await trackDataforseoCost({
    customer,
    customerId: billingCustomer.id,
    billing: result.billing,
    monthlyRemaining,
    creditFeature,
  });

  onBilling?.(result.billing);
  return result.data;
}

async function trackDataforseoCost(args: {
  customer: BillingCustomerContext;
  customerId: string;
  billing: DataforseoApiCallCost;
  monthlyRemaining: number;
  creditFeature?: CreditFeature;
}) {
  await trackUsageCreditSpend({
    customer: args.customer,
    customerId: args.customerId,
    creditFeature:
      args.creditFeature ?? mapDataforseoPathToCreditFeature(args.billing.path),
    costUsd: args.billing.costUsd,
    monthlyRemaining: args.monthlyRemaining,
    properties: {
      provider: "dataforseo",
      paths: [args.billing.path.join("/")],
      fromCache: false,
    },
  });
}
