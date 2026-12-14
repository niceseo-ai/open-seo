/* eslint-disable max-lines -- organic host cases sit with the existing rank-check tests */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import {
  buildRankCheckResult,
  fetchLiveSerp,
  fetchRankCheckSerp,
  fetchRankCheckTaskResult,
  postRankCheckTasks,
  type SerpLiveItem,
} from "@/server/lib/dataforseo/serp";

function parseDataforseoRequestBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (typeof body !== "string") {
    throw new Error("Expected DataForSEO request body to be a string");
  }
  return JSON.parse(body) as unknown;
}

describe("rank check task queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("posts queued tasks, maps ids by tag, and sums cost over all entries", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:desktop" },
          },
          {
            id: "task-b",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:mobile" },
          },
          {
            id: "task-c",
            status_code: 40006,
            status_message: "Task Limit Exceeded",
            cost: 0.0006,
            data: { tag: "kw-2:desktop" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await postRankCheckTasks({
      tasks: [
        { keyword: "alpha", keywordId: "kw-1", device: "desktop" },
        { keyword: "alpha", keywordId: "kw-1", device: "mobile" },
        { keyword: "beta", keywordId: "kw-2", device: "desktop" },
      ],
      locationCode: 2840,
      languageCode: "en",
      depth: 20,
      targetDomain: "example.com",
    });

    expect(
      fetchMock.mock.calls.map(([url]) =>
        typeof url === "string" || url instanceof URL
          ? url.toString()
          : url.url,
      ),
    ).toEqual(["https://api.dataforseo.com/v3/serp/google/organic/task_post"]);

    // DataForSEO rejects stop_crawl_on_match for Google with 40501 Invalid
    // Field, so no posted task may carry it (or its find_targets_in scope).
    expectNoStopCrawl(parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]));
    // Only desktop checks pay the async AI Overview fee, which is what
    // returns the overview's cited references.
    expect(
      parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]),
    ).toMatchObject([
      { load_async_ai_overview: true },
      { load_async_ai_overview: false },
      { load_async_ai_overview: true },
    ]);
    expect(result.data).toEqual([
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "desktop",
        taskId: "task-a",
      },
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "mobile",
        taskId: "task-b",
      },
    ]);
    // The rejected entry's cost is still metered: a charge is a charge.
    expect(result.billing.costUsd).toBeCloseTo(0.0018, 10);
    expect(result.billing.path).toEqual([
      "v3",
      "serp",
      "google",
      "organic",
      "task_post",
    ]);
  });

  it("throws an invalid-field charged error when every entry is a validation rejection", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 40501,
            status_message: "Invalid Field: 'stop_crawl_on_match'.",
            cost: 0,
            data: { tag: "kw-1:desktop" },
          },
          {
            id: "task-b",
            status_code: 40501,
            status_message: "Invalid Field: 'stop_crawl_on_match'.",
            cost: 0,
            data: { tag: "kw-1:mobile" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await postRankCheckTasks({
      tasks: [
        { keyword: "alpha", keywordId: "kw-1", device: "desktop" },
        { keyword: "alpha", keywordId: "kw-1", device: "mobile" },
      ],
      locationCode: 2840,
      languageCode: "en",
      depth: 20,
      targetDomain: "example.com",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DataforseoChargedTaskError);
    expect(error).toMatchObject({
      isInvalidField: true,
      message:
        "DataForSEO task_post validation rejection (40501): Invalid Field: 'stop_crawl_on_match'.",
      billing: {
        path: ["v3", "serp", "google", "organic", "task_post"],
        costUsd: 0,
      },
    });
  });

  it("posts a billed batch once when DataForSEO answers HTTP 5xx", async () => {
    // The provider may have accepted (and charged for) the batch before the
    // 5xx. A replay would succeed here and bill the same batch a second time.
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              id: "task-a",
              status_code: 20100,
              cost: 0.0006,
              data: { tag: "kw-1:desktop" },
            },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      postRankCheckTasks({
        tasks: [{ keyword: "alpha", keywordId: "kw-1", device: "desktop" }],
        locationCode: 2840,
        languageCode: "en",
        depth: 20,
        targetDomain: "example.com",
      }),
    ).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports a queued task still in progress as pending", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [{ id: "task-a", status_code: 40602 }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({ status: "pending" });
  });

  it("parses a completed queued task into a rank check result", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20000,
            cost: 0,
            path: ["v3", "serp", "google", "organic", "task_get", "advanced"],
            result: [
              {
                items: [
                  {
                    type: "organic",
                    rank_group: 3,
                    rank_absolute: 4,
                    domain: "www.example.com",
                    url: "https://www.example.com/page",
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({
      status: "completed",
      result: {
        keywordId: "kw-1",
        keyword: "alpha",
        position: 3,
        url: "https://www.example.com/page",
        serpFeatures: ["organic"],
      },
    });
  });
});

function overview(extra: Record<string, unknown>): SerpLiveItem {
  return { type: "ai_overview", ...extra } as SerpLiveItem;
}

describe("buildRankCheckResult organic host matching", () => {
  const input = {
    keywordId: "kw-1",
    keyword: "alpha",
    targetDomain: "example.com",
  };

  it("matches a www. target against a bare organic host at the exact position", () => {
    const result = buildRankCheckResult(
      { ...input, targetDomain: "www.example.com" },
      [
        {
          type: "organic",
          rank_group: 1,
          domain: "notexample.com",
          url: "https://notexample.com",
        },
        {
          type: "organic",
          rank_group: 5,
          domain: "example.com",
          url: "https://example.com/page",
        },
      ],
    );
    expect(result.position).toBe(5);
    expect(result.url).toBe("https://example.com/page");
  });

  it("matches a bare target against a www. organic host at position 3", () => {
    const result = buildRankCheckResult(input, [
      {
        type: "organic",
        rank_group: 3,
        domain: "www.example.com",
        url: "https://www.example.com/page",
      },
    ]);
    expect(result.position).toBe(3);
    expect(result.url).toBe("https://www.example.com/page");
  });

  it("does not treat notexample.com as example.com", () => {
    const result = buildRankCheckResult(input, [
      {
        type: "organic",
        rank_group: 1,
        domain: "notexample.com",
        url: "https://notexample.com",
      },
    ]);
    expect(result.position).toBeNull();
    expect(result.url).toBeNull();
  });
});

describe("buildRankCheckResult AI Overview citation", () => {
  const input = {
    keywordId: "kw-1",
    keyword: "alpha",
    targetDomain: "example.com",
  };

  it("flags a citation in the overview's top-level references, once", () => {
    const result = buildRankCheckResult(input, [
      { type: "organic", rank_group: 4, domain: "other.com" },
      overview({
        references: [
          { domain: "Example.com", url: "https://example.com/a" },
          { domain: "example.com" },
        ],
      }),
    ]);
    expect(result.serpFeatures).toEqual([
      "organic",
      "ai_overview",
      "ai_overview_cited",
    ]);

    const wwwTarget = buildRankCheckResult(
      { ...input, targetDomain: "www.example.com" },
      [overview({ references: [{ domain: "example.com" }] })],
    );
    expect(wwwTarget.serpFeatures).toContain("ai_overview_cited");
  });

  it("flags a citation on a nested overview element", () => {
    const result = buildRankCheckResult(input, [
      overview({
        items: [{ references: [{ domain: "example.com" }] }],
      }),
    ]);
    expect(result.serpFeatures).toEqual(["ai_overview", "ai_overview_cited"]);
  });

  it("matches a url-only reference by hostname", () => {
    const result = buildRankCheckResult(input, [
      overview({
        references: [{ url: "https://www.example.com/page" }],
      }),
    ]);
    expect(result.serpFeatures).toContain("ai_overview_cited");
  });

  it("checks the url when the reference domain is someone else", () => {
    const result = buildRankCheckResult(input, [
      overview({
        references: [{ domain: "rival.com", url: "https://example.com/page" }],
      }),
    ]);
    expect(result.serpFeatures).toContain("ai_overview_cited");
  });

  it("matches a subdomain of the target", () => {
    const result = buildRankCheckResult(input, [
      overview({ references: [{ domain: "blog.example.com" }] }),
    ]);
    expect(result.serpFeatures).toContain("ai_overview_cited");
  });

  it("does not flag an overview that cites someone else", () => {
    const result = buildRankCheckResult(input, [
      overview({
        references: [{ domain: "rival.com" }, { url: "not a url" }],
      }),
    ]);
    expect(result.serpFeatures).toEqual(["ai_overview"]);
  });

  it("does not add the flag when no overview is present", () => {
    const result = buildRankCheckResult(input, [
      {
        type: "organic",
        rank_group: 1,
        domain: "example.com",
        url: "https://example.com",
      },
    ]);
    expect(result.serpFeatures).toEqual(["organic"]);
    expect(result.position).toBe(1);
  });
});

describe("live rank check AI Overview fee", () => {
  it("asks for the async AI Overview on desktop only", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "live-1",
            status_code: 20000,
            cost: 0.004,
            path: ["v3", "serp", "google", "organic", "live", "advanced"],
            result: [{ items: [] }],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    for (const device of ["desktop", "mobile"] as const) {
      await fetchRankCheckSerp({
        keyword: "alpha",
        keywordId: "kw-1",
        locationCode: 2840,
        languageCode: "en",
        device,
        targetDomain: "example.com",
        depth: 20,
      });
    }

    const bodies = fetchMock.mock.calls.map((call) =>
      parseDataforseoRequestBody(call[1]),
    );
    expect(bodies).toMatchObject([
      [{ device: "desktop", load_async_ai_overview: true }],
      [{ device: "mobile", load_async_ai_overview: false }],
    ]);
    for (const body of bodies) expectNoStopCrawl(body);
  });
});

describe("live SERP snapshot request", () => {
  it("omits stop_crawl_on_match and find_targets_in from the wire body", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "live-1",
            status_code: 20000,
            cost: 0.002,
            path: ["v3", "serp", "google", "organic", "live", "advanced"],
            result: [{ items: [] }],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchLiveSerp({
      keyword: "alpha",
      locationCode: 2840,
      languageCode: "en",
    });

    expectNoStopCrawl(parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]));
  });
});

// dataforseo-client's toJSON() writes "stop_crawl_on_match": null even when the
// field is unset, and DataForSEO rejects the key itself. The key must be absent.
function expectNoStopCrawl(body: unknown) {
  expect(Array.isArray(body)).toBe(true);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- request body is parsed JSON
  const entries = body as Record<string, unknown>[];
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(Object.hasOwn(entry, "stop_crawl_on_match")).toBe(false);
    expect(Object.hasOwn(entry, "find_targets_in")).toBe(false);
  }
}
