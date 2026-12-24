import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/lib/errors";
import type { PromptExplorerModel } from "@/types/schemas/ai-search";

vi.mock("cloudflare:workers", () => ({ waitUntil: vi.fn() }));

const { llmResponse, buildCacheKey, getCached, setCached } = vi.hoisted(() => ({
  llmResponse: vi.fn(),
  buildCacheKey: vi.fn(async (prefix: string) => `${prefix}:key`),
  getCached: vi.fn<() => Promise<unknown>>(async () => null),
  setCached: vi.fn(async () => undefined),
}));

vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: () => ({
    aiSearch: { llmResponse },
  }),
}));

vi.mock("@/server/lib/dataforseo/llm-models", () => ({
  resolveLatestLlmModelName: vi.fn(async (slug: PromptExplorerModel) => {
    const map: Record<PromptExplorerModel, string> = {
      chat_gpt: "gpt-6-luna",
      claude: "claude-sonnet-5-6",
      gemini: "gemini-4-hydrogen",
      perplexity: "sonar-reasoning-pro",
    };
    return map[slug];
  }),
}));

vi.mock("@/server/lib/r2-cache", () => ({
  AI_SEARCH_PROMPT_CACHE_NAMESPACE: "ai-search:prompt-response",
  buildCacheKey,
  getCached,
  setCached,
}));

const { explorePrompt } = await import("./promptExplorer");

describe("explorePrompt sanitized error preservation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const billingCustomer = {
    organizationId: "org_123",
    userId: "user_123",
    userEmail: "a@example.com",
    projectId: "project_1",
  };

  it("preserves HTTP 503 status and sanitized attempted model name while dropping unsafe overrides", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    llmResponse
      .mockRejectedValueOnce(
        new AppError("UPSTREAM_UNAVAILABLE", "DataForSEO HTTP 503", {
          provider: "dataforseo",
          providerStatus: "503",
        }),
      )
      .mockRejectedValueOnce(
        new AppError("VALIDATION_ERROR", "Unsupported model"),
      );

    try {
      const okName = await explorePrompt(
        {
          projectId: "project_1",
          prompt: "best tools",
          models: ["gemini"],
          webSearch: true,
        },
        billingCustomer,
      );
      expect(okName.results[0]).toEqual({
        status: "error",
        model: "gemini",
        modelName: "gemini-4-hydrogen",
        errorCode: "UPSTREAM_ERROR",
        upstreamStatusCode: 503,
        upstreamErrorCode: "UPSTREAM_UNAVAILABLE",
        message: "This model is temporarily unavailable. Please try again.",
      });
      expect(errorSpy).toHaveBeenCalledWith(
        "ai-search.prompt-response.gemini.error",
        {
          attemptedModel: "gemini-4-hydrogen",
          code: "UPSTREAM_UNAVAILABLE",
          statusCode: 503,
          errorCode: "UPSTREAM_UNAVAILABLE",
        },
      );

      const unsafeOverride = await explorePrompt(
        {
          projectId: "project_1",
          prompt: "best tools",
          models: ["claude"],
          webSearch: true,
          modelNameOverrides: { claude: "bad https://evil.test?token=123" },
        },
        billingCustomer,
      );
      expect(unsafeOverride.results[0]).toEqual({
        status: "error",
        model: "claude",
        modelName: null,
        errorCode: "UPSTREAM_ERROR",
        upstreamStatusCode: null,
        upstreamErrorCode: "VALIDATION_ERROR",
        message: "This model is temporarily unavailable. Please try again.",
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("evil.test");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("token=123");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
