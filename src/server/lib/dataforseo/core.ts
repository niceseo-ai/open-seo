import {
  AiOptimizationApi,
  AppendixApi,
  BacklinksApi,
  BusinessDataApi,
  DataforseoLabsApi,
  KeywordsDataApi,
  OnPageApi,
  SerpApi,
} from "dataforseo-client";
import {
  API_BASE,
  DATAFORSEO_MAX_RETRIES,
  createAuthenticatedFetch,
  type DataforseoErrorClassifier,
} from "@/server/lib/dataforseo/http";

export { dataforseoGet, type DataforseoErrorClassifier } from "./http";

function http(
  classify?: DataforseoErrorClassifier,
  maxServerErrorRetries = DATAFORSEO_MAX_RETRIES,
) {
  return { fetch: createAuthenticatedFetch(classify, maxServerErrorRetries) };
}

// Per-section API factories. Each is created per-request so the auth secret is
// read lazily (it lives in the Worker env, not in module scope).
export const labsApi = () => new DataforseoLabsApi(API_BASE, http());
// Google Ads live POST endpoints are billed per request. A 5xx does not prove
// the provider skipped the charge, so this client must not replay them.
export const keywordsDataApi = () =>
  new KeywordsDataApi(API_BASE, http(undefined, 0));
export const serpApi = () => new SerpApi(API_BASE, http());
export const businessDataApi = () => new BusinessDataApi(API_BASE, http());
// task_post creates a billed task. A 5xx does not prove the provider skipped
// the charge, so this client must not replay it (same rule as Lighthouse).
export const businessDataTaskApi = () =>
  new BusinessDataApi(API_BASE, http(undefined, 0));
// Lighthouse live is a billed, non-idempotent POST. A 5xx does not prove the
// provider skipped the charge, so this client must not replay it.
export const onPageApi = () => new OnPageApi(API_BASE, http(undefined, 0));
// Account/appendix data (spend, balance, rates). userData() is FREE ($0) and
// read-only — do NOT wire it through metering.
export const appendixApi = () => new AppendixApi(API_BASE, http());
export const backlinksApi = (classify?: DataforseoErrorClassifier) =>
  new BacklinksApi(API_BASE, http(classify));
// AI Optimization Live POSTs are billed per request. A 5xx does not prove the charge was skipped.
export const aiOptimizationApi = (classify?: DataforseoErrorClassifier) =>
  new AiOptimizationApi(API_BASE, http(classify, 0));
