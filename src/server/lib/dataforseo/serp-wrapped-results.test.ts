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

  it("reads a schemeless breadcrumb on www.google.com", () => {
    const result = buildRankCheckResult(
      {
        keywordId: "kw-1",
        keyword: "bakeries kelowna",
        targetDomain: "millcreekbakery.ca",
      },
      [wrapped(4, "www.millcreekbakery.ca › Menu")],
    );
    // wrapped() hardcodes domain google.com; this case uses www.google.com.
    const wwwGoogle = buildRankCheckResult(
      {
        keywordId: "kw-1",
        keyword: "bakeries kelowna",
        targetDomain: "www.millcreekbakery.ca:443",
      },
      [
        {
          type: "organic",
          rank_group: 4,
          domain: "www.google.com",
          url: "https://www.google.com/goto?url=opaque-token",
          breadcrumb: "www.millcreekbakery.ca › Menu",
        },
      ],
    );
    expect(result.position).toBe(4);
    expect(result.url).toBe("https://www.millcreekbakery.ca");
    expect(wwwGoogle.position).toBe(4);
    expect(wwwGoogle.url).toBe("https://www.millcreekbakery.ca");
  });

  it("matches apex results when the tracked domain still has www", () => {
    const result = buildRankCheckResult(
      {
        keywordId: "kw-1",
        keyword: "alpha",
        targetDomain: "www.example.com",
      },
      [
        {
          type: "organic",
          rank_group: 4,
          domain: "example.com.",
          url: "https://example.com/",
        },
      ],
    );
    expect(result.position).toBe(4);
    expect(result.url).toBe("https://example.com/");
  });

  it("does not treat a lookalike host as the tracked domain", () => {
    const result = buildRankCheckResult(
      {
        keywordId: "kw-1",
        keyword: "alpha",
        targetDomain: "example.com",
      },
      [
        {
          type: "organic",
          rank_group: 2,
          domain: "notexample.com",
          url: "https://notexample.com/",
        },
      ],
    );
    expect(result.position).toBeNull();
  });
});
