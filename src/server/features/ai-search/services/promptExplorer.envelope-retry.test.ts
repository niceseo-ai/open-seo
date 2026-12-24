import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ waitUntil: vi.fn() }));
vi.mock("@/server/lib/runtime-env", () => ({
  getOptionalEnvValue: vi.fn(async () => undefined),
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
  isHostedServerAuthMode: vi.fn(async () => false),
}));
vi.mock("@/server/lib/r2-cache", () => ({
  AI_SEARCH_PROMPT_CACHE_NAMESPACE: "ai-search:prompt-response",
  buildCacheKey: vi.fn(async () => "test-cache-key"),
  getCached: vi.fn(async () => null),
  setCached: vi.fn(async () => undefined),
}));

import { explorePrompt } from "@/server/features/ai-search/services/promptExplorer";
import { exploreWithPerModel5xxRetry } from "@/server/features/ai-visibility/services/aiVisibilityRunDetail";

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

const billingCustomer = {
  organizationId: "org_1",
  userId: "user_1",
  userEmail: "user@test.com",
  projectId: "project_1",
};

let clock = Date.UTC(2027, 0, 1);

describe("actual envelope -> promptExplorer -> retry path for numeric 40501", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 2 * 60 * 60 * 1000;
    vi.setSystemTime(clock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      label: "charged task error with generic message",
      task: {
        status_code: 40501,
        status_message: "Generic task rejection secret=leak-1",
        path: ["v3", "ai_optimization", "gemini", "llm_responses", "live"],
        cost: 0.0006,
      },
    },
    {
      label: "unbilled task error with generic message (no billing metadata)",
      task: {
        status_code: 40501,
        status_message: "Generic task rejection secret=leak-2",
      },
    },
  ])(
    "preserves numeric 40501 after a 503 retry without message hints ($label)",
    async ({ task }) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let liveCalls = 0;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) => {
          const url = requestUrl(input);
          if (url.endsWith("/llm_responses/models")) {
            return Response.json({
              status_code: 20000,
              tasks: [
                {
                  status_code: 20000,
                  path: [
                    "v3",
                    "ai_optimization",
                    "gemini",
                    "llm_responses",
                    "models",
                  ],
                  cost: 0,
                  result: [
                    {
                      model_name: "gemini-4-hydrogen",
                      web_search_supported: true,
                    },
                  ],
                },
              ],
            });
          }
          if (url.endsWith("/llm_responses/live")) {
            liveCalls += 1;
            if (liveCalls === 1) {
              return new Response("transient gateway outage", { status: 503 });
            }
            return Response.json({
              status_code: 20000,
              tasks: [task],
            });
          }
          throw new Error(`Unexpected URL ${url}`);
        });
      vi.stubGlobal("fetch", fetchMock);

      try {
        const { explorer, retriedModels } = await exploreWithPerModel5xxRetry(
          (models) =>
            explorePrompt(
              {
                projectId: "project_1",
                prompt: "best seo agency",
                models,
                webSearch: true,
                modelNameOverrides: { gemini: "gemini-4-hydrogen" },
              },
              billingCustomer,
              { skipCacheRead: true },
            ),
          ["gemini"],
        );

        expect(liveCalls).toBe(2);
        expect(retriedModels).toEqual(["gemini"]);
        expect(explorer.results).toEqual([
          {
            status: "error",
            model: "gemini",
            modelName: "gemini-4-hydrogen",
            errorCode: "UPSTREAM_ERROR",
            upstreamStatusCode: 40501,
            upstreamErrorCode: "40501",
            message: "This model is temporarily unavailable. Please try again.",
          },
        ]);
        const serialized = JSON.stringify({
          explorer,
          logs: errorSpy.mock.calls,
        });
        expect(serialized).not.toContain("secret=leak");
      } finally {
        errorSpy.mockRestore();
      }
    },
  );
});
