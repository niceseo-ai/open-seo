import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GscSearchAnalyticsRequest,
  GscSearchAnalyticsRow,
} from "@/server/lib/gscClient";
import { GscApiError, GscNotConnectedError } from "@/server/lib/gscErrors";
import { getSearchConsolePerformanceTool } from "./search-console-tools";
import { makeToolContext } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  getProjectForOrganization: vi.fn(),
  isHostedServerAuthMode: vi.fn(),
  hasSelfHostedGoogleOAuthConfig: vi.fn(),
  GscService: {
    discoverConnectedSite: vi.fn(),
    getPerformance: vi.fn(),
    inspectUrls: vi.fn(),
  },
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: mocks.isHostedServerAuthMode,
}));
vi.mock("@/server/features/google/oauth-config", () => ({
  hasSelfHostedGoogleOAuthConfig: mocks.hasSelfHostedGoogleOAuthConfig,
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock("@/server/features/gsc/services/GscService", () => ({
  GscService: mocks.GscService,
}));

const toolContext = makeToolContext();
const WINDOW = { startDate: "2026-11-27", endDate: "2026-12-24" } as const;
type PerfArgs = Partial<
  Parameters<typeof getSearchConsolePerformanceTool.handler>[0]
>;

const callPerf = (args: PerfArgs) =>
  getSearchConsolePerformanceTool.handler(
    { projectId: "project_1", ...WINDOW, ...args },
    toolContext,
  );

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function perfResult(
  request: Partial<GscSearchAnalyticsRequest>,
  rows: GscSearchAnalyticsRow[],
) {
  return {
    siteUrl: "sc-domain:example.com",
    connectedBy: "owner@example.com",
    request: {
      ...WINDOW,
      type: "web",
      dataState: "final",
      rowLimit: 1000,
      ...request,
    },
    rows,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProjectForOrganization.mockResolvedValue({
    id: "project_1",
    locationCode: 2124,
    languageCode: "en",
  });
  mocks.isHostedServerAuthMode.mockResolvedValue(false);
  mocks.hasSelfHostedGoogleOAuthConfig.mockResolvedValue(true);
});

describe("get_search_console_performance generativeAi scope", () => {
  it("returns property-level generativeAi totals without position and labels scope", async () => {
    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult({ scope: "generativeAi" }, [
        // Even if an upstream/mock row carried position, it must be stripped.
        { clicks: 12, impressions: 450, ctr: 12 / 450, position: 9.9 },
      ]),
    );
    const result = await callPerf({
      scope: "generativeAi",
      type: "web",
      dataState: "final",
    });

    expect(mocks.GscService.getPerformance).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project_1",
        scope: "generativeAi",
        type: "web",
        dataState: "final",
        ...WINDOW,
      }),
    );
    expect(result.structuredContent).toMatchObject({
      ok: true,
      siteUrl: "sc-domain:example.com",
      scope: "generativeAi",
      type: "web",
      availability: "available",
      ...WINDOW,
      dimensions: [],
      rowCount: 1,
      rows: [{ clicks: 12, impressions: 450, ctr: 12 / 450 }],
      hasMore: false,
    });
    const rows =
      result.structuredContent && "rows" in result.structuredContent
        ? result.structuredContent.rows
        : undefined;
    expect(Array.isArray(rows) ? rows[0] : undefined).not.toHaveProperty(
      "position",
    );
    const text = textOf(result);
    expect(text).toContain("generativeAi");
    expect(text).toContain("property-total");
    expect(text).toContain("key | clicks | impressions | CTR");
    expect(text).not.toContain("position");
  });

  it("distinguishes explicit real zero rows from missing/unavailable generativeAi data", async () => {
    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult(
        {
          startDate: "2026-11-27",
          endDate: "2026-11-28",
          dimensions: ["date"],
          scope: "generativeAi",
        },
        [
          { keys: ["2026-11-27"], clicks: 0, impressions: 31, ctr: 0 },
          { keys: ["2026-11-28"], clicks: 0, impressions: 0, ctr: 0 },
        ],
      ),
    );
    const realZero = await callPerf({
      scope: "generativeAi",
      dimensions: ["date"],
      dataState: "final",
      startDate: "2026-11-27",
      endDate: "2026-11-28",
    });
    expect(realZero.structuredContent).toMatchObject({
      ok: true,
      scope: "generativeAi",
      availability: "available",
      rowCount: 2,
      rows: [
        { keys: ["2026-11-27"], clicks: 0, impressions: 31, ctr: 0 },
        { keys: ["2026-11-28"], clicks: 0, impressions: 0, ctr: 0 },
      ],
    });

    // Missing / empty rows returned by Google -> unavailable, NEVER fabricated zero
    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult({ scope: "generativeAi" }, []),
    );
    const missing = await callPerf({
      scope: "generativeAi",
      dataState: "final",
    });
    expect(missing.structuredContent).toMatchObject({
      ok: true,
      scope: "generativeAi",
      availability: "unavailable",
      rowCount: 0,
      rows: [],
    });
    expect(textOf(missing)).toContain("unavailable");
    expect(textOf(missing)).toContain("not coerced to 0");
  });

  it("refuses to label results as generativeAi if scope was dropped downstream", async () => {
    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult({}, [
        { clicks: 120, impressions: 9000, ctr: 120 / 9000, position: 15.2 },
      ]),
    );
    const result = await callPerf({ scope: "generativeAi" });
    expect(result.structuredContent).toMatchObject({
      ok: false,
      reason: "api_error",
      scope: "generativeAi",
      availability: "unavailable",
    });
    expect(result.structuredContent).not.toHaveProperty("rows");
    expect(JSON.stringify(result)).not.toContain("9000");
  });

  it("reports unavailable on Google 400 / 500 / disconnected errors without falling back to overall or zero", async () => {
    mocks.GscService.getPerformance.mockRejectedValueOnce(
      new GscApiError(
        400,
        "Search Console API error (400): secret=synthetic",
        "secret=synthetic",
      ),
    );
    const badReq = await callPerf({ scope: "generativeAi" });
    expect(badReq.structuredContent).toMatchObject({
      ok: false,
      reason: "invalid_request",
      scope: "generativeAi",
      availability: "unavailable",
    });
    expect(JSON.stringify(badReq)).not.toContain("synthetic");

    mocks.GscService.getPerformance.mockRejectedValueOnce(
      new GscApiError(
        500,
        "Search Console API error (500): internal=secret-500",
        "internal=secret-500",
      ),
    );
    const serverErr = await callPerf({ scope: "generativeAi" });
    expect(serverErr.structuredContent).toMatchObject({
      ok: false,
      reason: "api_error",
      scope: "generativeAi",
      availability: "unavailable",
    });
    expect(JSON.stringify(serverErr)).not.toContain("secret-500");

    mocks.GscService.getPerformance.mockRejectedValueOnce(
      new GscNotConnectedError("project_1"),
    );
    const disconnected = await callPerf({ scope: "generativeAi" });
    expect(disconnected.structuredContent).toMatchObject({
      ok: false,
      reason: "not_connected",
      scope: "generativeAi",
      availability: "unavailable",
    });
  });
});

describe("get_search_console_performance validation, totals, and ordinary parity", () => {
  it("labels filtered totals, sets hasMore=false on ungrouped rowLimit=1, and distinguishes empty later pages", async () => {
    const pageFilter = {
      dimension: "page" as const,
      operator: "equals" as const,
      expression: "https://example.com/",
    };
    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult(
        {
          rowLimit: 1,
          scope: "generativeAi",
          dimensionFilterGroups: [{ groupType: "and", filters: [pageFilter] }],
        },
        [{ clicks: 1, impressions: 50, ctr: 0.02 }],
      ),
    );
    const filtered = await callPerf({
      scope: "generativeAi",
      rowLimit: 1,
      filters: [pageFilter],
      dataState: "final",
    });
    expect(filtered.structuredContent).toMatchObject({
      ok: true,
      hasMore: false,
      availability: "available",
    });
    expect(textOf(filtered)).toContain("filtered-total");
    expect(textOf(filtered)).not.toContain("property-total");

    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult(
        {
          dimensions: ["page"],
          rowLimit: 10,
          startRow: 10,
          scope: "generativeAi",
        },
        [],
      ),
    );
    const pagedEmpty = await callPerf({
      scope: "generativeAi",
      dimensions: ["page"],
      rowLimit: 10,
      startRow: 10,
      dataState: "final",
    });
    expect(pagedEmpty.structuredContent).toMatchObject({
      ok: true,
      availability: "available",
      rowCount: 0,
      hasMore: false,
    });
    expect(textOf(pagedEmpty)).toContain(
      "No further rows at this startRow offset.",
    );
  });

  it.each<[string, PerfArgs]>([
    ["unsupported search type image", { scope: "generativeAi", type: "image" }],
    [
      "unsupported search type googleNews",
      { scope: "generativeAi", type: "googleNews" },
    ],
    ["query dimension", { scope: "generativeAi", dimensions: ["query"] }],
    [
      "searchAppearance dimension",
      { scope: "generativeAi", dimensions: ["searchAppearance"] },
    ],
    [
      "query filter",
      {
        scope: "generativeAi",
        filters: [
          { dimension: "query", operator: "contains", expression: "widgets" },
        ],
      },
    ],
    [
      "discover with device dimension",
      { scope: "generativeAi", type: "discover", dimensions: ["device"] },
    ],
    [
      "dates before 2026-05-18",
      {
        scope: "generativeAi",
        startDate: "2026-05-01",
        endDate: "2026-05-31",
      },
    ],
    [
      "duplicate dimensions",
      { scope: "generativeAi", dimensions: ["page", "page"] },
    ],
  ])(
    "rejects invalid generativeAi inputs before calling Google (%s)",
    async (_label, patch) => {
      const result = await callPerf(patch);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        reason: "invalid_request",
        scope: "generativeAi",
        availability: "unavailable",
      });
      expect(mocks.GscService.getPerformance).not.toHaveBeenCalled();
    },
  );

  it("preserves identical ordinary query behavior when scope is omitted", async () => {
    mocks.GscService.getPerformance.mockResolvedValueOnce(
      perfResult({ dimensions: ["date"] }, [
        {
          keys: ["2026-11-27"],
          clicks: 0,
          impressions: 220,
          ctr: 0,
          position: 12.13,
        },
      ]),
    );
    const result = await callPerf({
      dimensions: ["date"],
      type: "web",
      dataState: "final",
    });
    expect(mocks.GscService.getPerformance).toHaveBeenCalledWith({
      projectId: "project_1",
      dimensions: ["date"],
      type: "web",
      dataState: "final",
      ...WINDOW,
    });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      siteUrl: "sc-domain:example.com",
      scope: "overall",
      type: "web",
      availability: "available",
      dimensions: ["date"],
      rowCount: 1,
      rows: [
        {
          keys: ["2026-11-27"],
          clicks: 0,
          impressions: 220,
          ctr: 0,
          position: 12.13,
        },
      ],
    });
    const header = "key | clicks | impressions | CTR | position";
    expect(textOf(result)).toContain(header);
    expect(textOf(result)).not.toContain("generativeAi");
  });
});

it.each([
  ["siteFullUser", true],
  ["siteUnverifiedUser", false],
  ["unknown", false],
] as const)("discovery %s", async (permissionLevel, ok) => {
  const site = {
    siteUrl: "sc-creator-profile:youtube.com/example",
    permissionLevel,
    platformProperty: { platform: "youtube", handle: "example" },
  };
  mocks.GscService.discoverConnectedSite.mockResolvedValueOnce(site);
  const response = await callPerf({ discoveryOnly: true });
  const reason = ok ? {} : { reason: "unverified_permission" };
  const expected = { ok, ...site, ...reason };
  expect(response.structuredContent).toMatchObject(expected);
  expect(JSON.parse(textOf(response))).toEqual(expected);
  expect(mocks.GscService.getPerformance).not.toHaveBeenCalled();
});
