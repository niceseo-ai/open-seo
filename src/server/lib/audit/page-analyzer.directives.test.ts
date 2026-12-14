/**
 * Directive parsing that the cheerio parity oracle still gets wrong
 * (case-sensitive name/rel/type, first-robots-only). Asserted on analyzeHtml
 * directly so those oracle bugs cannot fail the regression.
 */
import { describe, expect, it } from "vitest";
import { analyzeHtml } from "@/server/lib/audit/page-analyzer";

const PAGE_URL = "https://example.com/a";

function analyze(html: string) {
  return analyzeHtml(html, PAGE_URL, 200, 0);
}

describe("analyzeHtml crawler directives", () => {
  it("reads a mixed-case robots meta", () => {
    const analysis = analyze(
      `<meta name="Robots" content="noindex, nofollow">`,
    );
    expect(analysis.robotsMeta).toBe("noindex, nofollow");
  });

  it("reads googlebot and bingbot noindex directives", () => {
    expect(
      analyze(`<meta name="googlebot" content="noindex">`).robotsMeta,
    ).toBe("noindex");
    expect(analyze(`<meta name="BingBot" content="noindex">`).robotsMeta).toBe(
      "noindex",
    );
  });

  it("joins every non-empty crawler directive instead of keeping the first", () => {
    const analysis = analyze(`<head>
      <meta name="robots" content="index">
      <meta name="robots" content="noindex">
      <meta name="Googlebot" content="nofollow">
      <meta name="bingbot" content="  ">
      <meta name="bingbot">
    </head>`);
    expect(analysis.robotsMeta).toBe("index, noindex, nofollow");
  });

  it("preserves a single robots content value verbatim", () => {
    expect(
      analyze(`<meta name="robots" content="index,  follow">`).robotsMeta,
    ).toBe("index,  follow");
    expect(analyze(`<meta name="robots" content="">`).robotsMeta).toBe("");
    expect(analyze(`<meta name="robots">`).robotsMeta).toBeNull();
  });

  it("trims a padded directive name", () => {
    expect(
      analyze(`<meta name="  Googlebot  " content="noindex">`).robotsMeta,
    ).toBe("noindex");
  });
});

describe("analyzeHtml description, canonical, and JSON-LD case", () => {
  it("reads a mixed-case description and keeps the first one", () => {
    const analysis = analyze(`<head>
      <meta name="Description" content="  First description  ">
      <meta name="description" content="Second">
    </head>`);
    expect(analysis.metaDescription).toBe("First description");
  });

  it("reads a mixed-case canonical and a canonical with extra rel tokens", () => {
    expect(
      analyze(`<link rel="Canonical" href="https://example.com/a">`).canonical,
    ).toBe("https://example.com/a");
    expect(
      analyze(`<link rel="canonical noopener" href="https://example.com/a">`)
        .canonical,
    ).toBe("https://example.com/a");
  });

  it("keeps the first canonical URL", () => {
    const analysis = analyze(`<head>
      <link rel="Canonical" href="https://example.com/a">
      <link rel="canonical" href="https://example.com/b">
    </head>`);
    expect(analysis.canonical).toBe("https://example.com/a");
  });

  it("reads alternate hreflang when rel is mixed-case or multi-token", () => {
    const analysis = analyze(`<head>
      <link rel="Alternate" hreflang="en" href="/en">
      <link rel="alternate stylesheet" hreflang="de" href="/de">
    </head>`);
    expect(analysis.hreflangTags).toEqual(["en", "de"]);
  });

  it("detects JSON-LD with a mixed-case type and a charset parameter", () => {
    expect(
      analyze(`<script type="Application/LD+JSON">{"@type":"Article"}</script>`)
        .hasStructuredData,
    ).toBe(true);
    expect(
      analyze(
        `<script type="application/ld+json; charset=utf-8">{"@type":"Article"}</script>`,
      ).hasStructuredData,
    ).toBe(true);
    expect(
      analyze(`<script type="text/javascript">var x = 1;</script>`)
        .hasStructuredData,
    ).toBe(false);
  });

  it("still reads the lowercase single-tag form unchanged", () => {
    const analysis = analyze(`<head>
      <meta name="description" content="A description.">
      <meta name="robots" content="index, follow">
      <link rel="canonical" href="https://example.com/a">
      <script type="application/ld+json">{"@type":"WebPage"}</script>
    </head>`);
    expect(analysis.metaDescription).toBe("A description.");
    expect(analysis.robotsMeta).toBe("index, follow");
    expect(analysis.canonical).toBe("https://example.com/a");
    expect(analysis.hasStructuredData).toBe(true);
  });
});
