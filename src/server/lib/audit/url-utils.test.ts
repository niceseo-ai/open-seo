import { describe, expect, it } from "vitest";
import {
  canonicalUrlKey,
  detectUrlTemplate,
  getOrigin,
  isSameOrigin,
  normalizeUrl,
} from "@/server/lib/audit/url-utils";

describe("normalizeUrl", () => {
  it("normalizes host/query/hash, preserves trailing slash", () => {
    const value = normalizeUrl(
      "https://Example.COM/path/?b=2&a=1#section",
      "https://fallback.com",
    );

    expect(value).toBe("https://example.com/path/?a=1&b=2");
  });

  it("preserves a trailing slash on path-only URLs", () => {
    // A trailing slash is the canonical form on most CMSes; stripping it would
    // rewrite the canonical URL into its own redirect source and cause a loop.
    expect(normalizeUrl("https://example.com/services/")).toBe(
      "https://example.com/services/",
    );
  });

  it("preserves the absence of a trailing slash", () => {
    expect(normalizeUrl("https://example.com/services")).toBe(
      "https://example.com/services",
    );
  });

  it("returns null for unsupported protocol", () => {
    expect(normalizeUrl("mailto:test@example.com")).toBeNull();
  });

  it("folds a trailing DNS dot and drops userinfo so the public page is one key", () => {
    expect(
      normalizeUrl("https://user:secret@Example.COM./path/?b=2&a=1#section"),
    ).toBe("https://example.com/path/?a=1&b=2");
  });

  it("rejects an all-dot hostname", () => {
    expect(normalizeUrl("https://./a")).toBeNull();
    expect(normalizeUrl("https://../a")).toBeNull();
  });
});

describe("canonicalUrlKey", () => {
  it("treats www and non-www as equal", () => {
    expect(canonicalUrlKey("https://www.example.com/")).toBe(
      canonicalUrlKey("https://example.com/"),
    );
  });

  it("treats http and https as equal", () => {
    expect(canonicalUrlKey("http://example.com/")).toBe(
      canonicalUrlKey("https://example.com/"),
    );
  });

  it("keeps the trailing-slash distinction in the path", () => {
    expect(canonicalUrlKey("https://example.com/services")).not.toBe(
      canonicalUrlKey("https://example.com/services/"),
    );
  });

  it("treats a trailing DNS dot and embedded userinfo as the same page", () => {
    expect(canonicalUrlKey("https://www.example.com./services")).toBe(
      canonicalUrlKey("https://user:secret@example.com/services"),
    );
  });

  it("does not collapse an explicit http port 443 into default https", () => {
    expect(canonicalUrlKey("http://www.example.com.:443/services")).toBe(
      "http://example.com:443/services",
    );
    expect(canonicalUrlKey("http://example.com:443/services")).not.toBe(
      canonicalUrlKey("https://example.com/services"),
    );
    expect(canonicalUrlKey("http://example.com:80/services")).toBe(
      canonicalUrlKey("https://example.com/services"),
    );
    expect(canonicalUrlKey("http://example.com:8080/services")).toBe(
      canonicalUrlKey("https://example.com:8080/services"),
    );
  });
});

describe("isSameOrigin", () => {
  it("accepts www host equivalence", () => {
    expect(
      isSameOrigin("https://www.example.com/products", "https://example.com"),
    ).toBe(true);
  });

  it("allows http to https upgrade on default ports", () => {
    expect(isSameOrigin("https://example.com/page", "http://example.com")).toBe(
      true,
    );
  });

  it("rejects mismatched hosts", () => {
    expect(isSameOrigin("https://example.org", "https://example.com")).toBe(
      false,
    );
  });

  it("treats a trailing DNS dot as the same host, including www", () => {
    expect(
      isSameOrigin("https://www.example.com./page", "https://example.com"),
    ).toBe(true);
    expect(
      isSameOrigin("https://example.com./page", "http://example.com"),
    ).toBe(true);
  });

  it("does not treat http on port 443 as the https default origin", () => {
    expect(
      isSameOrigin("https://example.com/page", "http://example.com:443"),
    ).toBe(false);
  });

  it("rejects all-dot hostnames instead of folding them together", () => {
    expect(isSameOrigin("https://./a", "https://./a")).toBe(false);
    expect(isSameOrigin("https://../a", "https://../a")).toBe(false);
    expect(isSameOrigin("https://./a", "https://../a")).toBe(false);
    expect(isSameOrigin("https://./a", "https://example.com")).toBe(false);
  });
});

describe("detectUrlTemplate", () => {
  it("maps dynamic path segments", () => {
    expect(detectUrlTemplate("/blog/2026-03-01/my-great-post")).toBe(
      "/blog/:date/:slug",
    );
  });

  it("maps numeric id segments", () => {
    expect(detectUrlTemplate("/products/12345")).toBe("/products/:id");
  });
});

describe("getOrigin", () => {
  it("returns URL origin", () => {
    expect(getOrigin("https://example.com:8080/path?q=1")).toBe(
      "https://example.com:8080",
    );
  });

  it("strips a trailing DNS root dot so robots.txt matches the crawled host", () => {
    const normalized = normalizeUrl("https://example.com./path");
    expect(normalized).toBe("https://example.com/path");
    expect(getOrigin("https://example.com./path")).toBe("https://example.com");
    expect(getOrigin("https://example.com./path")).toBe(
      new URL(normalized ?? "").origin,
    );
  });

  it("rejects an all-dot hostname the same way an invalid URL fails", () => {
    expect(() => getOrigin("https://./a")).toThrow(TypeError);
    expect(() => getOrigin("https://../a")).toThrow(TypeError);
  });
});
