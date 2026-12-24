import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn().mockResolvedValue("encoded-credentials"),
}));

import {
  aiOptimizationApi,
  businessDataApi,
  keywordsDataApi,
  onPageApi,
  serpApi,
} from "@/server/lib/dataforseo/core";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DataForSEO Google Ads transport", () => {
  it("does not retry a Google Ads search volume live HTTP 500", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("upstream failure", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      keywordsDataApi().googleAdsSearchVolumeLive([]),
    ).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live",
    );
  });
});

describe("DataForSEO OnPage transport", () => {
  it("does not retry a Lighthouse HTTP 5xx response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("upstream failure", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(onPageApi().lighthouseLiveJson([])).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("DataForSEO AI Optimization transport", () => {
  it("does not retry a ChatGPT LLM Responses Live HTTP 503", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("upstream failure", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      aiOptimizationApi().chatGptLlmResponsesLive([]),
    ).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_responses/live",
    );
  });
});

describe("DataForSEO task_post transport", () => {
  // A 5xx, then a 200. A replay would succeed and bill the same batch twice.
  function failOnceThenAccept() {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("upstream failure", { status: 502 }))
      .mockResolvedValue(Response.json({ status_code: 20000, tasks: [] }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it.each([
    { client: "SERP", post: () => serpApi().googleOrganicTaskPost([]) },
    {
      client: "Business Data",
      post: () => businessDataApi().googleReviewsTaskPost([]),
    },
    {
      client: "AI Optimization",
      post: () => aiOptimizationApi().chatGptLlmResponsesTaskPost([]),
    },
  ])(
    "does not retry a $client task_post on HTTP 5xx, on a client that retries reads",
    async ({ post }) => {
      const fetchMock = failOnceThenAccept();

      await expect(post()).rejects.toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("still retries a free task_get read on HTTP 5xx", async () => {
    const fetchMock = failOnceThenAccept();

    await serpApi().googleOrganicTaskGetAdvanced("task-1");

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([501, 505])(
    "does not retry a read on permanent HTTP %i",
    async (status) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("permanent error", { status }));
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        serpApi().googleOrganicTaskGetAdvanced("task-1"),
      ).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );
});
