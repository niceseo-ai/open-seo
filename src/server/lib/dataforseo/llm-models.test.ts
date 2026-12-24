import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getOptionalEnvValue: vi.fn(async () => undefined),
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import {
  isKnownLlmModelName,
  resolveLatestLlmModelName,
  type LlmResponseModelSlug,
} from "@/server/lib/dataforseo/llm-models";

type CatalogRow =
  | string
  | { model_name: string; web_search_supported?: boolean };

function stubCatalog(rows: CatalogRow[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            status_code: 20000,
            path: ["v3"],
            cost: 0,
            result: rows.map((row) =>
              typeof row === "string"
                ? { model_name: row, web_search_supported: true }
                : row,
            ),
          },
        ],
      }),
    ),
  );
}

// The catalog is cached per slug for an hour at module level. Moving the clock
// two hours per test makes every test read its own stubbed catalog.
let clock = Date.UTC(2026, 0, 1);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock += 2 * 60 * 60 * 1000;
  vi.setSystemTime(clock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("resolveLatestLlmModelName", () => {
  it.each<{
    label: string;
    slug: LlmResponseModelSlug;
    catalog: CatalogRow[];
    expected: string;
  }>([
    {
      label: "Dec 23 ChatGPT luna tier over older luna and larger tiers",
      slug: "chat_gpt",
      catalog: [
        "gpt-6.2-sol",
        "gpt-6-sol",
        { model_name: "gpt-6-luna", web_search_supported: true },
        "gpt-5.6-luna",
        "gpt-5.4-mini",
      ],
      expected: "gpt-6-luna",
    },
    {
      label: "highest plain ChatGPT alias when no luna model is listed",
      slug: "chat_gpt",
      catalog: [
        "o4-mini",
        "gpt-5.6-terra",
        "gpt-5.5",
        "gpt-5.5-2026-04-23",
        "gpt-5.4-mini",
      ],
      expected: "gpt-5.5",
    },
    {
      label: "Dec 23 Claude sonnet-5-6 over older sonnets and dated snapshots",
      slug: "claude",
      catalog: [
        "claude-opus-6",
        "claude-haiku-5-5",
        "claude-sonnet-5-6-20261201",
        { model_name: "claude-sonnet-5-6", web_search_supported: true },
        "claude-sonnet-5-5",
        "claude-sonnet-4-6",
      ],
      expected: "claude-sonnet-5-6",
    },
    {
      label: "Dec 23 Gemini hydrogen tier over flash, carbon, and lite tiers",
      slug: "gemini",
      catalog: [
        "gemini-4-carbon",
        { model_name: "gemini-4-hydrogen", web_search_supported: true },
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
      ],
      expected: "gemini-4-hydrogen",
    },
    {
      label: "latest Gemini flash when no hydrogen tier is listed",
      slug: "gemini",
      catalog: [
        "gemini-3.8-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
      ],
      expected: "gemini-3.8-flash",
    },
    {
      label: "Dec 23 Perplexity sonar-reasoning-pro",
      slug: "perplexity",
      catalog: [
        { model_name: "sonar-reasoning-pro", web_search_supported: true },
        "sonar-pro",
        "sonar",
      ],
      expected: "sonar-reasoning-pro",
    },
    {
      label: "skips catalog models that do not support web search",
      slug: "chat_gpt",
      catalog: [
        { model_name: "gpt-7-luna", web_search_supported: false },
        { model_name: "gpt-6-luna", web_search_supported: true },
      ],
      expected: "gpt-6-luna",
    },
  ])("picks $label", async ({ slug, catalog, expected }) => {
    stubCatalog(catalog);
    await expect(resolveLatestLlmModelName(slug)).resolves.toBe(expected);
  });

  it("falls back to a listed snapshot name when no rule matches", async () => {
    stubCatalog(["sonar-pro", "sonar"]);
    await expect(resolveLatestLlmModelName("perplexity")).resolves.toBe(
      "sonar-pro",
    );
  });

  it("requires explicit web_search_supported: true and rejects omitted or false flags", async () => {
    stubCatalog([
      { model_name: "gpt-6-luna", web_search_supported: true },
      { model_name: "gpt-omitted-search" },
      { model_name: "gpt-no-search", web_search_supported: false },
    ]);
    await expect(
      isKnownLlmModelName("chat_gpt", "gpt-omitted-search", {
        requireWebSearch: true,
      }),
    ).resolves.toBe(false);
    await expect(
      isKnownLlmModelName("chat_gpt", "gpt-no-search", {
        requireWebSearch: true,
      }),
    ).resolves.toBe(false);
    await expect(
      isKnownLlmModelName("chat_gpt", "gpt-no-search", {
        requireWebSearch: false,
      }),
    ).resolves.toBe(true);
    await expect(
      isKnownLlmModelName("chat_gpt", "gpt-6-luna", {
        requireWebSearch: true,
      }),
    ).resolves.toBe(true);
  });

  it("skips catalog rows that omit web_search_supported when selecting latest", async () => {
    stubCatalog([
      { model_name: "gpt-7-luna" },
      { model_name: "gpt-6-luna", web_search_supported: true },
    ]);
    await expect(resolveLatestLlmModelName("chat_gpt")).resolves.toBe(
      "gpt-6-luna",
    );
  });

  it.each<{ label: string; catalog: CatalogRow[] }>([
    {
      label: "only lists web-search-unsupported models",
      catalog: [{ model_name: "gpt-6-luna", web_search_supported: false }],
    },
    {
      label: "only lists models omitting web_search_supported",
      catalog: [{ model_name: "gpt-6-luna" }],
    },
    {
      label: "lists no matching preferred or snapshot model",
      catalog: [
        { model_name: "gpt-6-luna", web_search_supported: false },
        { model_name: "gpt-7-astra", web_search_supported: true },
      ],
    },
  ])("throws when a live catalog $label", async ({ catalog }) => {
    stubCatalog(catalog);
    await expect(resolveLatestLlmModelName("chat_gpt")).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
  });

  it("fails closed without fallback when the catalog endpoint is unreachable", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new Error("secret-token-leak")),
    );

    try {
      await expect(resolveLatestLlmModelName("claude")).rejects.toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
      });
      await expect(
        isKnownLlmModelName("chat_gpt", "gpt-6-luna", {
          requireWebSearch: true,
        }),
      ).resolves.toBe(false);
      await expect(
        isKnownLlmModelName("chat_gpt", "gpt-5.4-mini", {
          requireWebSearch: false,
        }),
      ).resolves.toBe(false);
      const logged = JSON.stringify(warnSpy.mock.calls);
      expect(logged).not.toContain("secret-token-leak");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each<{ label: string; result: unknown }>([
    { label: "empty array", result: [] },
    { label: "null result", result: null },
    { label: "non-array result", result: { model_name: "gpt-6-luna" } },
    {
      label: "row missing model_name",
      result: [{ web_search_supported: true }],
    },
    {
      label: "row with blank model_name",
      result: [{ model_name: "   ", web_search_supported: true }],
    },
    {
      label: "row with non-boolean web_search_supported",
      result: [{ model_name: "gpt-6-luna", web_search_supported: "true" }],
    },
  ])(
    "fails closed on malformed or empty catalog ($label)",
    async ({ result }) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockImplementation(async () =>
          Response.json({
            status_code: 20000,
            tasks: [{ status_code: 20000, path: ["v3"], cost: 0, result }],
          }),
        ),
      );

      try {
        await expect(
          resolveLatestLlmModelName("chat_gpt"),
        ).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
        await expect(
          isKnownLlmModelName("chat_gpt", "gpt-6-luna", {
            requireWebSearch: true,
          }),
        ).resolves.toBe(false);
      } finally {
        warnSpy.mockRestore();
      }
    },
  );
});
