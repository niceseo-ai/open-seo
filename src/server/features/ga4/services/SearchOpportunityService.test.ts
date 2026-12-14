/* eslint-disable max-lines, max-lines-per-function -- opportunity edge cases stay with this service */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GscNotConnectedError } from "@/server/lib/gscErrors";
import { makeGa4ReportResult } from "./ga4-test-fixtures";
import { SearchOpportunityService } from "./SearchOpportunityService";

const mocks = vi.hoisted(() => ({
  getGa4Connection: vi.fn(),
  getGscConnection: vi.fn(),
  getPerformance: vi.fn(),
  runGa4Report: vi.fn(),
}));

vi.mock("@/server/features/ga4/repositories/Ga4ConnectionRepository", () => ({
  Ga4ConnectionRepository: { getByProjectId: mocks.getGa4Connection },
}));
vi.mock("@/server/features/gsc/services/GscService", () => ({
  GscService: {
    getConnection: mocks.getGscConnection,
    getPerformance: mocks.getPerformance,
  },
}));
vi.mock("@/server/features/ga4/services/Ga4ReportingService", () => ({
  Ga4ReportingService: { runReport: mocks.runGa4Report },
  resolveGa4DateRange: vi.fn(),
}));

type Landing = {
  hostName: string;
  landingPage: string | null;
  sessions: number;
  activeUsers: number;
  engagedSessions: number;
  engagementRate: number;
  keyEvents: number;
  sessionKeyEventRate: number;
  transactions: number;
  purchaseRevenue: number | null;
};

function landing(
  hostName: string,
  landingPage: string,
  extra: Partial<Landing> = {},
): Landing {
  return {
    hostName,
    landingPage,
    sessions: 10,
    activeUsers: 8,
    engagedSessions: 5,
    engagementRate: 0.5,
    keyEvents: 1,
    sessionKeyEventRate: 0.1,
    transactions: 0,
    purchaseRevenue: 0,
    ...extra,
  };
}

function gscPage(
  page: string,
  position: number,
  impressions: number,
  clicks = 1,
) {
  return {
    keys: [page],
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position,
  };
}

function gscResult(rows: ReturnType<typeof gscPage>[]) {
  return { siteUrl: "https://example.com/", request: {}, rows };
}

const highValue = landing("example.com", "/High-Value/?utm_source=x", {
  sessions: 100,
  activeUsers: 90,
  engagedSessions: 80,
  engagementRate: 0.8,
  keyEvents: 10,
  sessionKeyEventRate: 0.1,
  transactions: 2,
  purchaseRevenue: 500,
});
const otherPage = landing("example.com", "/other/", {
  sessions: 10,
  activeUsers: 9,
  engagedSessions: 5,
  engagementRate: 0.5,
  keyEvents: 1,
  sessionKeyEventRate: 0.02,
});

const ga4Result = makeGa4ReportResult({
  rows: [highValue, otherPage],
  rowCount: 2,
  totalRowCount: 2,
});

function ga4Rows(rows: Landing[]) {
  return {
    ...ga4Result,
    rows,
    rowCount: rows.length,
    totalRowCount: rows.length,
  };
}

async function opportunities(now?: Date) {
  return SearchOpportunityService.getOpportunities(
    { projectId: "project_1" },
    now ? { now } : undefined,
  );
}

describe("SearchOpportunityService", () => {
  beforeEach(() => {
    mocks.getGa4Connection.mockResolvedValue({
      propertyTimeZone: "America/New_York",
    });
    mocks.getGscConnection.mockResolvedValue({
      siteUrl: "https://example.com/",
    });
    mocks.runGa4Report.mockResolvedValue(ga4Result);
  });

  it("normalizes URLs, scores joined candidates, and leaves unmatched pages unscored", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://EXAMPLE.com/High-Value/?ref=gsc", 6, 1_000, 10),
        gscPage("https://example.com/other", 12, 500, 5),
        gscPage("https://example.com/no-analytics", 8, 2_000, 1),
        gscPage("https://example.com/top-result", 2, 3_000, 100),
      ]),
    );
    const result = await opportunities(new Date("2026-08-06T12:00:00Z"));
    expect(mocks.getPerformance).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: "2026-07-07",
        endDate: "2026-08-03",
        dimensions: ["page"],
        rowLimit: 1_000,
      }),
    );
    expect(mocks.runGa4Report).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: "2026-07-07",
        endDate: "2026-08-03",
        kind: "landing_pages",
      }),
    );
    expect(result.totalCandidateRows).toBe(3);
    expect(result.coverage).toMatchObject({
      matchedRows: 2,
      unmatchedGscRows: 1,
    });
    expect(result.rows[0]).toMatchObject({
      page: "https://EXAMPLE.com/High-Value/?ref=gsc",
      normalizedPage: "example.com/High-Value",
      joinStatus: "joined",
      score: 100,
    });
    expect(
      result.rows.find((row) => row.joinStatus === "gsc_only"),
    ).toMatchObject({
      ga4: null,
      score: null,
      scoreComponents: null,
    });
    expect(result.scoring.businessValueMetric).toBe("sessionKeyEventRate");
    expect(result.warnings).toContain("source_time_zones_differ");
  });

  it("uses engagement rate when all joined rows have zero key events", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com/other", 10, 100)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([{ ...otherPage, keyEvents: 0, sessionKeyEventRate: 0 }]),
    );
    const result = await opportunities();
    expect(result.scoring).toMatchObject({
      engagementFallback: true,
      businessValueMetric: "engagementRate",
    });
  });

  it("anchors the shared default range to the GA4 property date", async () => {
    mocks.getGa4Connection.mockResolvedValue({
      propertyTimeZone: "America/Los_Angeles",
    });
    mocks.getPerformance.mockResolvedValue(gscResult([]));
    await opportunities(new Date("2026-08-06T01:00:00Z"));
    expect(mocks.getPerformance).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: "2026-07-06",
        endDate: "2026-08-02",
      }),
    );
    expect(mocks.runGa4Report).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: "2026-07-06",
        endDate: "2026-08-02",
      }),
    );
  });

  it("joins www to apex and sums landing pages that collapse to one path", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://www.example.com/pricing/", 6, 1_000, 10),
        gscPage("https://example.com/pricing?ref=gsc", 9, 100, 2),
        gscPage("https://example.com/pricing", Number.NaN, 50, 1),
      ]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("example.com", "/pricing", {
          sessions: 40,
          activeUsers: 30,
          engagedSessions: 20,
          engagementRate: 0.25,
          keyEvents: 4,
          sessionKeyEventRate: 0.05,
          transactions: 1,
          purchaseRevenue: 100,
        }),
        landing("www.example.com", "/pricing/", {
          sessions: 60,
          activeUsers: 50,
          engagedSessions: 30,
          engagementRate: 0.9,
          keyEvents: 6,
          sessionKeyEventRate: 0.2,
          transactions: 1,
          purchaseRevenue: 50,
        }),
      ]),
    );
    const result = await opportunities();
    expect(result.totalCandidateRows).toBe(1);
    expect(result.coverage.matchedRows).toBe(1);
    expect(result.rows[0]).toMatchObject({
      page: "https://www.example.com/pricing/",
      normalizedPage: "example.com/pricing",
      joinStatus: "joined",
      clicks: 12,
      impressions: 1_100,
      ga4: {
        sessions: 100,
        activeUsers: 80,
        engagedSessions: 50,
        engagementRate: 0.5,
        keyEvents: 10,
        sessionKeyEventRate: 0.14,
        transactions: 2,
        purchaseRevenue: 150,
      },
    });
    expect(result.rows[0]?.position).toBeCloseTo((6 * 1_000 + 9 * 100) / 1_100);
  });

  it("keeps a merged key event rate at or below 1 when events exceed sessions", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com/pricing", 8, 200, 4)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("example.com", "/pricing", {
          sessions: 10,
          activeUsers: 8,
          engagedSessions: 6,
          engagementRate: 0.6,
          keyEvents: 25,
          sessionKeyEventRate: 0.8,
          purchaseRevenue: null,
        }),
        landing("www.example.com", "/pricing/", {
          sessions: 10,
          activeUsers: 7,
          engagedSessions: 4,
          engagementRate: 0.4,
          keyEvents: 30,
          sessionKeyEventRate: 4,
          purchaseRevenue: null,
        }),
      ]),
    );
    const result = await opportunities();
    expect(result.rows[0]?.ga4).toMatchObject({
      sessions: 20,
      keyEvents: 55,
      sessionKeyEventRate: 0.9,
    });
  });

  it("drops a page when any URL variant already ranks above the band", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://www.example.com/top", 2, 500, 20),
        gscPage("https://example.com/top/", 11, 200, 4),
      ]),
    );
    const result = await opportunities();
    expect(result.totalCandidateRows).toBe(0);
    expect(result.rows).toEqual([]);
  });

  it("drops a merged page when a weak variant pulls position above 20", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://example.com/pricing", 15, 10),
        gscPage("https://www.example.com/pricing/", 40, 1_000),
        gscPage("https://example.com/other", 10, 50, 2),
      ]),
    );
    const result = await opportunities();
    // (15 * 10 + 40 * 1000) / 1010 is above 20 even though the best variant is 15.
    expect(result.totalCandidateRows).toBe(1);
    expect(result.rows.map((row) => row.normalizedPage)).toEqual([
      "example.com/other",
    ]);
    expect(result.rows[0]?.position).toBe(10);
    expect(
      result.rows[0]?.scoreComponents?.reachability,
    ).toBeGreaterThanOrEqual(0);
  });

  it("keeps a merged page whose weighted position stays inside 4..20", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://example.com/other", 18, 1_000, 2),
        gscPage("https://www.example.com/other/", 22, 10),
      ]),
    );
    const result = await opportunities();
    expect(result.totalCandidateRows).toBe(1);
    expect(result.rows[0]?.position).toBeCloseTo(
      (18 * 1_000 + 22 * 10) / 1_010,
    );
    expect(
      result.rows[0]?.scoreComponents?.reachability,
    ).toBeGreaterThanOrEqual(0);
  });

  it("ignores zero and negative positions so an in-band variant stays visible", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://example.com/other", 0, 9_000),
        gscPage("https://example.com/other/", -4, 1_000),
        gscPage("https://www.example.com/other", 8, 100, 4),
        gscPage("https://example.com/zero-only", 0, 500),
        gscPage("https://example.com/negative-only", -2, 400),
      ]),
    );
    const result = await opportunities();
    expect(result.totalCandidateRows).toBe(1);
    expect(result.rows[0]).toMatchObject({
      normalizedPage: "example.com/other",
      position: 8,
      impressions: 100,
      clicks: 4,
    });
  });

  it("clamps rates and drops non-finite revenue on a single landing page", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://example.com/pricing", 8, 100),
        gscPage("https://example.com/other", 12, 80),
      ]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("example.com", "/pricing", {
          engagementRate: 4,
          sessionKeyEventRate: -2,
          purchaseRevenue: Number.POSITIVE_INFINITY,
        }),
        landing("example.com", "/other", {
          sessions: 5,
          engagementRate: Number.NaN,
          sessionKeyEventRate: 5,
          purchaseRevenue: Number.NaN,
        }),
      ]),
    );
    const result = await opportunities();
    const pricing = result.rows.find(
      (row) => row.normalizedPage === "example.com/pricing",
    );
    const other = result.rows.find(
      (row) => row.normalizedPage === "example.com/other",
    );
    expect(pricing?.ga4).toMatchObject({
      engagementRate: 1,
      sessionKeyEventRate: 0,
      purchaseRevenue: null,
    });
    expect(other?.ga4).toMatchObject({
      engagementRate: 0,
      sessionKeyEventRate: 1,
      purchaseRevenue: null,
    });
  });

  it("caps a merged engagement rate when engaged sessions exceed sessions", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com/pricing", 8, 200, 2)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("example.com", "/pricing", {
          sessions: 10,
          engagedSessions: 30,
          engagementRate: 3,
          keyEvents: 2,
          sessionKeyEventRate: 0.2,
          purchaseRevenue: 10,
        }),
        landing("www.example.com", "/pricing/", {
          sessions: 10,
          engagedSessions: 40,
          engagementRate: 4,
          keyEvents: 3,
          sessionKeyEventRate: 0.4,
          purchaseRevenue: 5,
        }),
      ]),
    );
    const result = await opportunities();
    expect(result.rows[0]?.ga4).toMatchObject({
      sessions: 20,
      engagedSessions: 70,
      engagementRate: 1,
      sessionKeyEventRate: 0.3,
      purchaseRevenue: 15,
    });
  });

  it("counts empty and unset GA4 hosts and landing pages as invalid", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com/pricing", 8, 100)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("", "/pricing", { sessions: 40 }),
        landing("(not set)", "/pricing", { sessions: 40 }),
        landing("example.com", "(not set)", { sessions: 40 }),
        landing("  ", "  (not set)  ", { sessions: 40 }),
      ]),
    );
    const result = await opportunities();
    expect(result.rows[0]).toMatchObject({
      normalizedPage: "example.com/pricing",
      joinStatus: "gsc_only",
      ga4: null,
    });
    expect(result.coverage.matchedRows).toBe(0);
    expect(result.coverage.unmatchedGa4Rows).toBe(4);
    expect(result.rows.some((row) => row.normalizedPage === "pricing/")).toBe(
      false,
    );
  });

  it("does not merge a blank GA4 landing page into the homepage", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com/", 8, 100)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("example.com", "", { sessions: 77 }),
        landing("example.com", "   ", { sessions: 88 }),
        { ...landing("example.com", "/", { sessions: 99 }), landingPage: null },
      ]),
    );
    const result = await opportunities();
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      page: "https://example.com/",
      normalizedPage: "example.com/",
      joinStatus: "gsc_only",
      ga4: null,
    });
    expect(result.coverage.matchedRows).toBe(0);
    expect(result.coverage.unmatchedGa4Rows).toBe(3);
    expect(result.rows.some((row) => row.ga4 !== null)).toBe(false);
  });

  it("rejects non-web, credentialed, and dot-only page URLs", async () => {
    const rejected = [
      "ftp://example.com/",
      "android-app://com.example/",
      "mailto:user@example.com",
      "https://./",
      "https://user:pass@example.com/pricing",
    ];
    mocks.getPerformance.mockResolvedValue(
      gscResult([
        gscPage("https://example.com/pricing", 8, 100),
        ...rejected.map((page) => gscPage(page, 8, 40)),
      ]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([landing("example.com", "/pricing", { sessions: 20 })]),
    );
    const result = await opportunities();
    expect(
      result.rows.find((row) => row.page === "https://example.com/pricing"),
    ).toMatchObject({
      normalizedPage: "example.com/pricing",
      joinStatus: "joined",
      impressions: 100,
      ga4: { sessions: 20 },
    });
    for (const page of rejected) {
      expect(result.rows.find((row) => row.page === page)).toMatchObject({
        normalizedPage: null,
        joinStatus: "gsc_only",
        ga4: null,
        impressions: 40,
      });
    }
    expect(result.rows.some((row) => row.normalizedPage === "/")).toBe(false);
  });

  it("joins a multi-slash root URL on the real host", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com///", 8, 100, 2)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing("example.com", "/", {
          sessions: 12,
          activeUsers: 10,
          engagedSessions: 6,
        }),
      ]),
    );
    const result = await opportunities();
    expect(result.rows[0]).toMatchObject({
      normalizedPage: "example.com/",
      joinStatus: "joined",
      impressions: 100,
      ga4: { sessions: 12 },
    });
  });

  it("does not turn a hostless path into a hostname", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("/pricing", 8, 100)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([landing("example.com", "pricing", { sessions: 20 })]),
    );
    const result = await opportunities();
    expect(result.rows[0]?.normalizedPage).toBeNull();
    expect(result.rows[0]?.joinStatus).toBe("gsc_only");
    expect(result.coverage.matchedRows).toBe(0);
    expect(
      result.rows.some(
        (row) =>
          row.normalizedPage === "pricing" || row.normalizedPage === "pricing/",
      ),
    ).toBe(false);
  });

  it("prefixes a landing page that has no leading slash", async () => {
    mocks.getPerformance.mockResolvedValue(
      gscResult([gscPage("https://example.com/pricing", 8, 100)]),
    );
    mocks.runGa4Report.mockResolvedValue(
      ga4Rows([
        landing(" example.com ", "pricing", {
          sessions: 20,
          purchaseRevenue: 25,
        }),
      ]),
    );
    const result = await opportunities();
    expect(result.rows[0]).toMatchObject({
      normalizedPage: "example.com/pricing",
      joinStatus: "joined",
      ga4: { sessions: 20, purchaseRevenue: 25 },
    });
  });

  it("fails before querying GA4 when Search Console is not connected", async () => {
    mocks.getGscConnection.mockResolvedValue(null);
    await expect(opportunities()).rejects.toBeInstanceOf(GscNotConnectedError);
    expect(mocks.getPerformance).not.toHaveBeenCalled();
    expect(mocks.runGa4Report).not.toHaveBeenCalled();
  });
});
