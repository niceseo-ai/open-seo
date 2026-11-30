import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCrawlHostGuard } from "@/server/lib/audit/url-policy";
import { crawlPage } from "@/server/workflows/site-audit-workflow-helpers";
import { crawl, harnessHostGuard } from "../../../badseo/scripts/run-audit";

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

const html = (body: string) =>
  new Response(
    `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`,
    {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    },
  );

/**
 * Contract for every crawlPage caller outside the Worker: the badseo audit
 * harness must hand crawlPage (and discoverUrls) a real host guard. A missing
 * guard throws inside crawlPage and every page records status 0.
 */
describe("badseo run-audit harness host guard", () => {
  const origin = "http://localhost:8787";
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== origin) {
          return Promise.reject(new Error(`off-origin fetch: ${url.href}`));
        }
        switch (url.pathname) {
          case "/robots.txt":
            return Promise.resolve(
              new Response(`User-agent: *\nSitemap: ${origin}/sitemap.xml`, {
                status: 200,
              }),
            );
          case "/sitemap.xml":
            return Promise.resolve(
              new Response(
                `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/orphan</loc></url></urlset>`,
                { status: 200, headers: { "content-type": "application/xml" } },
              ),
            );
          case "/":
            return Promise.resolve(
              html(
                `<a href="/about">About</a><a href="http://169.254.169.254/latest/meta-data">x</a>`,
              ),
            );
          default:
            return Promise.resolve(html("<p>page</p>"));
        }
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("crawls the local target (linked and sitemap-only pages) with real statuses", async () => {
    const { pages, completed } = await crawl(origin);

    expect(completed).toBe(true);
    expect(
      Object.fromEntries(pages.map((page) => [page.url, page.statusCode])),
    ).toEqual({
      [`${origin}/`]: 200,
      [`${origin}/about`]: 200,
      [`${origin}/orphan`]: 200,
    });
    const fetched = vi
      .mocked(fetch)
      .mock.calls.map(([input]) =>
        String(input instanceof Request ? input.url : input),
      );
    expect(fetched.every((url) => url.startsWith(`${origin}/`))).toBe(true);
  });

  it("allows only the harness target origin", async () => {
    const guard = harnessHostGuard(origin);
    await expect(guard(`${origin}/x`)).resolves.toBe(true);
    await expect(guard("http://169.254.169.254/")).resolves.toBe(false);
    await expect(guard("http://localhost:9999/")).resolves.toBe(false);
  });
});
