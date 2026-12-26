/** Better Auth providerId for the incremental Google Search Console connection.
 *  Kept in `shared` so both server (auth config, GSC client) and client (connect
 *  button) can reference it without importing the server-only auth config. */
export const GSC_OAUTH_PROVIDER_ID = "google-search-console";

export const GSC_OAUTH_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/webmasters.readonly",
] as const;

export const GSC_SELF_HOSTED_SETUP_DOCS_URL =
  "https://github.com/every-app/open-seo/blob/main/docs/SELF_HOSTING_GOOGLE_SEARCH_CONSOLE.md";

/** Values of the `scope` parameter on Search Console's `searchAnalytics.query`. */
export const GSC_SEARCH_SCOPES = ["overall", "generativeAi"] as const;
export type GscSearchScope = (typeof GSC_SEARCH_SCOPES)[number];

/** First Pacific calendar date with Search Console `scope: "generativeAi"` data. */
export const GSC_GENERATIVE_AI_START_DATE = "2026-05-18";
