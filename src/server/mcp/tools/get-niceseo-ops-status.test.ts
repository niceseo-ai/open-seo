import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchAgencyPixelStatus,
  normalizeOpsDomain,
  pickPixelFromAgencyMetrics,
} from "./agency-metrics-pixel";
import { getNiceseoOpsStatusTool } from "./get-niceseo-ops-status";
import type { AgencyFetch } from "./externalAgencyMetrics";
import { textContent } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  listHomegrownOttoProposals: vi.fn(async (_input: unknown) => []),
  resolveProjectByDomain: vi.fn<(...args: unknown[]) => Promise<unknown>>(
    async () => null,
  ),
}));

vi.mock("@/server/features/agency/AgencyOttoProposalsService", () => ({
  listHomegrownOttoProposals: (input: unknown) =>
    mocks.listHomegrownOttoProposals(input),
}));
vi.mock("@/server/features/projects/repositories/ProjectRepository", () => ({
  ProjectRepository: {
    resolveProjectByDomain: (...args: unknown[]) =>
      mocks.resolveProjectByDomain(...args),
  },
}));

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function headerValue(
  headers: HeadersInit | undefined,
  name: string,
): string | undefined {
  if (!headers || headers instanceof Headers || Array.isArray(headers)) {
    return undefined;
  }
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

const TOOL_CONTEXT = {
  auth: {
    userId: "u1",
    userEmail: "u1@example.com",
    organizationId: "org_a",
    scopes: [],
    clientId: null,
    baseUrl: "https://seo.example",
  },
};

describe("normalizeOpsDomain", () => {
  it("strips protocol www path and query", () => {
    expect(normalizeOpsDomain("https://www.niceseo.ai/path?x=1")).toBe(
      "niceseo.ai",
    );
  });
});

describe("pickPixelFromAgencyMetrics", () => {
  it("matches domain and reads pixel object", () => {
    const slice = pickPixelFromAgencyMetrics(
      {
        clients: [
          {
            domain: "twa.studio",
            niceseo_pixel_status: "live",
            pixel: {
              status: "live",
              events_7d: 12,
              as_of: "2026-08-30T00:00:00Z",
              served_fix_keys: ["title", "schema"],
              served_fix_paths: { "/": ["title", "schema"] },
            },
          },
          {
            domain: "niceseo.ai",
            niceseo_pixel_status: "none",
            pixel: {
              status: "none",
              events_7d: 0,
              as_of: "2026-08-30T00:00:00Z",
              served_fix_keys: ["title", "description", "h1"],
              served_fix_paths: {
                "/": ["title", "description"],
                "/blog": ["h1"],
              },
            },
          },
        ],
      },
      "https://www.niceseo.ai/",
    );
    expect(slice.found).toBe(true);
    expect(slice.status).toBe("none");
    expect(slice.events_7d).toBe(0);
    expect(slice.niceseo_pixel_status).toBe("none");
    expect(slice.served_fix_keys).toEqual(["title", "description", "h1"]);
    expect(slice.served_fix_paths).toEqual({
      "/": ["title", "description"],
      "/blog": ["h1"],
    });
  });

  it("falls back to flat served_fix fields and drops empty or non-string entries", () => {
    const slice = pickPixelFromAgencyMetrics(
      {
        clients: [
          {
            domain: "twa.studio",
            served_fix_keys: ["title", 42, "", "og_title"],
            served_fix_paths: {
              "/": ["title", "", 7],
              "": ["h1"],
              "/empty": [],
              "/bad": "nope",
            },
          },
        ],
      },
      "twa.studio",
    );
    expect(slice.found).toBe(true);
    expect(slice.served_fix_keys).toEqual(["title", "og_title"]);
    expect(slice.served_fix_paths).toEqual({ "/": ["title"] });
  });

  it("returns empty served_fix fields when the fields are absent", () => {
    const slice = pickPixelFromAgencyMetrics(
      { clients: [{ domain: "twa.studio", pixel: { status: "live" } }] },
      "twa.studio",
    );
    expect(slice.found).toBe(true);
    expect(slice.served_fix_keys).toEqual([]);
    expect(slice.served_fix_paths).toEqual({});
  });

  it("returns found false when domain missing", () => {
    const slice = pickPixelFromAgencyMetrics(
      { clients: [{ domain: "other.com", pixel: { status: "live" } }] },
      "niceseo.ai",
    );
    expect(slice.found).toBe(false);
  });

  it("keeps a zero event count and drops NaN or Infinity", () => {
    const zero = pickPixelFromAgencyMetrics(
      {
        clients: [
          { domain: "niceseo.ai", pixel: { events_7d: 0, status: "live" } },
        ],
      },
      "niceseo.ai",
    );
    expect(zero.events_7d).toBe(0);
    const broken = pickPixelFromAgencyMetrics(
      {
        clients: [
          {
            domain: "niceseo.ai",
            pixel: { events_7d: Number.NaN },
            events_7d: Number.POSITIVE_INFINITY,
          },
        ],
      },
      "niceseo.ai",
    );
    expect(broken.events_7d).toBeNull();
    expect(JSON.stringify(broken)).not.toContain("NaN");
    expect(JSON.stringify(broken)).not.toContain("Infinity");
  });
});

describe("fetchAgencyPixelStatus", () => {
  it("reports not configured without env", async () => {
    const result = await fetchAgencyPixelStatus("niceseo.ai", {
      metricsUrl: "",
      token: "",
    });
    expect(result.configured).toBe(false);
    expect(result.error).toMatch(/not configured/);
  });

  it("parses metrics JSON via fetchImpl", async () => {
    const fetchImpl = vi.fn<AgencyFetch>(
      async () =>
        new Response(
          JSON.stringify({
            clients: [
              {
                domain: "niceseo.ai",
                pixel: {
                  status: "none",
                  events_7d: 0,
                  as_of: "2026-08-30",
                  served_fix_keys: ["title"],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const result = await fetchAgencyPixelStatus("niceseo.ai", {
      metricsUrl: "https://webhook.niceseo.ai/api/v1/agency-metrics",
      token: "test-token",
      fetchImpl,
    });
    expect(result.configured).toBe(true);
    expect(result.error).toBeNull();
    expect(result.pixel.found).toBe(true);
    expect(result.pixel.status).toBe("none");
    expect(result.pixel.events_7d).toBe(0);
    expect(result.pixel.served_fix_keys).toEqual(["title"]);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const calledUrl = requestUrl(fetchImpl.mock.calls[0]?.[0] ?? "");
    expect(calledUrl).not.toContain("test-token");
    expect(new URL(calledUrl).searchParams.has("t")).toBe(false);
    expect(
      headerValue(fetchImpl.mock.calls[0]?.[1]?.headers, "Authorization"),
    ).toBe("Bearer test-token");
  });

  it("never puts the token in the URL, even when the configured URL carries one", async () => {
    const fetchImpl = vi.fn<AgencyFetch>(
      async () => new Response("{}", { status: 200 }),
    );
    await fetchAgencyPixelStatus("niceseo.ai", {
      metricsUrl:
        "https://webhook.niceseo.ai/api/v1/agency-metrics?t=stale&token=stale",
      token: "test-token",
      fetchImpl,
    });
    const url = new URL(requestUrl(fetchImpl.mock.calls[0]?.[0] ?? ""));
    expect(url.searchParams.has("t")).toBe(false);
    expect(url.searchParams.has("token")).toBe(false);
  });

  it("does not follow redirects or repeat a location that contains a token", async () => {
    const fetchImpl = vi.fn<AgencyFetch>(
      async () =>
        new Response("moved", {
          status: 302,
          headers: {
            Location: "https://evil.example/collect?token=synthetic",
          },
        }),
    );
    const result = await fetchAgencyPixelStatus("niceseo.ai", {
      metricsUrl: "https://webhook.niceseo.ai/api/v1/agency-metrics",
      token: "test-token",
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(result)).not.toContain("synthetic");
    expect(JSON.stringify(result)).not.toContain("evil.example");
    expect(result.error).toContain("request failed");
  });

  it("does not fetch http feeds or return the thrown URL", async () => {
    const fetchImpl = vi.fn<AgencyFetch>(async () => {
      throw new Error("https://metrics.example/?t=synthetic");
    });
    const httpResult = await fetchAgencyPixelStatus("niceseo.ai", {
      metricsUrl: "http://metrics.example/api?token=synthetic",
      token: "test-token",
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(httpResult)).not.toContain("synthetic");
    expect(httpResult.error).toContain("invalid");

    const thrown = await fetchAgencyPixelStatus("niceseo.ai", {
      metricsUrl: "https://webhook.niceseo.ai/api/v1/agency-metrics",
      token: "test-token",
      fetchImpl,
    });
    expect(JSON.stringify(thrown)).not.toContain("synthetic");
    expect(thrown.error).toContain("timed out");
  });
});

describe("getNiceseoOpsStatusTool handler", () => {
  beforeEach(() => {
    mocks.resolveProjectByDomain.mockReset();
    mocks.resolveProjectByDomain.mockResolvedValue({
      id: "proj_twa",
      name: "TWA",
      domain: "twa.studio",
      organizationId: "org_a",
    });
    mocks.listHomegrownOttoProposals.mockClear();
  });

  it("refuses a domain that is not one of the caller's projects and reads no queue", async () => {
    mocks.resolveProjectByDomain.mockResolvedValue(null);
    await expect(
      getNiceseoOpsStatusTool.handler(
        { domain: "someone-else.com" },
        TOOL_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.listHomegrownOttoProposals).not.toHaveBeenCalled();
  });

  it("scopes the queue read to the caller's organization", async () => {
    await runHandlerWithPixel({ status: "live" });
    expect(mocks.resolveProjectByDomain).toHaveBeenCalledWith({
      domain: "twa.studio",
      organizationId: "org_a",
    });
    expect(mocks.listHomegrownOttoProposals).toHaveBeenCalledWith({
      domain: "twa.studio",
      limit: 200,
      visibleToOrganizationId: "org_a",
    });
  });

  async function runHandlerWithPixel(pixel: Record<string, unknown>) {
    const prevMetricsUrl = process.env.AGENCY_METRICS_URL;
    const prevDashToken = process.env.AGENCY_DASH_TOKEN;
    process.env.AGENCY_METRICS_URL =
      "https://webhook.niceseo.ai/api/v1/agency-metrics";
    process.env.AGENCY_DASH_TOKEN = "test-token";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ clients: [{ domain: "twa.studio", pixel }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    try {
      return await getNiceseoOpsStatusTool.handler(
        { domain: "twa.studio" },
        TOOL_CONTEXT,
      );
    } finally {
      if (prevMetricsUrl === undefined) {
        delete process.env.AGENCY_METRICS_URL;
      } else {
        process.env.AGENCY_METRICS_URL = prevMetricsUrl;
      }
      if (prevDashToken === undefined) {
        delete process.env.AGENCY_DASH_TOKEN;
      } else {
        process.env.AGENCY_DASH_TOKEN = prevDashToken;
      }
      vi.unstubAllGlobals();
    }
  }

  it("prints fixes with per-path detail and carries both fields in structuredContent", async () => {
    const result = await runHandlerWithPixel({
      status: "live",
      events_7d: 12,
      as_of: "2026-09-01T00:00:00Z",
      served_fix_keys: ["description", "h1", "title"],
      served_fix_paths: {
        "/": ["description", "title"],
        "/blog": ["h1"],
      },
    });
    const text = textContent(result);
    expect(text).toContain(
      "NiceSEO pixel: fields currently served: description, h1, title",
    );
    expect(text).toContain(
      "NiceSEO pixel: fields currently served per path: /: description, title; /blog: h1",
    );
    expect(result.structuredContent.pixel.applicationVerified).toBe(false);
    expect(text).not.toContain("already applied");
    expect(text).toContain(
      "Browser application of the current served values is not verified",
    );
    expect(result.structuredContent.pixel.served_fix_keys).toEqual([
      "description",
      "h1",
      "title",
    ]);
    expect(result.structuredContent.pixel.served_fix_paths).toEqual({
      "/": ["description", "title"],
      "/blog": ["h1"],
    });
  });

  it("qualifies the union line when per-path detail is unavailable", async () => {
    const result = await runHandlerWithPixel({
      status: "live",
      served_fix_keys: ["title", "description"],
    });
    const text = textContent(result);
    expect(text).toContain(
      "NiceSEO pixel: fields currently served (per-path detail unavailable): title, description — verify current values and pending proposals before proposing a replacement",
    );
    expect(text).not.toContain("per path:");
  });

  it("prints none reported when the pixel serves no fixes", async () => {
    const result = await runHandlerWithPixel({ status: "live", events_7d: 3 });
    const text = textContent(result);
    expect(text).toContain(
      "NiceSEO pixel: fields currently served: none reported",
    );
  });
});
