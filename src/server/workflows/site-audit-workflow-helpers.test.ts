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

  it("cancels a redirect body instead of leaving the connection open", async () => {
    let cancelled = false;
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 301, headers: { location: "/next" } },
      ),
    );

    const page = await crawlPage(
      "https://example.com/old",
      0,
      false,
      vi.fn().mockResolvedValue(true),
    );

    expect(page).toMatchObject({
      statusCode: 301,
      redirectUrl: "https://example.com/next",
    });
    expect(cancelled).toBe(true);
  });

  it("cancels a non-HTML body instead of leaving the connection open", async () => {
    let cancelled = false;
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/pdf" } },
      ),
    );

    const page = await crawlPage(
      "https://example.com/file.pdf",
      0,
      false,
      vi.fn().mockResolvedValue(true),
    );

    expect(page).toMatchObject({ statusCode: 200, isHtml: false });
    expect(cancelled).toBe(true);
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

  it("rejects www., scheme-changed, port-changed and invalid URLs (strict origin)", async () => {
    for (const target of ["http://example.com", "http://127.0.0.1:8787"]) {
      const guard = harnessHostGuard(target);
      const host = new URL(target).host;
      const hostname = new URL(target).hostname;
      await expect(guard(`${target}/page`)).resolves.toBe(true);
      await expect(guard(`http://www.${host}/`)).resolves.toBe(false);
      await expect(guard(`https://${host}/`)).resolves.toBe(false);
      await expect(guard(`http://${hostname}:8080/`)).resolves.toBe(false);
      await expect(guard("not a url")).resolves.toBe(false);
      await expect(guard(`ftp://${host}/`)).resolves.toBe(false);
    }
  });
});

describe("badseo run-audit harness never crawls origin aliases", () => {
  const origin = "http://example.com";
  const aliases = [
    "http://www.example.com/",
    "https://example.com/",
    "http://example.com:8080/",
  ];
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
                `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
                  `${origin}/from-sitemap`,
                  ...aliases.map((a) => `${a}sitemap-alias`),
                ]
                  .map((u) => `<url><loc>${u}</loc></url>`)
                  .join("")}</urlset>`,
                { status: 200, headers: { "content-type": "application/xml" } },
              ),
            );
          case "/":
            return Promise.resolve(
              html(
                [`/about`, ...aliases.map((a) => `${a}link-alias`)]
                  .map((u) => `<a href="${u}">x</a>`)
                  .join(""),
              ),
            );
          default:
            return Promise.resolve(html("<p>page</p>"));
        }
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("crawls exact-origin links and sitemap pages, never www./scheme/port aliases", async () => {
    const { pages, completed } = await crawl(origin);

    expect(completed).toBe(true);
    expect(pages.map((page) => page.url).toSorted()).toEqual([
      `${origin}/`,
      `${origin}/about`,
      `${origin}/from-sitemap`,
    ]);
    const fetched = vi
      .mocked(fetch)
      .mock.calls.map(([input]) =>
        String(input instanceof Request ? input.url : input),
      );
    expect(fetched.every((url) => new URL(url).origin === origin)).toBe(true);
  });
});
