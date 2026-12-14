import { describe, expect, it } from "vitest";
import { buildRankCheckResult } from "@/server/lib/dataforseo/serp";

// Shape of the live Dec 9 2026 DataForSEO result for "bakeries kelowna"
// (desktop): every organic row is google.com with a google.com/goto link, and
// the real site is only in breadcrumb.
function wrapped(rank: number, breadcrumb: string) {
  return {
    type: "organic",
    rank_group: rank,
    domain: "google.com",
    url: "https://google.com/goto?url=opaque-token",
    breadcrumb,
  };
}

describe("buildRankCheckResult google.com/goto wrapped results", () => {
  it("matches the client on breadcrumb when DataForSEO reports google.com", () => {
    const result = buildRankCheckResult(
      {
        keywordId: "kw-1",
        keyword: "bakeries kelowna",
        targetDomain: "millcreekbakery.ca",
      },
      [
        wrapped(1, "Reddit · r/kelowna"),
        wrapped(2, "https://www.tripadvisor.ca › Restaurants"),
        wrapped(4, "https://www.millcreekbakery.ca"),
      ],
    );
    expect(result.position).toBe(4);
    expect(result.url).toBe("https://www.millcreekbakery.ca");
  });

  it("unwraps www.google.com when the breadcrumb is an absolute URL", () => {
    const result = buildRankCheckResult(
      {
        keywordId: "kw-1",
        keyword: "bakeries kelowna",
        targetDomain: "millcreekbakery.ca",
      },
      [
        wrapped(1, "Reddit · r/kelowna"),
        {
          ...wrapped(4, "https://www.millcreekbakery.ca"),
          domain: "www.google.com",
        },
      ],
    );
    expect(result.position).toBe(4);
    expect(result.url).toBe("https://www.millcreekbakery.ca");
  });

  it("does not throw on a schemeless breadcrumb token", () => {
    const items = [
      { ...wrapped(1, ":::"), domain: "www.google.com" },
      {
        ...wrapped(2, "www.millcreekbakery.ca › menu"),
        domain: "www.google.com",
      },
    ];
    const rank = () =>
      buildRankCheckResult(
        {
          keywordId: "kw-1",
          keyword: "bakeries kelowna",
          targetDomain: "millcreekbakery.ca",
        },
        items,
      );
    expect(rank).not.toThrow();
    expect(rank()).toMatchObject({
      position: 2,
      url: "https://www.millcreekbakery.ca",
    });
  });
});
