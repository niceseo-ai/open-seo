import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import { fetchLlmResponse } from "@/server/lib/dataforseo/ai";

describe("fetchLlmResponse DataForSEO model catalog", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects retired model names before dispatching a paid LLM task", async () => {
    const retired = [
      ["chat_gpt", "gpt-5"],
      ["claude", "claude-sonnet-4-5"],
      ["gemini", "gemini-2.5-pro"],
    ] as const;

    for (const [modelSlug, modelName] of retired) {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        fetchLlmResponse({
          userPrompt: "What is OpenSEO?",
          modelSlug,
          modelName,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it("accepts the live default model_name for each slug", async () => {
    const defaults = [
      ["chat_gpt", "gpt-5.4-mini"],
      ["claude", "claude-sonnet-4-6"],
      ["gemini", "gemini-3.8-flash"],
      ["perplexity", "sonar-reasoning-pro"],
    ] as const;

    for (const [modelSlug, modelName] of defaults) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 20000,
              path: [
                "v3",
                "ai_optimization",
                modelSlug,
                "llm_responses",
                "live",
              ],
              cost: 0,
              result_count: 1,
              result: [{ model_name: modelName, web_search: false, items: [] }],
            },
          ],
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const result = await fetchLlmResponse({
        userPrompt: "What is OpenSEO?",
        modelSlug,
        modelName,
        webSearch: false,
      });

      expect(result.data.model_name).toBe(modelName);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
});
