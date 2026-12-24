import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import type { LlmResponseResult } from "@/server/lib/dataforseoLlmSchemas";
import type { PromptExplorerModel } from "@/types/schemas/ai-search";

vi.mock("cloudflare:workers", () => ({ waitUntil: vi.fn() }));

const {
  llmResponse,
  buildCacheKey,
  getCached,
  setCached,
  resolveLatestLlmModelName,
} = vi.hoisted(() => ({
  llmResponse: vi.fn(),
  buildCacheKey: vi.fn(
    async (prefix: string, params: Record<string, unknown>) => {
      const raw = JSON.stringify(params, Object.keys(params).toSorted());
      return `${prefix}:${raw}`;
    },
  ),
  getCached: vi.fn<() => Promise<unknown>>(async () => null),
  setCached: vi.fn(async () => undefined),
  resolveLatestLlmModelName: vi.fn(async (slug: PromptExplorerModel) => {
    const resolved: Record<PromptExplorerModel, string> = {
      chat_gpt: "gpt-6-luna",
      claude: "claude-sonnet-5-6",
      gemini: "gemini-4-hydrogen",
      perplexity: "sonar-reasoning-pro",
    };
    return resolved[slug];
  }),
}));

vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: () => ({
    aiSearch: { llmResponse },
  }),
}));

vi.mock("@/server/lib/dataforseo/llm-models", () => ({
  resolveLatestLlmModelName,
}));

vi.mock("@/server/lib/r2-cache", () => ({
  AI_SEARCH_PROMPT_CACHE_NAMESPACE: "ai-search:prompt-response",
  buildCacheKey,
  getCached,
  setCached,
}));

const { extractCitations, explorePrompt } = await import("./promptExplorer");

// DataForSEO's LLM Responses payload nests references as untyped
// `{ title, url }` objects under items[].sections[].annotations — mirroring the
// SDK's AnnotationInfo, which has no citation-type discriminator.
function response(
  annotations: Array<{ title?: string; url?: string }>,
): LlmResponseResult {
  return {
    model_name: "gpt-5.4-mini",
    web_search: true,
    items: [
      {
        type: "reasoning",
        sections: [{ type: "summary_text", text: "thinking" }],
      },
      {
        type: "message",
        sections: [{ type: "text", text: "answer", annotations }],
      },
    ],
  };
}

describe("extractCitations", () => {
  it("keeps untyped annotations (no citation-type discriminator exists)", () => {
    const citations = extractCitations(
      response([
        { title: "Town & Country", url: "https://www.townandcountrymag.com/x" },
        { title: "Stylevana", url: "https://www.stylevana.com/y" },
      ]),
    );
    expect(citations.map((c) => c.url)).toEqual([
      "https://www.townandcountrymag.com/x",
      "https://www.stylevana.com/y",
    ]);
    expect(citations[0]?.domain).toBe("townandcountrymag.com");
    expect(citations[0]?.title).toBe("Town & Country");
  });

  it("dedupes repeated URLs and drops unsafe schemes", () => {
    const citations = extractCitations(
      response([
        { title: "A", url: "https://example.com/a" },
        { title: "A dup", url: "https://example.com/a" },
        { title: "evil", url: "javascript:alert(1)" },
        { title: "no url" },
      ]),
    );
    expect(citations).toHaveLength(1);
    expect(citations[0]?.url).toBe("https://example.com/a");
  });

  it("ignores annotations outside message items and returns [] when absent", () => {
    expect(extractCitations({ items: [] })).toEqual([]);
    expect(
      extractCitations({
        items: [
          {
            type: "reasoning",
            sections: [
              {
                type: "summary_text",
                text: "t",
                annotations: [{ title: "x", url: "https://x.test/1" }],
              },
            ],
          },
        ],
      }),
    ).toEqual([]);
  });
});

function llmPayload(modelName: string): LlmResponseResult {
  return {
    model_name: modelName,
    web_search: true,
    items: [
      {
        type: "message",
        sections: [{ type: "text", text: "hi", annotations: [] }],
      },
    ],
  };
}

describe("explorePrompt model name override", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const billingCustomer = {
    organizationId: "org_123",
    userId: "user_123",
    userEmail: "a@example.com",
    projectId: "project_1",
  };
  const models: PromptExplorerModel[] = ["perplexity"];

  it("includes resolved modelName in the cache key and switches key on override", async () => {
    llmResponse.mockResolvedValue(llmPayload("sonar-reasoning-pro"));
    const input = {
      projectId: "project_1",
      prompt: "best tools",
      models,
      webSearch: true as const,
    };

    await explorePrompt(input, billingCustomer);
    await explorePrompt(input, billingCustomer);

    llmResponse.mockResolvedValue(llmPayload("sonar"));
    await explorePrompt(
      { ...input, modelNameOverrides: { perplexity: "sonar" } },
      billingCustomer,
    );

    expect(llmResponse).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        modelSlug: "perplexity",
        modelName: "sonar-reasoning-pro",
      }),
    );
    expect(llmResponse).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ modelSlug: "perplexity", modelName: "sonar" }),
    );

    const keys = buildCacheKey.mock.results.map(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- buildCacheKey mock resolves to the key string
      (result) => result.value as Promise<string>,
    );
    const [first, second, third] = await Promise.all(keys);
    expect(first).toBe(second);
    expect(first).toContain('"modelName":"sonar-reasoning-pro"');
    expect(third).not.toBe(first);
    expect(third).toContain('"modelName":"sonar"');
    expect(buildCacheKey.mock.calls[0]?.[1]).toEqual({
      organizationId: "org_123",
      projectId: "project_1",
      model: "perplexity",
      modelName: "sonar-reasoning-pro",
      prompt: "best tools",
      webSearch: true,
      webSearchCountryCode: null,
      systemPromptV: 5,
    });
  });
});

describe("explorePrompt cache read", () => {
  const billingCustomer = {
    organizationId: "org_123",
    userId: "user_123",
    userEmail: "a@example.com",
    projectId: "project_1",
  };
  const input = {
    projectId: "project_1",
    prompt: "best tools",
    models: ["chat_gpt"] satisfies PromptExplorerModel[],
    webSearch: true as const,
  };
  const cachedAnswer = {
    status: "success",
    model: "chat_gpt",
    modelName: "gpt-5.4-mini",
    text: "cached answer",
    citations: [],
    fanOutQueries: [],
    brandMentioned: null,
    outputTokens: null,
    webSearch: true,
  };

  it("reuses a cached answer by default", async () => {
    getCached.mockResolvedValueOnce(cachedAnswer);

    const result = await explorePrompt(input, billingCustomer);

    expect(llmResponse).not.toHaveBeenCalled();
    expect(result.results[0]).toMatchObject({ text: "cached answer" });
  });

  // Weekly tracker runs must measure today's answer: a cached answer from a
  // run inside the 7-day TTL would replay last week's text (NIC-1008).
  it("asks upstream and refreshes the cache when skipCacheRead is set", async () => {
    getCached.mockResolvedValueOnce(cachedAnswer);
    llmResponse.mockResolvedValueOnce(llmPayload("gpt-5.4-mini"));

    const result = await explorePrompt(input, billingCustomer, {
      skipCacheRead: true,
    });

    expect(getCached).not.toHaveBeenCalled();
    expect(llmResponse).toHaveBeenCalledTimes(1);
    expect(setCached).toHaveBeenCalledTimes(1);
    expect(setCached).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: "success", text: "hi" }),
      604800,
      expect.anything(),
    );
    expect(result.results[0]).toMatchObject({ text: "hi" });
  });
});

describe("explorePrompt live DataForSEO models", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const billingCustomer = {
    organizationId: "org_123",
    userId: "user_123",
    userEmail: "a@example.com",
    projectId: "project_1",
  };

  it("sends the dynamically resolved model for each platform", async () => {
    llmResponse.mockResolvedValue(llmPayload("sonar-reasoning-pro"));

    await explorePrompt(
      {
        projectId: "project_1",
        prompt: "best tools",
        models: ["chat_gpt", "claude", "gemini", "perplexity"],
        webSearch: true,
      },
      billingCustomer,
    );

    expect(llmResponse).toHaveBeenCalledTimes(4);
    expect(llmResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSlug: "chat_gpt",
        modelName: "gpt-6-luna",
      }),
    );
    expect(llmResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSlug: "claude",
        modelName: "claude-sonnet-5-6",
      }),
    );
    expect(llmResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSlug: "gemini",
        modelName: "gemini-4-hydrogen",
      }),
    );
    expect(llmResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSlug: "perplexity",
        modelName: "sonar-reasoning-pro",
      }),
    );
  });

  it("logs a sanitized 40501 diagnostic with attempted model name and keeps client message generic", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret =
      "40501 Invalid Field: 'model_name'. https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_responses/live token=super-secret-token";
    llmResponse.mockRejectedValueOnce(
      new DataforseoChargedTaskError(
        secret,
        {
          path: ["v3", "ai_optimization", "chat_gpt", "llm_responses", "live"],
          costUsd: 0.01,
        },
        true,
      ),
    );

    try {
      const result = await explorePrompt(
        {
          projectId: "project_1",
          prompt: "best tools",
          models: ["chat_gpt"],
          webSearch: true,
        },
        billingCustomer,
      );

      expect(result.results[0]).toEqual({
        status: "error",
        model: "chat_gpt",
        modelName: "gpt-6-luna",
        errorCode: "UPSTREAM_ERROR",
        upstreamStatusCode: 40501,
        upstreamErrorCode: "40501",
        message: "This model is temporarily unavailable. Please try again.",
      });
      expect(errorSpy).toHaveBeenCalledWith(
        "ai-search.prompt-response.chat_gpt.error",
        {
          attemptedModel: "gpt-6-luna",
          code: "INTERNAL_ERROR",
          statusCode: 40501,
          errorCode: "40501",
        },
      );
      const logged = errorSpy.mock.calls
        .flat()
        .map((entry) =>
          entry instanceof Error
            ? `${entry.name} ${entry.message}`
            : JSON.stringify(entry),
        )
        .join("\n");
      expect(logged).toContain("40501");
      expect(logged).toContain("gpt-6-luna");
      expect(logged).not.toContain("super-secret-token");
      expect(logged).not.toContain("https://");
      expect(logged).not.toContain("llm_responses");
      expect(logged).not.toContain("0.01");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
