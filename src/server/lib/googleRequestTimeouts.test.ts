import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGa4AdminClient, createGa4DataClient } from "./ga4Client";
import { Ga4AdminApiError, Ga4DataApiError } from "./ga4Errors";
import { createGscClient } from "./gscClient";
import { GscApiError } from "./gscErrors";

const mocks = vi.hoisted(() => ({
  getAccessToken: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock("@/lib/auth", () => ({
  getAuth: () => ({ api: { getAccessToken: mocks.getAccessToken } }),
}));

/**
 * Offline stand-in for a hung Google endpoint: the returned fetch never
 * resolves on its own and only rejects when the signal it was given aborts.
 * AbortSignal.timeout is replaced by a controllable signal so the test is
 * instant and records the timeout each call asked for.
 */
function hangUntilTimeout() {
  const controller = new AbortController();
  const requestedMs: number[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    requestedMs.push(ms);
    return controller.signal;
  });
  const signals: Array<AbortSignal | null | undefined> = [];
  mocks.fetch.mockImplementation(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        signals.push(init?.signal);
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      }),
  );
  return {
    requestedMs,
    signals,
    fire: () => controller.abort(new DOMException("timed out", "TimeoutError")),
  };
}

/** A body that sends nothing and errors only when the request signal aborts. */
function stallingBody(signal: AbortSignal | null | undefined) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => controller.error(signal.reason), {
        once: true,
      });
    },
  });
}

async function settle<T>(promise: Promise<T>, fire: () => void) {
  const outcome = promise.then(
    () => null,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  fire();
  return outcome;
}

describe("Google API request timeouts (F7)", () => {
  beforeEach(() => {
    mocks.getAccessToken.mockResolvedValue({ accessToken: "tok" });
    vi.stubGlobal("fetch", mocks.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("GA4 Admin: a hung call aborts and surfaces as 'temporarily unavailable'", async () => {
    const hang = hangUntilTimeout();
    const client = createGa4AdminClient({ userId: "u", ga4AccountId: "a" });

    const error = await settle(client.getUserInfoEmail(), hang.fire);

    expect(error).toBeInstanceOf(Ga4AdminApiError);
    expect(error).toMatchObject({
      status: 0,
      message: "Google Analytics Admin API is temporarily unavailable.",
    });
    expect(hang.requestedMs).toEqual([30_000]);
    expect(hang.signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("GA4 Data: a hung runReport aborts and surfaces as 'temporarily unavailable'", async () => {
    const hang = hangUntilTimeout();
    const client = createGa4DataClient({
      userId: "u",
      ga4AccountId: "a",
      propertyId: "properties/123",
    });

    const error = await settle(
      client.runReport({
        dateRanges: [{ startDate: "2026-07-01", endDate: "2026-07-28" }],
        dimensions: [{ name: "hostName" }],
        metrics: [{ name: "sessions" }],
        offset: "0",
        limit: "100",
        orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
        keepEmptyRows: false,
        returnPropertyQuota: true,
      }),
      hang.fire,
    );

    expect(error).toBeInstanceOf(Ga4DataApiError);
    expect(error).toMatchObject({ status: 0 });
    expect(hang.requestedMs).toEqual([30_000]);
  });

  it("GSC: a hung call aborts and surfaces as a status-0 GscApiError", async () => {
    const hang = hangUntilTimeout();
    const client = createGscClient({ userId: "u" });

    const error = await settle(client.listSites(), hang.fire);

    expect(error).toBeInstanceOf(GscApiError);
    expect(error).toMatchObject({
      status: 0,
      message: "Search Console did not respond in time. Retry shortly.",
    });
    expect(hang.requestedMs).toEqual([30_000]);
    expect(hang.signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("GSC: headers arrive but the body stalls -> still a status-0 GscApiError", async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    mocks.fetch.mockImplementation((_input, init) =>
      Promise.resolve(
        new Response(stallingBody(init?.signal), { status: 200 }),
      ),
    );

    const error = await settle(
      createGscClient({ userId: "u" }).listSites(),
      () => controller.abort(new DOMException("timed out", "TimeoutError")),
    );

    expect(error).toBeInstanceOf(GscApiError);
    expect(error).toMatchObject({
      status: 0,
      message: "Search Console did not respond in time. Retry shortly.",
    });
  });

  it.each([401, 500])(
    "GSC: a %i whose error body stalls -> status-0 GscApiError, not the HTTP status",
    async (status) => {
      const controller = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      mocks.fetch.mockImplementation((_input, init) =>
        Promise.resolve(new Response(stallingBody(init?.signal), { status })),
      );

      const error = await settle(
        createGscClient({ userId: "u" }).listSites(),
        () => controller.abort(new DOMException("timed out", "TimeoutError")),
      );

      expect(error).toBeInstanceOf(GscApiError);
      expect(error).toMatchObject({
        status: 0,
        message: "Search Console did not respond in time. Retry shortly.",
      });
    },
  );

  it("GSC: a 401 with a readable body keeps its HTTP status", async () => {
    mocks.fetch.mockResolvedValue(new Response("denied", { status: 401 }));
    await expect(
      createGscClient({ userId: "u" }).listSites(),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("GA4 Data: a 403 whose error body stalls -> status-0 Ga4DataApiError", async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    mocks.fetch.mockImplementation((_input, init) =>
      Promise.resolve(
        new Response(stallingBody(init?.signal), { status: 403 }),
      ),
    );
    const client = createGa4DataClient({
      userId: "u",
      ga4AccountId: "a",
      propertyId: "properties/123",
    });

    const error = await settle(
      client.runReport({
        dateRanges: [{ startDate: "2026-07-01", endDate: "2026-07-28" }],
        dimensions: [{ name: "hostName" }],
        metrics: [{ name: "sessions" }],
        offset: "0",
        limit: "100",
        orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
        keepEmptyRows: false,
        returnPropertyQuota: true,
      }),
      () => controller.abort(new DOMException("timed out", "TimeoutError")),
    );

    expect(error).toBeInstanceOf(Ga4DataApiError);
    expect(error).toMatchObject({ status: 0 });
  });

  it("GSC: non-timeout network errors still propagate unchanged", async () => {
    const boom = new TypeError("fetch failed");
    mocks.fetch.mockRejectedValue(boom);
    await expect(createGscClient({ userId: "u" }).listSites()).rejects.toBe(
      boom,
    );
  });

  it("does not touch the timeout when the call completes", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ siteEntry: [] }));
    await expect(createGscClient({ userId: "u" }).listSites()).resolves.toEqual(
      [],
    );
  });
});
