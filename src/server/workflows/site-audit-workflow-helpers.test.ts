import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCrawlHostGuard } from "@/server/lib/audit/url-policy";
import { crawlPage } from "@/server/workflows/site-audit-workflow-helpers";

describe("crawlPage fetch-time SSRF guard (F10)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("never fetches a URL whose host the guard rejects, and records an error page", async () => {
    const isHostAllowed = vi.fn().mockResolvedValue(false);

    const page = await crawlPage(
      "https://a.attacker.example/admin",
      1,
      false,
      isHostAllowed,
    );

    expect(isHostAllowed).toHaveBeenCalledWith(
      "https://a.attacker.example/admin",
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(page).toMatchObject({
      url: "https://a.attacker.example/admin",
      statusCode: 0,
      fetchClass: "error",
      redirectUrl: null,
      crawlDepth: 1,
      inSitemap: false,
    });
  });

  it("blocks a public name resolving to a private address end to end (real guard, injected resolver)", async () => {
    const guard = createCrawlHostGuard(
      vi.fn().mockResolvedValue(["::ffff:169.254.169.254"]),
    );

    const page = await crawlPage("https://rebind.example/", 0, true, guard);

    expect(fetch).not.toHaveBeenCalled();
    expect(page).toMatchObject({ statusCode: 0, fetchClass: "error" });
  });

  it("fetches normally when the guard allows the host", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("gone", { status: 404 }));

    const page = await crawlPage(
      "https://example.com/missing",
      2,
      true,
      vi.fn().mockResolvedValue(true),
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(page).toMatchObject({ statusCode: 404, fetchClass: "ok" });
  });
});
