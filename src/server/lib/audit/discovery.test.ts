import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverUrls } from "@/server/lib/audit/discovery";

const requestUrl = (input: RequestInfo | URL) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;

const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location } });

/** Every non-DoH URL the runtime would connect to, including auto-followed hops. */
let connected: string[] = [];

/**
 * Emulates fetch(): `redirect: "manual"` returns the 3xx as is; any other mode
 * follows Location internally like the real runtime, so code that forgets
 * "manual" is caught connecting to the redirect target.
 */
function stubNetwork(
  dnsAnswer: (hostname: string) => string | undefined,
  route: (url: URL) => Response,
) {
  vi.mocked(fetch).mockImplementation((input, init) => {
    let url = new URL(requestUrl(input));
    if (url.hostname === "cloudflare-dns.com") {
      const isA = url.searchParams.get("type") === "A";
      const ip = isA ? dnsAnswer(url.searchParams.get("name") ?? "") : null;
      const answer = ip ? [{ type: 1, data: ip }] : [];
      return Promise.resolve(
        new Response(JSON.stringify({ Status: 0, Answer: answer })),
      );
    }
    for (let hop = 0; hop < 10; hop++) {
      connected.push(url.toString());
      const response = route(url);
      const location = response.headers.get("location");
      if (init?.redirect === "manual" || !location) {
        return Promise.resolve(response);
      }
      url = new URL(location, url);
    }
    return Promise.reject(new TypeError("redirect loop"));
  });
}

const routes =
  (table: Record<string, () => Response>) =>
  (url: URL): Response =>
    table[url.toString()]?.() ?? new Response("", { status: 404 });

describe("discoverUrls SSRF guard on robots.txt and sitemap redirects", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    connected = [];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not follow a robots.txt redirect into a private address", async () => {
    stubNetwork(
      () => "93.184.216.34",
      routes({
        "https://example.com/robots.txt": () =>
          redirect("http://169.254.169.254/latest/meta-data"),
      }),
    );

    const result = await discoverUrls("https://example.com", 10);

    expect(result.robotsText).toBeNull();
    expect(connected).not.toContain("http://169.254.169.254/latest/meta-data");
    expect(
      vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          requestUrl(input).startsWith("https://example.com/"),
        )
        .every(([, init]) => init?.redirect === "manual"),
    ).toBe(true);
  });

  it("does not follow a sitemap redirect to a name that resolves privately", async () => {
    stubNetwork(
      (name) =>
        name === "intranet.example.com" ? "10.0.0.5" : "93.184.216.34",
      routes({
        "https://example.com/robots.txt": () =>
          new Response("Sitemap: https://example.com/sitemap.xml"),
        "https://example.com/sitemap.xml": () =>
          redirect("https://intranet.example.com/sitemap.xml"),
      }),
    );

    const result = await discoverUrls("https://example.com", 10);

    expect(result.urls).toEqual([]);
    expect(connected).not.toContain("https://intranet.example.com/sitemap.xml");
  });

  it("does not request a same-origin sitemap hop once its host rebinds to a private address", async () => {
    let lookups = 0;
    // Public for robots.txt + the first sitemap request, private after.
    stubNetwork(
      () => (lookups++ < 2 ? "93.184.216.34" : "10.0.0.5"),
      routes({
        "https://example.com/sitemap.xml": () => redirect("/real-sitemap.xml"),
      }),
    );

    await discoverUrls("https://example.com", 10);

    expect(connected).toContain("https://example.com/sitemap.xml");
    expect(connected).not.toContain("https://example.com/real-sitemap.xml");
  });

  it("still discovers pages through validated same-origin redirects", async () => {
    stubNetwork(
      () => "93.184.216.34",
      routes({
        "https://example.com/sitemap.xml": () =>
          redirect("https://example.com/sitemap_index.xml"),
        "https://example.com/sitemap_index.xml": () =>
          new Response(
            "<?xml version='1.0'?><urlset><url><loc>https://example.com/a</loc></url></urlset>",
            { headers: { "content-type": "application/xml" } },
          ),
      }),
    );

    const result = await discoverUrls("https://example.com", 10);

    expect(result.urls).toEqual(["https://example.com/a"]);
  });
});

describe("discoverUrls robots.txt body cap", () => {
  const capBytes = 500 * 1024;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the first 500 KiB and stops reading a larger robots.txt", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    chunk.fill(0x0a);
    const totalBytes = capBytes + 128 * 1024;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalBytes) {
          controller.close();
          return;
        }
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });

    const result = await discoverUrls(
      "https://example.com",
      10,
      async (url) => {
        if (url.endsWith("/robots.txt")) {
          return {
            response: new Response(stream, { status: 200 }),
            url,
          };
        }
        return null;
      },
    );

    expect(result.robotsText?.length).toBe(capBytes);
    // One extra chunk may already be queued when cancel runs. The full body
    // is larger than that, so a read-everything implementation fails here.
    expect(pulled).toBeGreaterThan(capBytes);
    expect(pulled).toBeLessThan(totalBytes);
  });
});

describe("discoverUrls sitemap non-OK body", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cancels a non-OK sitemap response body", async () => {
    let cancels = 0;
    const result = await discoverUrls(
      "https://example.com",
      10,
      async (url) => {
        if (!url.endsWith("/sitemap.xml")) return null;
        return {
          url,
          response: new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("<html>no</html>"));
              },
              cancel() {
                cancels += 1;
              },
            }),
            { status: 404, headers: { "content-type": "text/html" } },
          ),
        };
      },
    );

    expect(result.urls).toEqual([]);
    expect(cancels).toBe(1);
  });
});
