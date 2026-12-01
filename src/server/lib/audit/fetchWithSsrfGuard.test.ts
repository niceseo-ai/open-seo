import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCrawlHostGuard,
  fetchWithSsrfGuard,
} from "@/server/lib/audit/url-policy";

const redirect = (location: string) =>
  new Response(null, { status: 301, headers: { location } });

const requestUrl = (input: RequestInfo | URL) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;

describe("fetchWithSsrfGuard", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const requested = () =>
    vi.mocked(fetch).mock.calls.map(([input]) => requestUrl(input));

  it("checks every redirect hop before requesting it and never follows into a private target", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      redirect("http://169.254.169.254/latest/meta-data"),
    );
    const isHostAllowed = vi.fn().mockResolvedValue(true);

    await expect(
      fetchWithSsrfGuard(
        "https://example.com/robots.txt",
        {},
        { isHostAllowed },
      ),
    ).resolves.toBeNull();
    expect(requested()).toEqual(["https://example.com/robots.txt"]);
    expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({
      redirect: "manual",
    });
  });

  it("re-resolves a redirect hop, so a host that rebinds mid-chain is refused before the request", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(redirect("/next"));
    const guard = createCrawlHostGuard(
      vi
        .fn()
        .mockResolvedValueOnce(["93.184.216.34"])
        .mockResolvedValueOnce(["10.0.0.5"]),
    );

    await expect(
      fetchWithSsrfGuard(
        "https://rebind.example/sitemap.xml",
        {},
        { isHostAllowed: guard },
      ),
    ).resolves.toBeNull();
    expect(requested()).toEqual(["https://rebind.example/sitemap.xml"]);
  });

  it("does not request anything when DNS cannot be resolved (fail closed)", async () => {
    await expect(
      fetchWithSsrfGuard(
        "https://unresolved.example/robots.txt",
        {},
        {
          isHostAllowed: createCrawlHostGuard(
            vi.fn().mockRejectedValue(new Error("doh down")),
          ),
        },
      ),
    ).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a hop that allowUrl rejects before requesting it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      redirect("https://other.example/sitemap.xml"),
    );
    await expect(
      fetchWithSsrfGuard(
        "https://example.com/sitemap.xml",
        {},
        {
          allowUrl: (u) => u.startsWith("https://example.com/"),
          isHostAllowed: vi.fn().mockResolvedValue(true),
        },
      ),
    ).resolves.toBeNull();
    expect(requested()).toEqual(["https://example.com/sitemap.xml"]);
  });

  it("follows validated hops and returns the final response and URL", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(redirect("https://www.example.com/robots.txt"))
      .mockResolvedValueOnce(new Response("User-agent: *", { status: 200 }));
    const isHostAllowed = vi.fn().mockResolvedValue(true);

    const result = await fetchWithSsrfGuard(
      "https://example.com/robots.txt",
      {},
      { isHostAllowed },
    );

    expect(result?.url).toBe("https://www.example.com/robots.txt");
    await expect(result?.response.text()).resolves.toBe("User-agent: *");
    expect(isHostAllowed).toHaveBeenCalledTimes(2);
  });

  it("gives up on an endless redirect loop", async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(redirect("https://example.com/loop")),
    );
    await expect(
      fetchWithSsrfGuard(
        "https://example.com/loop",
        {},
        { isHostAllowed: vi.fn().mockResolvedValue(true) },
      ),
    ).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(6);
  });
});
