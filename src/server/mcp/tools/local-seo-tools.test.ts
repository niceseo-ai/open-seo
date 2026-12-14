/* eslint-disable max-lines */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/lib/errors";
import { instrumentMcpToolHandler } from "@/server/mcp/instrumentation";
import {
  getBusinessProfileTool,
  getBusinessReviewsTool,
  getLocalRankGridTool,
  listBusinessCategoriesTool,
} from "./local-seo-tools";
import { makeToolContext, textContent } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  createDataforseoClient: vi.fn(),
  fetchBusinessDataTaskResult: vi.fn(),
  fetchBusinessListingsCategories: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getCached: vi.fn(),
  setCached: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: (promise: Promise<unknown>) => {
    void promise;
  },
}));

vi.mock("@/server/lib/posthog", () => ({
  captureServerError: vi.fn(),
  captureServerEvent: vi.fn(),
}));

vi.mock("@/server/features/activation/mcpActivation", () => ({
  recordExternalMcpToolCall: vi.fn(),
}));

vi.mock("@/server/lib/self-host-telemetry", () => ({
  incrementSelfHostMcpToolCallCount: vi.fn(),
}));

vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: mocks.createDataforseoClient,
  fetchBusinessDataTaskResult: mocks.fetchBusinessDataTaskResult,
  fetchBusinessListingsCategories: mocks.fetchBusinessListingsCategories,
}));

vi.mock("@/server/lib/r2-cache", () => ({
  buildCacheKey: (prefix: string) => Promise.resolve(`${prefix}:key`),
  getCached: mocks.getCached,
  setCached: mocks.setCached,
}));

vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));

const toolContext = makeToolContext();

const byText = (a: string, b: string) => a.localeCompare(b);

beforeEach(() => {
  mocks.getProjectForOrganization.mockResolvedValue({
    id: "project_1",
    locationCode: 2840,
    languageCode: "en",
  });
  mocks.getCached.mockResolvedValue(null);
});

describe("get_business_profile", () => {
  it.each(["ANTHROPIC_API_KEY", "XAI_API_KEY", "OPENAI_API_KEY"])(
    "refuses %s before provider work",
    async (key) => {
      vi.stubEnv(key, "");
      try {
        await expect(
          getBusinessProfileTool.handler(
            { projectId: "project_1", cid: "123" },
            toolContext,
          ),
        ).rejects.toThrow("API-key environment refused");
        expect(mocks.createDataforseoClient).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["+17787767060", "+1 (778) 776-7060"],
    ["17787767060", "+1 (778) 776-7060"],
    ["778.776.7060", "+1 (778) 776-7060"],
    ["778 776 7060", "+1 (778) 776-7060"],
    ["7787767060 x123", "+1 (778) 776-7060 ext. 123"],
    ["7787767060 / 6043778385", "7787767060 / 6043778385"],
    ["+1 (178) 776-7060", "+1 (178) 776-7060"],
  ])(
    "adds a safe display phone while preserving the provider phone: %s",
    async (raw, expected) => {
      const upstream = Object.freeze({ title: "Test business", phone: raw });
      mocks.createDataforseoClient.mockReturnValue({
        business: { myBusinessInfo: vi.fn().mockResolvedValue(upstream) },
      });
      const result = await getBusinessProfileTool.handler(
        { projectId: "project_1", cid: "123" },
        toolContext,
      );
      expect(textContent(result)).toContain(`- phone: ${expected}`);
      expect(result.structuredContent.profile?.phone).toBe(raw);
      expect(result.structuredContent.profile?.phoneDisplay).toBe(expected);
      expect(upstream.phone).toBe(raw);
    },
  );

  it("rejects anything other than exactly one business identifier", async () => {
    await expect(
      getBusinessProfileTool.handler(
        { projectId: "project_1", businessName: "Acme Cafe", cid: "123" },
        toolContext,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      getBusinessProfileTool.handler({ projectId: "project_1" }, toolContext),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("passes a cid as a prefixed keyword with a metre-radius coordinate", async () => {
    const myBusinessInfo = vi.fn().mockResolvedValue({
      title: "Acme Cafe",
      category: "Coffee shop",
      rating: { value: 4.6, votes_count: 210 },
      is_claimed: true,
    });
    mocks.createDataforseoClient.mockReturnValue({
      business: { myBusinessInfo },
    });

    const result = await getBusinessProfileTool.handler(
      {
        projectId: "project_1",
        cid: "123",
        near: { latitude: 33.123456789, longitude: -84.987654321, radiusKm: 5 },
      },
      toolContext,
    );

    expect(myBusinessInfo).toHaveBeenCalledWith({
      keyword: "cid:123",
      locationCoordinate: "33.1234568,-84.9876543,5000",
      locationCode: undefined,
      languageCode: "en",
    });
    const out = textContent(result);
    expect(out).toContain("- title: Acme Cafe");
    expect(out).toContain("- rating: 4.60 from 210 reviews");
    expect(out).toContain("- claimed: yes");
  });

  it("reports whether the listing's website matches the project domain", async () => {
    mocks.getProjectForOrganization.mockResolvedValue({
      id: "project_1",
      domain: "https://www.homecaresolutions.ca/",
      locationCode: 2840,
      languageCode: "en",
    });
    const myBusinessInfo = vi.fn().mockResolvedValue({
      title: "Home Care Solutions",
      url: "https://homecaresolutions-toronto.example/",
      domain: "homecaresolutions-toronto.example",
    });
    mocks.createDataforseoClient.mockReturnValue({
      business: { myBusinessInfo },
    });

    const result = await getBusinessProfileTool.handler(
      { projectId: "project_1", businessName: "Home Care Solutions" },
      toolContext,
    );
    expect(result.structuredContent.verified_domain_match).toBe(false);
    expect(textContent(result)).toContain(
      "- matches project website: NO — different website",
    );

    myBusinessInfo.mockResolvedValue({
      title: "Home Care Solutions",
      url: "https://www.homecaresolutions.ca/about",
    });
    const same = await getBusinessProfileTool.handler(
      { projectId: "project_1", businessName: "Home Care Solutions" },
      toolContext,
    );
    expect(same.structuredContent.verified_domain_match).toBe(true);
    expect(textContent(same)).toContain("- matches project website: yes");

    myBusinessInfo.mockResolvedValue({ title: "Home Care Solutions" });
    const unknown = await getBusinessProfileTool.handler(
      { projectId: "project_1", businessName: "Home Care Solutions" },
      toolContext,
    );
    expect(unknown.structuredContent.verified_domain_match).toBeNull();
  });

  it("falls back to the project market when no coordinate is given", async () => {
    const myBusinessInfo = vi.fn().mockResolvedValue(null);
    mocks.createDataforseoClient.mockReturnValue({
      business: { myBusinessInfo },
    });

    const result = await getBusinessProfileTool.handler(
      { projectId: "project_1", businessName: "Acme Cafe" },
      toolContext,
    );

    expect(myBusinessInfo).toHaveBeenCalledWith({
      keyword: "Acme Cafe",
      locationCoordinate: undefined,
      locationCode: 2840,
      languageCode: "en",
    });
    expect(result.structuredContent.profile).toBeNull();
  });
});

async function clientReviewFailure(error: unknown): Promise<string> {
  const reviewsTaskPost = vi.fn().mockResolvedValue("task-1");
  mocks.createDataforseoClient.mockReturnValue({
    business: { reviewsTaskPost },
  });
  mocks.fetchBusinessDataTaskResult.mockRejectedValue(error);
  const wrapped = instrumentMcpToolHandler(
    "get_business_reviews",
    undefined,
    getBusinessReviewsTool.handler,
  );
  try {
    await wrapped({ projectId: "project_1", cid: "123" }, toolContext);
  } catch (caught) {
    if (caught instanceof Error) return caught.message;
    throw caught;
  }
  throw new Error("expected review collection to fail");
}

describe("get_business_reviews", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a resumable taskId when the task is still queued", async () => {
    vi.useFakeTimers();
    const reviewsTaskPost = vi.fn().mockResolvedValue("task-1");
    mocks.createDataforseoClient.mockReturnValue({
      business: { reviewsTaskPost },
    });
    mocks.fetchBusinessDataTaskResult.mockResolvedValue({
      status: "pending",
      result: null,
    });

    const pending = getBusinessReviewsTool.handler(
      { projectId: "project_1", cid: "123" },
      toolContext,
    );
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(reviewsTaskPost).toHaveBeenCalledWith(
      expect.objectContaining({
        cid: "123",
        depth: 20,
        sortBy: "newest",
        includeOtherSources: false,
      }),
    );
    expect(result.structuredContent).toMatchObject({
      status: "processing",
      taskId: "google:task-1",
    });
    expect(textContent(result)).toContain('taskId "google:task-1"');
  });

  it("keeps the taskId recoverable when collection fails after a paid post", async () => {
    const reviewsTaskPost = vi.fn().mockResolvedValue("task-1");
    mocks.createDataforseoClient.mockReturnValue({
      business: { reviewsTaskPost },
    });
    mocks.fetchBusinessDataTaskResult.mockRejectedValue(
      new AppError("UPSTREAM_UNAVAILABLE", "DataForSEO HTTP 502"),
    );

    const failing = getBusinessReviewsTool.handler(
      { projectId: "project_1", cid: "123" },
      toolContext,
    );
    await expect(failing).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { resumableTaskId: "google:task-1" },
    });
    await expect(failing).rejects.toThrow(/^DataForSEO HTTP 502$/);
  });

  it("shows the paid task id to the client when a long AppError would hide it", async () => {
    const upstream =
      "DataForSEO HTTP 502 https://api.dataforseo.com/v3/business_data/task_get token=synthetic";
    const message = await clientReviewFailure(
      new AppError("UPSTREAM_UNAVAILABLE", upstream),
    );
    expect(message).toBe(
      'UPSTREAM_UNAVAILABLE The queued task is still collectable — call again with taskId "google:task-1" at no extra cost.',
    );
    expect(message).not.toContain("synthetic");
    expect(message).not.toContain("https://");
    expect(message).not.toContain("dataforseo.com");
  });

  it("shows the paid task id to the client when collection throws a plain Error", async () => {
    const message = await clientReviewFailure(
      new Error(
        "connect ECONNRESET https://api.dataforseo.com token=synthetic",
      ),
    );
    expect(message).toBe(
      'INTERNAL_ERROR The queued task is still collectable — call again with taskId "google:task-1" at no extra cost.',
    );
    expect(message).not.toContain("synthetic");
    expect(message).not.toContain("https://");
    expect(message).not.toContain("ECONNRESET");
  });

  it("keeps the original message and cause on the server error while the client stays redacted", async () => {
    const raw = "connect ECONNRESET https://api.dataforseo.com token=synthetic";
    const cause = new Error(raw);
    const reviewsTaskPost = vi.fn().mockResolvedValue("task-1");
    mocks.createDataforseoClient.mockReturnValue({
      business: { reviewsTaskPost },
    });
    mocks.fetchBusinessDataTaskResult.mockRejectedValue(cause);

    const serverFailure = getBusinessReviewsTool.handler(
      { projectId: "project_1", cid: "123" },
      toolContext,
    );
    await expect(serverFailure).rejects.toBeInstanceOf(AppError);
    await expect(serverFailure).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: raw,
      cause,
      details: { resumableTaskId: "google:task-1" },
    });

    const wrapped = instrumentMcpToolHandler(
      "get_business_reviews",
      undefined,
      getBusinessReviewsTool.handler,
    );
    const clientFailure = wrapped(
      { projectId: "project_1", cid: "123" },
      toolContext,
    );
    await expect(clientFailure).rejects.toThrow(
      'INTERNAL_ERROR The queued task is still collectable — call again with taskId "google:task-1" at no extra cost.',
    );
    const clientError = await clientFailure.catch((error: unknown) => error);
    expect(clientError).toMatchObject({
      cause: { message: raw, cause, code: "INTERNAL_ERROR" },
    });
    if (!(clientError instanceof Error)) {
      throw new Error("expected the instrumented client error");
    }
    expect(clientError.message).not.toContain("synthetic");
    expect(clientError.message).not.toContain("https://");
    expect(clientError.message).not.toContain("ECONNRESET");
  });

  it("resumes from a taskId without posting a new task", async () => {
    const reviewsTaskPost = vi.fn();
    mocks.createDataforseoClient.mockReturnValue({
      business: { reviewsTaskPost },
    });
    mocks.fetchBusinessDataTaskResult.mockResolvedValue({
      status: "completed",
      result: {
        reviews_count: 2,
        items: [
          {
            rank_absolute: 1,
            time_ago: "a month ago",
            rating: { value: 5 },
            profile_name: "Cam P.",
            review_text: "Rare bottles and great staff.",
            owner_answer: "Thanks!",
          },
        ],
      },
    });

    const result = await getBusinessReviewsTool.handler(
      { projectId: "project_1", taskId: "extended:task-9" },
      toolContext,
    );

    expect(reviewsTaskPost).not.toHaveBeenCalled();
    // The prefix picks the endpoint, so a resume never needs the original args.
    expect(mocks.fetchBusinessDataTaskResult).toHaveBeenCalledWith({
      endpoint: "extended_reviews",
      taskId: "task-9",
    });
    expect(result.structuredContent).toMatchObject({
      status: "completed",
      taskId: "extended:task-9",
    });
    const out = textContent(result);
    expect(out).toContain("# | when | rating | author | source | review");
    expect(out).toContain("Rare bottles and great staff.");
    expect(out).toContain("| yes");
  });

  it("rejects a taskId that did not come from this tool", async () => {
    await expect(
      getBusinessReviewsTool.handler(
        { projectId: "project_1", taskId: "task-9" },
        toolContext,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("get_local_rank_grid", () => {
  const gridItems = (items: unknown[]) =>
    vi
      .fn<(input: { locationCoordinate: string }) => Promise<unknown[]>>()
      .mockResolvedValue(items);
  it("searches a 3x3 grid of coordinates around the center", async () => {
    const local = gridItems([]);
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    await getLocalRankGridTool.handler(
      {
        projectId: "project_1",
        keyword: "coffee",
        target: { cid: "123" },
        center: { latitude: 40, longitude: -74 },
        spacingKm: 2,
      },
      toolContext,
    );

    // 2 km spacing at latitude 40: 0.0180874 deg of latitude, 0.0234532 deg of
    // longitude. Row 0 is the northern edge. Every point carries a zoom derived
    // from the spacing (13z here) so each point's viewport spans its neighbours
    // instead of hiding businesses one grid step east or west.
    expect(
      local.mock.calls
        .map(([input]) => input.locationCoordinate)
        .toSorted(byText),
    ).toEqual(
      [
        "40.0180874,-74.0234532,13z",
        "40.0180874,-74,13z",
        "40.0180874,-73.9765468,13z",
        "40,-74.0234532,13z",
        "40,-74,13z",
        "40,-73.9765468,13z",
        "39.9819126,-74.0234532,13z",
        "39.9819126,-74,13z",
        "39.9819126,-73.9765468,13z",
      ].toSorted(byText),
    );
    expect(local).toHaveBeenCalledWith(
      expect.objectContaining({
        searchType: "maps",
        device: "mobile",
        depth: 20,
      }),
    );
  });

  it("ranks by exact cid match and summarizes coverage", async () => {
    const local = gridItems([
      { rank_absolute: 1, title: "Other Cafe", cid: "999" },
      { rank_absolute: 2, title: "Acme Cafe", cid: "123", place_id: "p1" },
    ]);
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    const result = await getLocalRankGridTool.handler(
      {
        projectId: "project_1",
        keyword: "coffee",
        target: { cid: "123" },
        center: { latitude: 40, longitude: -74 },
      },
      toolContext,
    );

    expect(result.structuredContent).toMatchObject({
      summary: {
        pointsSearched: 9,
        pointsFound: 9,
        averageRank: 2,
        top3Count: 9,
      },
      matchedBusiness: { title: "Acme Cafe", cid: "123", placeId: "p1" },
    });
    expect(textContent(result)).toContain(" 2  2  2");
  });

  it("records each point's result count and top business so nulls are interpretable", async () => {
    const local = gridItems([
      { rank_absolute: 1, title: "Other Cafe", cid: "999" },
    ]);
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    const result = await getLocalRankGridTool.handler(
      {
        projectId: "project_1",
        keyword: "coffee",
        target: { cid: "123" },
        center: { latitude: 40, longitude: -74 },
      },
      toolContext,
    );

    // The target is absent, but the point still says how contested it was.
    expect(result.structuredContent.grid[0]).toMatchObject({
      rank: null,
      resultsCount: 1,
      topResult: { title: "Other Cafe", cid: "999" },
    });
  });

  it("aborts the grid on a credits failure instead of billing every point", async () => {
    const local = vi
      .fn()
      .mockRejectedValue(new AppError("INSUFFICIENT_CREDITS", "No credits"));
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    await expect(
      getLocalRankGridTool.handler(
        {
          projectId: "project_1",
          keyword: "coffee",
          target: { cid: "123" },
          center: { latitude: 40, longitude: -74 },
        },
        toolContext,
      ),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS" });
    // Only the first batch may have dispatched; later batches must not bill.
    expect(local.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("falls back to a case-insensitive title match", async () => {
    const local = gridItems([
      { rank_absolute: 4, title: "ACME Cafe Downtown" },
    ]);
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    const result = await getLocalRankGridTool.handler(
      {
        projectId: "project_1",
        keyword: "coffee",
        target: { name: "acme cafe" },
        center: { latitude: 40, longitude: -74 },
      },
      toolContext,
    );

    expect(result.structuredContent.summary).toMatchObject({
      pointsFound: 9,
      averageRank: 4,
    });
  });

  it("keeps the grid when a single point fails", async () => {
    let call = 0;
    const local = vi.fn().mockImplementation(() => {
      call += 1;
      return call === 1
        ? Promise.reject(new Error("upstream blew up"))
        : Promise.resolve([{ rank_absolute: 3, cid: "123" }]);
    });
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    const result = await getLocalRankGridTool.handler(
      {
        projectId: "project_1",
        keyword: "coffee",
        target: { cid: "123" },
        center: { latitude: 40, longitude: -74 },
      },
      toolContext,
    );

    expect(result.structuredContent.summary).toMatchObject({
      pointsSearched: 9,
      pointsFound: 8,
    });
    expect(textContent(result)).toContain("x");
  });

  it("surfaces the upstream error when every point fails", async () => {
    const local = vi.fn().mockRejectedValue(new Error("upstream blew up"));
    mocks.createDataforseoClient.mockReturnValue({ serp: { local } });

    await expect(
      getLocalRankGridTool.handler(
        {
          projectId: "project_1",
          keyword: "coffee",
          target: { cid: "123" },
          center: { latitude: 40, longitude: -74 },
        },
        toolContext,
      ),
    ).rejects.toThrow("upstream blew up");
  });
});

describe("list_business_categories", () => {
  const categories = [
    { category: "pizza_restaurant", businessCount: 120 },
    { category: "plumber", businessCount: 90 },
  ];

  it("caches the full list and filters it in memory", async () => {
    mocks.fetchBusinessListingsCategories.mockResolvedValue({
      data: categories,
      billing: { path: [], costUsd: 0 },
    });

    const result = await listBusinessCategoriesTool.handler(
      { projectId: "project_1", query: "PIZZA" },
      toolContext,
    );

    // Free endpoint: must never touch the metered client (a zero-credit org
    // would otherwise be refused by the credit gate).
    expect(mocks.createDataforseoClient).not.toHaveBeenCalled();
    expect(mocks.setCached).toHaveBeenCalledTimes(1);
    expect(result.structuredContent.categories).toEqual([
      { category: "pizza_restaurant", businessCount: 120 },
    ]);
    expect(textContent(result)).toContain("pizza_restaurant | 120");
  });

  it("serves a cache hit without calling the provider", async () => {
    mocks.getCached.mockResolvedValue(categories);

    const result = await listBusinessCategoriesTool.handler(
      { projectId: "project_1" },
      toolContext,
    );

    expect(mocks.fetchBusinessListingsCategories).not.toHaveBeenCalled();
    expect(mocks.setCached).not.toHaveBeenCalled();
    expect(result.structuredContent.categories).toEqual(categories);
  });
});
