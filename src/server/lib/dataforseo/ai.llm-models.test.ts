import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import { fetchLlmResponse } from "@/server/lib/dataforseo/ai";

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

const LIVE_CATALOGS = {
  chat_gpt: [
    { model_name: "gpt-6-luna", web_search_supported: true },
    { model_name: "gpt-5.4-mini", web_search_supported: true },
    { model_name: "gpt-no-search", web_search_supported: false },
  ],
  claude: [
    { model_name: "claude-sonnet-5-6", web_search_supported: true },
    { model_name: "claude-sonnet-4-6", web_search_supported: true },
  ],
  gemini: [
    { model_name: "gemini-4-hydrogen", web_search_supported: true },
    { model_name: "gemini-3.8-flash", web_search_supported: true },
  ],
  perplexity: [
    { model_name: "sonar-reasoning-pro", web_search_supported: true },
  ],
} as const;

let clock = Date.UTC(2026, 6, 1);

describe("fetchLlmResponse DataForSEO model catalog", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 2 * 60 * 60 * 1000;
    vi.setSystemTime(clock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rejects retired model names before dispatching a paid LLM task", async () => {
    const retired = [
      ["chat_gpt", "gpt-5"],
      ["claude", "claude-sonnet-4-5"],
      ["gemini", "gemini-2.5-pro"],
    ] as const;

    for (const [modelSlug, modelName] of retired) {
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
                  path: ["v3"],
                  cost: 0,
                  result: LIVE_CATALOGS[modelSlug],
                },
              ],
            });
          }
          throw new Error(`Unexpected paid dispatch to ${url}`);
        });
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        fetchLlmResponse({
          userPrompt: "What is OpenSEO?",
          modelSlug,
          modelName,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      const paidCalls = fetchMock.mock.calls.filter(([u]) =>
        requestUrl(u).includes("/llm_responses/live"),
      );
      expect(paidCalls).toHaveLength(0);
    }
  });

  it("rejects a catalog model without web_search_supported when webSearch is enabled", async () => {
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
                path: ["v3"],
                cost: 0,
                result: LIVE_CATALOGS.chat_gpt,
              },
            ],
          });
        }
        throw new Error(`Unexpected paid dispatch to ${url}`);
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchLlmResponse({
        userPrompt: "What is OpenSEO?",
        modelSlug: "chat_gpt",
        modelName: "gpt-no-search",
        webSearch: true,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const paidCalls = fetchMock.mock.calls.filter(([u]) =>
      requestUrl(u).includes("/llm_responses/live"),
    );
    expect(paidCalls).toHaveLength(0);
  });

  it("accepts the Dec 23 and Dec 21 verified catalog models for each slug", async () => {
    const defaults = [
      ["chat_gpt", "gpt-6-luna"],
      ["chat_gpt", "gpt-5.4-mini"],
      ["claude", "claude-sonnet-5-6"],
      ["claude", "claude-sonnet-4-6"],
      ["gemini", "gemini-4-hydrogen"],
      ["gemini", "gemini-3.8-flash"],
      ["perplexity", "sonar-reasoning-pro"],
    ] as const;

    for (const [modelSlug, modelName] of defaults) {
      clock += 2 * 60 * 60 * 1000;
      vi.setSystemTime(clock);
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
                  path: ["v3"],
                  cost: 0,
                  result: LIVE_CATALOGS[modelSlug],
                },
              ],
            });
          }
          return Response.json({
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
                result: [
                  { model_name: modelName, web_search: true, items: [] },
                ],
              },
            ],
          });
        });
      vi.stubGlobal("fetch", fetchMock);

      const result = await fetchLlmResponse({
        userPrompt: "What is OpenSEO?",
        modelSlug,
        modelName,
        webSearch: true,
      });

      expect(result.data.model_name).toBe(modelName);
      const paidCalls = fetchMock.mock.calls.filter(([u]) =>
        requestUrl(u).includes("/llm_responses/live"),
      );
      expect(paidCalls).toHaveLength(1);
    }
  });

  it.each<{
    label: string;
    respond: () => Promise<Response>;
    webSearch?: boolean;
  }>([
    {
      label: "catalog endpoint throws network error",
      respond: async () => {
        throw new Error("catalog offline");
      },
    },
    {
      label: "catalog endpoint returns HTTP 501",
      respond: async () => new Response("not implemented", { status: 501 }),
    },
    {
      label: "catalog result is empty",
      respond: async () =>
        Response.json({
          status_code: 20000,
          tasks: [{ status_code: 20000, path: ["v3"], cost: 0, result: [] }],
        }),
    },
    {
      label: "catalog result is malformed",
      respond: async () =>
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 20000,
              path: ["v3"],
              cost: 0,
              result: [
                { model_name: "gpt-6-luna", web_search_supported: "yes" },
              ],
            },
          ],
        }),
    },
    {
      label: "override model omits explicit web_search_supported: true",
      respond: async () =>
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 20000,
              path: ["v3"],
              cost: 0,
              result: [{ model_name: "gpt-6-luna" }],
            },
          ],
        }),
      webSearch: true,
    },
  ])(
    "never dispatches a paid override when $label",
    async ({ respond, webSearch = true }) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) => {
          const url = requestUrl(input);
          if (url.endsWith("/llm_responses/models")) return respond();
          throw new Error(`Unexpected paid dispatch to ${url}`);
        });
      vi.stubGlobal("fetch", fetchMock);

      try {
        await expect(
          fetchLlmResponse({
            userPrompt: "What is OpenSEO?",
            modelSlug: "chat_gpt",
            modelName: "gpt-6-luna",
            webSearch,
          }),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

        const paidCalls = fetchMock.mock.calls.filter(([u]) =>
          requestUrl(u).includes("/llm_responses/live"),
        );
        expect(paidCalls).toHaveLength(0);
      } finally {
        warnSpy.mockRestore();
      }
    },
  );
});
