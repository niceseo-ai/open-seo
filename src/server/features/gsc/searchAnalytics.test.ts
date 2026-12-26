import { describe, expect, it } from "vitest";
import {
  buildSearchAnalyticsRequest,
  resolveDateRange,
  validateSearchAnalyticsInput,
  type GscPerformanceInput,
} from "@/server/features/gsc/searchAnalytics";

const TODAY = new Date("2026-05-28T00:00:00Z");

describe("resolveDateRange", () => {
  it("ends convenience ranges 3 days back for GSC data lag", () => {
    const { endDate } = resolveDateRange({ dateRange: "last_28_days" }, TODAY);
    expect(endDate).toBe("2026-05-25");
  });

  it("computes a 28-day window from the lagged end", () => {
    const { startDate, endDate } = resolveDateRange(
      { dateRange: "last_28_days" },
      TODAY,
    );
    expect(startDate).toBe("2026-04-27");
    expect(endDate).toBe("2026-05-25");
  });

  it("clamps the start to the 16-month floor", () => {
    const { startDate } = resolveDateRange(
      { dateRange: "last_16_months" },
      TODAY,
    );
    // end (2026-05-25) - 16 months = 2025-01-25, but floor is today - 16 months.
    expect(startDate).toBe("2025-01-28");
  });

  it("passes explicit dates through, clamping start to the floor", () => {
    const { startDate, endDate } = resolveDateRange(
      { startDate: "2020-01-01", endDate: "2026-05-01" },
      TODAY,
    );
    expect(startDate).toBe("2025-01-28"); // clamped
    expect(endDate).toBe("2026-05-01");
  });

  it("leaves an in-range explicit start untouched", () => {
    const { startDate } = resolveDateRange(
      { startDate: "2026-01-01", endDate: "2026-05-01" },
      TODAY,
    );
    expect(startDate).toBe("2026-01-01");
  });

  it("subtracts calendar months without overflowing short months", () => {
    const { startDate, endDate } = resolveDateRange(
      { dateRange: "last_3_months" },
      new Date("2026-06-03T00:00:00Z"),
    );
    expect(startDate).toBe("2026-02-28");
    expect(endDate).toBe("2026-05-31");
  });

  it("clamps the 16-month floor to the last valid day of a short month", () => {
    const { startDate } = resolveDateRange(
      { dateRange: "last_16_months" },
      new Date("2026-06-30T00:00:00Z"),
    );
    expect(startDate).toBe("2025-02-28");
  });
});

describe("buildSearchAnalyticsRequest", () => {
  it("wraps flat filters into a single AND dimensionFilterGroup", () => {
    const request = buildSearchAnalyticsRequest(
      {
        projectId: "p1",
        dimensions: ["query"],
        filters: [
          {
            dimension: "page",
            operator: "equals",
            expression: "https://example.com/post",
          },
        ],
      },
      TODAY,
    );
    // The whole point: GSC ignores a top-level `filters` field.
    expect(request).not.toHaveProperty("filters");
    expect(request.dimensionFilterGroups).toEqual([
      {
        groupType: "and",
        filters: [
          {
            dimension: "page",
            operator: "equals",
            expression: "https://example.com/post",
          },
        ],
      },
    ]);
  });

  it("omits dimensionFilterGroups when no filters are given", () => {
    const request = buildSearchAnalyticsRequest({ projectId: "p1" }, TODAY);
    expect(request.dimensionFilterGroups).toBeUndefined();
  });

  it("defaults dimensions, type, dataState, and rowLimit", () => {
    const request = buildSearchAnalyticsRequest({ projectId: "p1" }, TODAY);
    expect(request.dimensions).toEqual(["query"]);
    expect(request.type).toBe("web");
    expect(request.dataState).toBe("all");
    expect(request.rowLimit).toBe(1000);
  });

  it("clamps rowLimit to the 1000 ceiling", () => {
    expect(
      buildSearchAnalyticsRequest({ projectId: "p1", rowLimit: 99999 }, TODAY)
        .rowLimit,
    ).toBe(1000);
    expect(
      buildSearchAnalyticsRequest({ projectId: "p1", rowLimit: 0 }, TODAY)
        .rowLimit,
    ).toBe(1);
  });

  it("only includes startRow when positive", () => {
    expect(
      buildSearchAnalyticsRequest({ projectId: "p1" }, TODAY).startRow,
    ).toBeUndefined();
    expect(
      buildSearchAnalyticsRequest({ projectId: "p1", startRow: 1000 }, TODAY)
        .startRow,
    ).toBe(1000);
  });

  it("keeps omitted scope and overall identical while omitting dimensions for explicit []", () => {
    const omitted = buildSearchAnalyticsRequest({ projectId: "p1" }, TODAY);
    const overall = buildSearchAnalyticsRequest(
      { projectId: "p1", scope: "overall" },
      TODAY,
    );
    expect(omitted).toEqual({
      startDate: "2026-04-27",
      endDate: "2026-05-25",
      dimensions: ["query"],
      rowLimit: 1000,
      type: "web",
      dataState: "all",
    });
    expect(overall).toEqual(omitted);
    expect(overall).not.toHaveProperty("scope");

    const propertyTotal = buildSearchAnalyticsRequest(
      {
        projectId: "p1",
        dimensions: [],
        startDate: "2026-11-27",
        endDate: "2026-12-24",
        dataState: "final",
      },
      new Date("2026-12-26T00:00:00Z"),
    );
    expect(propertyTotal).toEqual({
      startDate: "2026-11-27",
      endDate: "2026-12-24",
      rowLimit: 1000,
      type: "web",
      dataState: "final",
    });
    expect(propertyTotal).not.toHaveProperty("dimensions");
    expect(propertyTotal).not.toHaveProperty("scope");
  });

  it("sets scope 'generativeAi' and omits dimensions by default for exact property totals", () => {
    const decToday = new Date("2026-12-26T00:00:00Z");
    const aiTotals = buildSearchAnalyticsRequest(
      {
        projectId: "p1",
        scope: "generativeAi",
        startDate: "2026-11-27",
        endDate: "2026-12-24",
        dataState: "final",
      },
      decToday,
    );
    expect(aiTotals).toEqual({
      startDate: "2026-11-27",
      endDate: "2026-12-24",
      rowLimit: 1000,
      type: "web",
      scope: "generativeAi",
      dataState: "final",
    });
    expect(aiTotals).not.toHaveProperty("dimensions");

    const aiByDate = buildSearchAnalyticsRequest(
      {
        projectId: "p1",
        scope: "generativeAi",
        type: "webMultimodal",
        dimensions: ["date"],
        filters: [
          {
            dimension: "page",
            operator: "contains",
            expression: "https://example.com/",
          },
        ],
        startDate: "2026-11-27",
        endDate: "2026-12-24",
        dataState: "final",
      },
      decToday,
    );
    expect(aiByDate).toEqual({
      startDate: "2026-11-27",
      endDate: "2026-12-24",
      dimensions: ["date"],
      dimensionFilterGroups: [
        {
          groupType: "and",
          filters: [
            {
              dimension: "page",
              operator: "contains",
              expression: "https://example.com/",
            },
          ],
        },
      ],
      rowLimit: 1000,
      type: "webMultimodal",
      scope: "generativeAi",
      dataState: "final",
    });

    const aiDiscover = buildSearchAnalyticsRequest(
      {
        projectId: "p1",
        scope: "generativeAi",
        type: "discover",
        dimensions: ["page"],
        startDate: "2026-05-18",
        endDate: "2026-06-01",
      },
      decToday,
    );
    expect(aiDiscover.scope).toBe("generativeAi");
    expect(aiDiscover.type).toBe("discover");
    expect(aiDiscover.dimensions).toEqual(["page"]);
  });

  it.each<[string, Partial<GscPerformanceInput>]>([
    ["unsupported type image", { scope: "generativeAi", type: "image" }],
    ["unsupported type video", { scope: "generativeAi", type: "video" }],
    ["unsupported type news", { scope: "generativeAi", type: "news" }],
    [
      "unsupported type googleNews",
      { scope: "generativeAi", type: "googleNews" },
    ],
    ["query dimension", { scope: "generativeAi", dimensions: ["query"] }],
    [
      "searchAppearance dimension",
      {
        scope: "generativeAi",
        dimensions: ["searchAppearance"],
      },
    ],
    [
      "query filter",
      {
        scope: "generativeAi",
        filters: [
          {
            dimension: "query",
            operator: "contains",
            expression: "seo",
          },
        ],
      },
    ],
    [
      "discover with device dimension",
      {
        scope: "generativeAi",
        type: "discover",
        dimensions: ["device"],
      },
    ],
    [
      "discover with device filter",
      {
        scope: "generativeAi",
        type: "discover",
        filters: [
          {
            dimension: "device",
            operator: "equals",
            expression: "MOBILE",
          },
        ],
      },
    ],
    [
      "explicit date before 2026-05-18",
      {
        scope: "generativeAi",
        startDate: "2026-05-17",
        endDate: "2026-06-01",
      },
    ],
    [
      "convenience dateRange reaching before 2026-05-18",
      { scope: "generativeAi", dateRange: "last_12_months" },
    ],
    [
      "duplicate dimensions",
      {
        scope: "generativeAi",
        dimensions: ["date", "date"],
      },
    ],
  ])("rejects invalid generativeAi request (%s)", (_label, patch) => {
    expect(() =>
      buildSearchAnalyticsRequest(
        {
          projectId: "p1",
          startDate: "2026-11-27",
          endDate: "2026-12-24",
          ...patch,
          ...(patch.dateRange
            ? { startDate: undefined, endDate: undefined }
            : {}),
        },
        new Date("2026-12-26T00:00:00Z"),
      ),
    ).toThrow();
  });

  it("omits dimensions by default for webMultimodal and rejects query dimension or filter", () => {
    const req = buildSearchAnalyticsRequest(
      {
        projectId: "p1",
        type: "webMultimodal",
        startDate: "2026-11-27",
        endDate: "2026-12-24",
      },
      TODAY,
    );
    expect(req.type).toBe("webMultimodal");
    expect(req).not.toHaveProperty("dimensions");
    expect(req).not.toHaveProperty("scope");

    expect(
      validateSearchAnalyticsInput(
        {
          type: "webMultimodal",
          dimensions: ["query"],
          startDate: "2026-11-27",
          endDate: "2026-12-24",
        },
        TODAY,
      ),
    ).toMatch(/webMultimodal/i);

    expect(
      validateSearchAnalyticsInput(
        {
          type: "webMultimodal",
          filters: [
            { dimension: "query", operator: "contains", expression: "seo" },
          ],
          startDate: "2026-11-27",
          endDate: "2026-12-24",
        },
        TODAY,
      ),
    ).toMatch(/webMultimodal/i);
  });
});
