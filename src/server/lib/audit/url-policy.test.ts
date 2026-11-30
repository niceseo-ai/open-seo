import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppError } from "@/server/lib/errors";
import {
  createCrawlHostGuard,
  hostnameResolvesToBlockedAddress,
  isBlockedIpAddress,
  isCrawlableUrl,
  normalizeAndValidateStartUrl,
  resolveStartUrlRedirects,
} from "@/server/lib/audit/url-policy";

describe("normalizeAndValidateStartUrl", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adds https when protocol is missing and strips hash", async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: "93.184.216.34" }],
          }),
          {
            status: 200,
            headers: { "content-type": "application/dns-json" },
          },
        ),
      ),
    );

    await expect(
      normalizeAndValidateStartUrl("example.com/path#section"),
    ).resolves.toBe("https://example.com/path");
  });

  it("blocks localhost-like targets", async () => {
    await expect(
      normalizeAndValidateStartUrl("http://localhost:3000"),
    ).rejects.toMatchObject({
      code: "CRAWL_TARGET_BLOCKED",
    } satisfies Partial<AppError>);
  });

  it("blocks private ip targets", async () => {
    await expect(
      normalizeAndValidateStartUrl("http://192.168.0.10"),
    ).rejects.toMatchObject({
      code: "CRAWL_TARGET_BLOCKED",
    } satisfies Partial<AppError>);
  });

  it("rejects invalid URL input", async () => {
    await expect(
      normalizeAndValidateStartUrl("not a url"),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    } satisfies Partial<AppError>);
  });
});

const dnsOk = () =>
  new Response(
    JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
    {
      status: 200,
      headers: { "content-type": "application/dns-json" },
    },
  );
const redirect = (location: string) =>
  new Response(null, { status: 301, headers: { location } });

describe("resolveStartUrlRedirects", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Route probe fetches by URL; DoH lookups always resolve clean. */
  function stubFetch(routes: Record<string, () => Response>) {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("dns-query")) return Promise.resolve(dnsOk());
      const route = routes[url];
      return route
        ? Promise.resolve(route())
        : Promise.resolve(new Response(null, { status: 200 }));
    });
  }

  it("follows a cross-domain redirect to the real origin", async () => {
    stubFetch({
      "https://example.net/": () => redirect("https://example.com/"),
    });
    await expect(
      resolveStartUrlRedirects("https://example.net/"),
    ).resolves.toBe("https://example.com/");
  });

  it("follows an apex-to-www redirect chain", async () => {
    stubFetch({
      "https://example.com/": () => redirect("https://www.example.com/"),
    });
    await expect(
      resolveStartUrlRedirects("https://example.com/"),
    ).resolves.toBe("https://www.example.com/");
  });

  it("returns the original URL when the site does not redirect", async () => {
    stubFetch({});
    await expect(
      resolveStartUrlRedirects("https://example.com/"),
    ).resolves.toBe("https://example.com/");
  });

  it("returns the last URL when the probe fails", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("network down"));
    await expect(
      resolveStartUrlRedirects("https://example.com/"),
    ).resolves.toBe("https://example.com/");
  });

  it("stops after the hop limit on a redirect loop", async () => {
    stubFetch({
      "https://a.example/": () => redirect("https://b.example/"),
      "https://b.example/": () => redirect("https://a.example/"),
    });
    await expect(
      resolveStartUrlRedirects("https://a.example/"),
    ).resolves.toMatch(/^https:\/\/(a|b)\.example\/$/);
  });

  it("rejects redirects into blocked targets", async () => {
    stubFetch({
      "https://example.com/": () => redirect("http://192.168.0.10/"),
    });
    await expect(
      resolveStartUrlRedirects("https://example.com/"),
    ).rejects.toMatchObject({
      code: "CRAWL_TARGET_BLOCKED",
    } satisfies Partial<AppError>);
  });
});

describe("isBlockedIpAddress", () => {
  it.each([
    ["loopback", "127.0.0.1"],
    ["loopback /8", "127.255.255.254"],
    ["10/8", "10.0.0.5"],
    ["172.16/12 low", "172.16.0.1"],
    ["172.16/12 high", "172.31.255.255"],
    ["192.168/16", "192.168.1.1"],
    ["link-local / cloud metadata", "169.254.169.254"],
    ["CGNAT low", "100.64.0.1"],
    ["CGNAT high", "100.127.255.255"],
    ["this-network", "0.0.0.0"],
    ["multicast/reserved", "240.0.0.1"],
    ["IPv6 loopback", "::1"],
    ["IPv6 unspecified", "::"],
    ["IPv6 link-local", "fe80::1"],
    ["IPv6 link-local top", "febf::1"],
    ["IPv6 unique-local fc", "fc00::1"],
    ["IPv6 unique-local fd", "fd12:3456::1"],
    ["IPv6 multicast", "ff02::1"],
    ["IPv4-mapped dotted", "::ffff:10.0.0.5"],
    ["IPv4-mapped hex", "::ffff:a00:5"],
    ["IPv4-mapped metadata", "::ffff:169.254.169.254"],
    ["IPv4-mapped fully expanded", "0:0:0:0:0:ffff:a00:5"],
    ["IPv4-mapped loopback", "::ffff:7f00:1"],
    ["IPv4-compatible", "::10.0.0.5"],
    ["NAT64 of a private v4", "64:ff9b::a00:5"],
    ["6to4 of a private v4", "2002:a00:5::1"],
    ["malformed IPv6 fails safe", "zz::1"],
  ])("blocks %s (%s)", (_name, address) => {
    expect(isBlockedIpAddress(address)).toBe(true);
  });

  it.each([
    ["Google DNS", "8.8.8.8"],
    ["Cloudflare DNS", "1.1.1.1"],
    ["just below 172.16/12", "172.15.255.255"],
    ["just above 172.16/12", "172.32.0.1"],
    ["just below CGNAT", "100.63.255.255"],
    ["just above CGNAT", "100.128.0.1"],
    ["public IPv6", "2606:4700:4700::1111"],
    ["IPv4-mapped public", "::ffff:8.8.8.8"],
    ["NAT64 of a public v4", "64:ff9b::808:808"],
    ["6to4 of a public v4", "2002:808:808::1"],
  ])("allows %s (%s)", (_name, address) => {
    expect(isBlockedIpAddress(address)).toBe(false);
  });
});

describe("hostnameResolvesToBlockedAddress", () => {
  it("blocks a public hostname that resolves to a private address", async () => {
    const resolve = vi.fn().mockResolvedValue(["10.0.0.5"]);
    await expect(
      hostnameResolvesToBlockedAddress("a.attacker.example", resolve),
    ).resolves.toBe(true);
    expect(resolve).toHaveBeenCalledWith("a.attacker.example");
  });

  it("blocks when any one answer is private (mixed public + metadata)", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValue(["93.184.216.34", "169.254.169.254"]);
    await expect(
      hostnameResolvesToBlockedAddress("rebind.example", resolve),
    ).resolves.toBe(true);
  });

  it("blocks a hostname that resolves to an IPv4-mapped IPv6 private address", async () => {
    const resolve = vi.fn().mockResolvedValue(["::ffff:10.0.0.5"]);
    await expect(
      hostnameResolvesToBlockedAddress("mapped.example", resolve),
    ).resolves.toBe(true);
  });

  it("allows a hostname that resolves only to public addresses", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValue(["93.184.216.34", "2606:2800:220:1::248"]);
    await expect(
      hostnameResolvesToBlockedAddress("example.com", resolve),
    ).resolves.toBe(false);
  });

  it("fails closed when the resolver errors or returns nothing", async () => {
    await expect(
      hostnameResolvesToBlockedAddress(
        "down.example",
        vi.fn().mockRejectedValue(new Error("doh down")),
      ),
    ).resolves.toBe(true);
    await expect(
      hostnameResolvesToBlockedAddress(
        "nx.example",
        vi.fn().mockResolvedValue([]),
      ),
    ).resolves.toBe(true);
  });

  it("does not resolve IP literals", async () => {
    const resolve = vi.fn();
    await expect(
      hostnameResolvesToBlockedAddress("10.0.0.5", resolve),
    ).resolves.toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });
});

const dohAnswer = (type: number, data: string) =>
  new Response(JSON.stringify({ Status: 0, Answer: [{ type, data }] }), {
    status: 200,
  });

const dnsStatus = (status: number) => () =>
  Promise.resolve(
    new Response(JSON.stringify({ Status: status }), { status: 200 }),
  );

describe("default DoH resolver", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A answers; AAAA gets the given (failing or empty) response. */
  function stubA(aData: string, aaaa: () => Promise<Response>) {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("type=AAAA")) return aaaa();
      return Promise.resolve(dohAnswer(1, aData));
    });
  }

  const aaaaFailures: [string, () => Promise<Response>][] = [
    [
      "timeout",
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    ],
    ["network error", () => Promise.reject(new TypeError("fetch failed"))],
    ["HTTP 503", () => Promise.resolve(new Response("", { status: 503 }))],
    ["SERVFAIL", dnsStatus(2)],
    ["REFUSED", dnsStatus(5)],
  ];

  it.each(aaaaFailures)(
    "fails closed on a public A record when the AAAA lookup hits %s",
    async (_label, aaaa) => {
      stubA("93.184.216.34", aaaa);
      await expect(
        normalizeAndValidateStartUrl("https://example.com/"),
      ).rejects.toMatchObject({
        code: "CRAWL_TARGET_BLOCKED",
      } satisfies Partial<AppError>);
      await expect(
        createCrawlHostGuard()("https://example.com/"),
      ).resolves.toBe(false);
    },
  );

  it("fails closed when the A lookup fails but AAAA is public", async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.includes("type=AAAA")
        ? Promise.resolve(dohAnswer(28, "2606:4700::1111"))
        : dnsStatus(2)();
    });
    await expect(createCrawlHostGuard()("https://example.com/")).resolves.toBe(
      false,
    );
  });

  it("still blocks a private A record when the AAAA lookup fails", async () => {
    stubA("10.0.0.5", () => Promise.reject(new Error("timeout")));
    await expect(
      normalizeAndValidateStartUrl("https://a.attacker.example/"),
    ).rejects.toMatchObject({
      code: "CRAWL_TARGET_BLOCKED",
    } satisfies Partial<AppError>);
  });

  it("allows a public A record with a valid empty NOERROR AAAA answer", async () => {
    stubA("93.184.216.34", dnsStatus(0));
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).resolves.toBe("https://example.com/");
    await expect(createCrawlHostGuard()("https://example.com/")).resolves.toBe(
      true,
    );
  });

  it("blocks a name that is NXDOMAIN for both families", async () => {
    vi.mocked(fetch).mockImplementation(dnsStatus(3));
    await expect(createCrawlHostGuard()("https://gone.example/")).resolves.toBe(
      false,
    );
  });

  it("blocks a private AAAA (IPv4-mapped) answer", async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      return Promise.resolve(
        url.includes("type=AAAA")
          ? dohAnswer(28, "::ffff:a00:5")
          : new Response(JSON.stringify({ Status: 0, Answer: [] }), {
              status: 200,
            }),
      );
    });
    await expect(
      normalizeAndValidateStartUrl("https://mapped.attacker.example/"),
    ).rejects.toMatchObject({ code: "CRAWL_TARGET_BLOCKED" });
  });
});

describe("createCrawlHostGuard", () => {
  it("blocks a link host that resolves to a private address", async () => {
    const resolve = vi.fn().mockResolvedValue(["10.0.0.5"]);
    const allowed = createCrawlHostGuard(resolve);
    await expect(allowed("https://a.attacker.example/page")).resolves.toBe(
      false,
    );
  });

  it("allows a host that resolves to a public address", async () => {
    const allowed = createCrawlHostGuard(
      vi.fn().mockResolvedValue(["93.184.216.34"]),
    );
    await expect(allowed("https://example.com/page")).resolves.toBe(true);
  });

  it("caches no approval: a host that rebinds to a private address is refused on its next fetch", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(["93.184.216.34"])
      .mockResolvedValueOnce(["10.0.0.5"])
      .mockResolvedValueOnce(["169.254.169.254"]);
    const allowed = createCrawlHostGuard(resolve);
    await expect(allowed("https://rebind.example/a")).resolves.toBe(true);
    await expect(allowed("https://rebind.example/b")).resolves.toBe(false);
    await expect(allowed("https://REBIND.example/c")).resolves.toBe(false);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("rejects private and metadata IP literals without a lookup", async () => {
    const resolve = vi.fn();
    const allowed = createCrawlHostGuard(resolve);
    await expect(allowed("http://10.0.0.5/")).resolves.toBe(false);
    await expect(
      allowed("http://169.254.169.254/latest/meta-data"),
    ).resolves.toBe(false);
    await expect(allowed("http://[::ffff:10.0.0.5]/")).resolves.toBe(false);
    await expect(allowed("http://[fd00::1]/")).resolves.toBe(false);
    await expect(allowed("http://localhost/")).resolves.toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("allows a public IP literal without a lookup", async () => {
    const resolve = vi.fn();
    await expect(
      createCrawlHostGuard(resolve)("http://93.184.216.34/"),
    ).resolves.toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("fails closed on resolver errors or empty answers, and rejects unparseable URLs", async () => {
    await expect(
      createCrawlHostGuard(vi.fn().mockRejectedValue(new Error("down")))(
        "https://example.com/",
      ),
    ).resolves.toBe(false);
    await expect(
      createCrawlHostGuard(vi.fn().mockResolvedValue([]))(
        "https://internal-only.example/",
      ),
    ).resolves.toBe(false);
    await expect(createCrawlHostGuard(vi.fn())("not a url")).resolves.toBe(
      false,
    );
  });
});

describe("isCrawlableUrl", () => {
  it("stays synchronous: blocks IPv4-mapped and hex-form private literals", () => {
    expect(isCrawlableUrl("http://[::ffff:7f00:1]/")).toBe(false);
    expect(isCrawlableUrl("http://[64:ff9b::a00:5]/")).toBe(false);
    expect(isCrawlableUrl("javascript:alert(1)")).toBe(false);
    expect(isCrawlableUrl("https://example.com/")).toBe(true);
  });
});
