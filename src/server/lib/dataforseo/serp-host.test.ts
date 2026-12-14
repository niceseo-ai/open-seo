import { describe, expect, it } from "vitest";
import {
  hostMatchesTarget,
  isGoogleWrapperDomain,
  normalizedHost,
  unwrapGoogleBreadcrumb,
} from "@/server/lib/dataforseo/serp-host";

const rejectedBreadcrumbs = [
  "javascript://example.com/%0aalert(1)",
  "data://example.com/,<script>alert(1)</script>",
  "file://example.com/etc/passwd",
  "http+evil://example.com/a",
  "ftp://example.com/a",
  "http:example.com",
  "https:example.com",
  "https://user:pass@example.com/",
  "/example.com/path",
  "//example.com/path",
  "../example.com/path",
  "../example.com",
  "./example.com",
  "...",
  "a..b",
];

describe("unwrapGoogleBreadcrumb", () => {
  it.each(rejectedBreadcrumbs)("rejects %s", (token) => {
    expect(unwrapGoogleBreadcrumb(token)).toBeNull();
  });

  it("accepts schemeless host:port tokens", () => {
    expect(unwrapGoogleBreadcrumb("www.example.com:8080")).toEqual({
      domain: "www.example.com",
      url: "https://www.example.com:8080",
    });
    expect(unwrapGoogleBreadcrumb("example.com:443/path")).toEqual({
      domain: "example.com",
      url: "https://example.com:443/path",
    });
  });

  it("strips one trailing FQDN dot and keeps query and fragment", () => {
    expect(unwrapGoogleBreadcrumb("example.com.")).toEqual({
      domain: "example.com",
      url: "https://example.com.",
    });
    expect(unwrapGoogleBreadcrumb("www.example.com.")).toEqual({
      domain: "www.example.com",
      url: "https://www.example.com.",
    });
    expect(
      unwrapGoogleBreadcrumb("https://www.example.com./path?q=1#section"),
    ).toEqual({
      domain: "www.example.com",
      url: "https://www.example.com./path?q=1#section",
    });
    expect(
      unwrapGoogleBreadcrumb("example.com:443/path?q=1#section › more"),
    ).toEqual({
      domain: "example.com",
      url: "https://example.com:443/path?q=1#section",
    });
  });
});

describe("normalizedHost and hostMatchesTarget", () => {
  it("trims, lowercases, drops a trailing port, www, and FQDN dots", () => {
    expect(normalizedHost("  WWW.Example.COM:443  ")).toBe("example.com");
    expect(normalizedHost("www.example.com.")).toBe("example.com");
    expect(normalizedHost("example.com...")).toBe("example.com");
  });

  it("converts Unicode IDN hostnames to punycode", () => {
    expect(normalizedHost("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizedHost("www.bücher.example.")).toBe("xn--bcher-kva.example");
    expect(hostMatchesTarget("bücher.example", "xn--bcher-kva.example")).toBe(
      true,
    );
    expect(
      hostMatchesTarget("www.bücher.example.", "xn--bcher-kva.example"),
    ).toBe(true);
    expect(hostMatchesTarget("xn--bcher-kva.example", "bücher.example")).toBe(
      true,
    );
  });

  it("fails closed on empty, dot-only, and broken hosts", () => {
    expect(hostMatchesTarget("www.", "")).toBe(false);
    expect(hostMatchesTarget("www.", "www.")).toBe(false);
    expect(hostMatchesTarget("anything.com.", "")).toBe(false);
    expect(hostMatchesTarget("", "example.com")).toBe(false);
    expect(hostMatchesTarget("   ", "example.com")).toBe(false);
    expect(hostMatchesTarget(".example.com", "example.com")).toBe(false);
    expect(hostMatchesTarget("example..com", "example.com")).toBe(false);
    expect(hostMatchesTarget("a..b", "a..b")).toBe(false);
    expect(hostMatchesTarget("...", "example.com")).toBe(false);
  });

  it("still matches www, trailing-dot, port, and whitespace variants", () => {
    expect(hostMatchesTarget("www.example.com", "example.com")).toBe(true);
    expect(hostMatchesTarget("example.com", "www.example.com")).toBe(true);
    expect(hostMatchesTarget("example.com.", "example.com")).toBe(true);
    expect(hostMatchesTarget("anything.com.", "anything.com")).toBe(true);
    expect(hostMatchesTarget("  Example.COM:443  ", "example.com")).toBe(true);
    expect(hostMatchesTarget("blog.example.com", "example.com")).toBe(true);
    expect(hostMatchesTarget("notexample.com", "example.com")).toBe(false);
    expect(hostMatchesTarget("example.com.evil.com", "example.com")).toBe(
      false,
    );
  });
});

describe("isGoogleWrapperDomain", () => {
  it.each([
    "google.com",
    "www.google.com",
    "google.com.",
    "GOOGLE.CA",
    "google.ca",
    "www.google.co.uk",
    "www.google.co.uk.",
    "www.google.com.au",
  ])("matches %s", (domain) => {
    expect(isGoogleWrapperDomain(domain)).toBe(true);
  });

  it.each([
    "notgoogle.com",
    "google.com.evil.com",
    "www.google.com.evil.com",
    "google.co.uk.evil.com",
    "",
    null,
    undefined,
  ])("does not match %s", (domain) => {
    expect(isGoogleWrapperDomain(domain)).toBe(false);
  });
});
