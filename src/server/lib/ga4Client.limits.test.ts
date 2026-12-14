import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGa4AdminClient, createGa4DataClient } from "./ga4Client";
import { Ga4DataApiError } from "./ga4Errors";

const mocks = vi.hoisted(() => ({
  getAccessToken: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock("@/lib/auth", () => ({
  getAuth: () => ({ api: { getAccessToken: mocks.getAccessToken } }),
}));

const reportRequest = {
  dateRanges: [{ startDate: "2026-07-01", endDate: "2026-07-28" }],
  dimensions: [{ name: "hostName" }],
  metrics: [{ name: "sessions" }],
  offset: "0",
  limit: "100",
  orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
  keepEmptyRows: false as const,
  returnPropertyQuota: true as const,
};

function dataClient() {
  return createGa4DataClient({
    userId: "user_1",
    ga4AccountId: "account_1",
    propertyId: "properties/123",
  });
}

describe("ga4Client retry and body limits", () => {
  beforeEach(() => {
    mocks.getAccessToken.mockResolvedValue({ accessToken: "token" });
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("reads an HTTP-date Retry-After as a delay and ignores malformed values", async () => {
    const client = dataClient();
    const retryAt = new Date(Date.now() + 120_000).toUTCString();
    mocks.fetch.mockResolvedValueOnce(
      new Response("{}", {
        status: 429,
        headers: { "retry-after": retryAt },
      }),
    );
    try {
      await client.runReport(reportRequest);
      throw new Error("expected runReport to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(Ga4DataApiError);
      if (!(error instanceof Ga4DataApiError)) throw error;
      expect(error.status).toBe(429);
      expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(119);
      expect(error.retryAfterSeconds).toBeLessThanOrEqual(120);
    }

    mocks.fetch.mockResolvedValueOnce(
      new Response("{}", {
        status: 429,
        headers: { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" },
      }),
    );
    await expect(client.runReport(reportRequest)).rejects.toMatchObject({
      retryAfterSeconds: 0,
    });

    for (const header of ["soon", "-1", "1.5"]) {
      mocks.fetch.mockResolvedValueOnce(
        new Response("{}", {
          status: 429,
          headers: { "retry-after": header },
        }),
      );
      await expect(client.runReport(reportRequest)).rejects.toMatchObject({
        retryAfterSeconds: null,
      });
    }
  });

  it("parses an asctime Retry-After as UTC, not the host timezone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T07:00:00.000Z"));
    try {
      mocks.fetch.mockResolvedValueOnce(
        new Response("{}", {
          status: 429,
          headers: { "retry-after": "Mon Dec 14 08:00:00 2026" },
        }),
      );
      await expect(dataClient().runReport(reportRequest)).rejects.toMatchObject(
        {
          status: 429,
          retryAfterSeconds: 3600,
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops reading an oversized Analytics error body", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(4_000);
    chunk.fill(0x78);
    mocks.fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            if (pulled >= 200_000) {
              controller.close();
              return;
            }
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
        { status: 500 },
      ),
    );

    await expect(dataClient().runReport(reportRequest)).rejects.toMatchObject({
      status: 500,
    });
    expect(pulled).toBeLessThanOrEqual(8_000 + chunk.byteLength);
  });

  it("drops an admin error body instead of buffering it", async () => {
    let cancelled = false;
    mocks.fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(64));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 500 },
      ),
    );

    await expect(
      createGa4AdminClient({
        userId: "user_1",
        ga4AccountId: "account_1",
      }).getUserInfoEmail(),
    ).rejects.toMatchObject({ status: 500 });
    expect(cancelled).toBe(true);
  });
});
