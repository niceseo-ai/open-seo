import { describe, expect, it } from "vitest";
import { getSafeExternalUrl } from "@/client/lib/safeUrl";
import { formatUrlForDisplay, resolveUrlHref } from "./url";

describe("table URL helpers", () => {
  it("formats URLs without scroll-to-text fragments", () => {
    expect(
      formatUrlForDisplay("https://example.com/a%20b?q=one#:~:text=needle"),
    ).toBe("https://example.com/a b?q=one");
  });

  it("keeps normal hashes and query strings in display labels", () => {
    expect(formatUrlForDisplay("https://example.com/path?q=1#section")).toBe(
      "https://example.com/path?q=1#section",
    );
  });

  it("falls back to raw display text for invalid URLs", () => {
    expect(formatUrlForDisplay("/relative/path")).toBe("/relative/path");
  });

  it("resolves relative URLs against a base domain", () => {
    expect(resolveUrlHref("/pricing", "example.com")).toBe(
      "https://example.com/pricing",
    );
    expect(resolveUrlHref("docs", "example.com")).toBe(
      "https://example.com/docs",
    );
  });

  it("rejects unsafe absolute URL schemes", () => {
    expect(resolveUrlHref("javascript:alert(1)", "example.com")).toBeNull();
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "vbscript:msgbox(1)",
    "http+evil://example.com/a",
    "http:example.com",
    "https:example.com",
    "https:/example.com",
    "https:\\\\evil.com",
    "https://user:pass@example.com/a",
    "https://user@example.com/",
    "https://safe.com\n.evil.com",
    "https://example.com\t.evil.com",
    "",
  ])("rejects unsafe href %j", (value) => {
    expect(getSafeExternalUrl(value)).toBeNull();
    expect(resolveUrlHref(value, "example.com")).toBeNull();
  });

  it("does not treat a non-URL string as an absolute link", () => {
    expect(getSafeExternalUrl("not a url")).toBeNull();
  });

  it("keeps a normal https URL and resolves a site-relative path", () => {
    expect(getSafeExternalUrl("https://example.com/a?b=1")).toBe(
      "https://example.com/a?b=1",
    );
    expect(resolveUrlHref("/pricing", "example.com")).toBe(
      "https://example.com/pricing",
    );
    expect(resolveUrlHref("https://example.com/docs", "example.com")).toBe(
      "https://example.com/docs",
    );
  });
});
