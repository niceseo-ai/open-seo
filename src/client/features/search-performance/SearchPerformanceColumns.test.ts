import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  formatCount,
  formatCtr,
  formatPosition,
  StrikingPageCell,
} from "./SearchPerformanceColumns";

describe("search performance number formatters", () => {
  it("formats finite metrics", () => {
    expect(formatCount(1200)).toBe("1,200");
    expect(formatCtr(0.256)).toBe("25.6%");
    expect(formatPosition(3.14)).toBe("3.1");
  });

  it("does not render NaN or Infinity", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatCount(value)).toBe("-");
      expect(formatCtr(value)).toBe("-");
      expect(formatPosition(value)).toBe("-");
    }
  });
});

describe("striking-distance page links", () => {
  it("links a canonical https page and drops an unsafe one", () => {
    const render = (page: string) =>
      renderToStaticMarkup(createElement(StrikingPageCell, { page }));

    const safe = render("https://example.com/pricing");
    expect(safe).toContain('href="https://example.com/pricing"');

    const unsafe = render("https://user:pass@example.com/a");
    expect(unsafe).not.toContain("href=");
    expect(unsafe).not.toContain("<a ");
    expect(render("http+evil://example.com/a")).not.toContain("href=");
    expect(render("http:example.com")).not.toContain("href=");
  });
});
