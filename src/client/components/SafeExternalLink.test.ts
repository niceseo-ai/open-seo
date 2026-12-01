import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SafeExternalLink } from "@/client/components/SafeExternalLink";
import { PromptExplorerResults } from "@/client/features/ai-search/components/PromptExplorerResults";
import { SerpAnalysisCard } from "@/client/features/keywords/components/SerpAnalysisCard";

const anchors = (html: string) => html.match(/<a[\s>]/g)?.length ?? 0;

const UNSAFE_URLS = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "  javascript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "ftp://example.com/file",
  "not a url",
  "",
];

function render(url: string, extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    createElement(SafeExternalLink, {
      url,
      label: "Example",
      className: "link",
      ...extra,
    }),
  );
}

describe("SafeExternalLink (F18)", () => {
  it("renders an https URL as a noreferrer _blank link", () => {
    const html = render("https://example.com/a?b=1");
    expect(html).toContain('href="https://example.com/a?b=1"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain("Example");
  });

  it("renders http URLs too", () => {
    expect(render("http://example.com/")).toContain(
      'href="http://example.com/"',
    );
  });

  it.each(UNSAFE_URLS)("never emits a link for %j", (url) => {
    const html = render(url);
    expect(anchors(html)).toBe(0);
    expect(html).not.toContain("href=");
    expect(html).toContain("<span");
    expect(html).toContain("Example");
  });

  it("escapes a hostile label instead of injecting markup", () => {
    const html = renderToStaticMarkup(
      createElement(SafeExternalLink, {
        url: "javascript:alert(1)",
        label: "<img src=x onerror=alert(1)>",
        className: "link",
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("passes title and custom children to the link, and shows only the label when unsafe", () => {
    const safe = render("https://example.com/", {
      title: "tip",
      children: createElement("b", null, "custom body"),
    });
    expect(safe).toContain('title="tip"');
    expect(safe).toContain("<b>custom body</b>");
    expect(safe).not.toContain("Example");

    const unsafe = render("javascript:alert(1)", {
      title: "tip",
      children: createElement("b", null, "custom body"),
    });
    expect(unsafe).toContain('title="tip"');
    expect(unsafe).not.toContain("custom body");
    expect(unsafe).toContain("Example");
  });
});

describe("F18 call sites route untrusted URLs through SafeExternalLink", () => {
  it("PromptExplorerResults: a javascript: citation is not linked, an https one is", () => {
    const html = renderToStaticMarkup(
      createElement(PromptExplorerResults, {
        result: {
          prompt: "p",
          highlightBrand: null,
          fetchedAt: "2026-11-30T00:00:00Z",
          results: [
            {
              status: "success" as const,
              model: "chat_gpt",
              modelName: "m",
              text: "",
              citations: [
                {
                  url: "javascript:alert(document.cookie)",
                  domain: null,
                  title: "Evil",
                  matchedBrand: false,
                },
                {
                  url: "https://example.com/source",
                  domain: "example.com",
                  title: "Good",
                  matchedBrand: true,
                },
              ],
              fanOutQueries: [],
              brandMentioned: null,
              outputTokens: null,
              webSearch: true,
            },
          ],
        },
      }),
    );
    expect(html).toContain("Evil");
    expect(html).toContain("Good");
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="https://example.com/source"');
    expect(anchors(html)).toBe(1);
  });

  it("SerpAnalysisCard: a javascript: result is not linked, an https one is", () => {
    const item = {
      description: "",
      etv: null,
      estimatedPaidTrafficCost: null,
      referringDomains: null,
      backlinks: null,
      isNew: false,
      rankChange: null,
    };
    const html = renderToStaticMarkup(
      createElement(SerpAnalysisCard, {
        items: [
          {
            ...item,
            rank: 1,
            title: "Evil",
            url: "javascript:alert(1)",
            domain: "evil",
          },
          {
            ...item,
            rank: 2,
            title: "Good",
            url: "https://example.com/p",
            domain: "example.com",
          },
        ],
        loading: false,
        page: 0,
        pageSize: 10,
        onPageChange: () => undefined,
      }),
    );
    expect(html).toContain("Evil");
    expect(html).toContain('href="https://example.com/p"');
    expect(html).not.toContain("javascript:");
    expect(anchors(html)).toBe(1);
  });

  // IssuesView rows are collapsed behind useState and BrandLookup's cell sits
  // inside a router-bound table, so neither renders under react-dom/server.
  it.each([
    "src/client/features/audit/results/IssuesView.tsx",
    "src/client/features/ai-search/components/BrandLookupCitationTables.tsx",
    "src/client/features/ai-search/components/PromptExplorerResults.tsx",
    "src/client/features/keywords/components/SerpAnalysisCard.tsx",
  ])("%s has no raw <a> element and imports SafeExternalLink", (file) => {
    const source = readFileSync(
      new URL(`../../../${file}`, import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/<a[\s>]/);
    expect(source).toContain("SafeExternalLink");
  });
});
