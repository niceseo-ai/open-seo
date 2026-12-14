import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CpcCell,
  DeviceUrlCell,
  DifficultyCell,
  VolumeCell,
} from "./RankTrackingTableParts";

const anchors = (html: string) => html.match(/<a[\s>]/g)?.length ?? 0;

describe("DeviceUrlCell", () => {
  it("links a normal ranking path on the project domain", () => {
    const html = renderToStaticMarkup(
      createElement(DeviceUrlCell, {
        domain: "example.com",
        result: {
          position: 3,
          previousPosition: 5,
          rankingUrl: "/pricing",
          serpFeatures: [],
        },
      }),
    );
    expect(html).toContain('href="https://example.com/pricing"');
    expect(anchors(html)).toBe(1);
  });

  it.each([
    "http+evil://example.com/a",
    "http:example.com",
    "javascript:alert(1)",
    "https://user:pass@example.com/a",
    "https://safe.com\n.evil.com",
  ])("does not emit an href for %j", (rankingUrl) => {
    const html = renderToStaticMarkup(
      createElement(DeviceUrlCell, {
        domain: "example.com",
        result: {
          position: 1,
          previousPosition: null,
          rankingUrl,
          serpFeatures: [],
        },
      }),
    );
    expect(anchors(html)).toBe(0);
    expect(html).not.toContain("href=");
  });
});

describe("rank tracking number cells", () => {
  it("does not render NaN or Infinity", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const html = [
        renderToStaticMarkup(createElement(CpcCell, { value })),
        renderToStaticMarkup(createElement(VolumeCell, { value })),
        renderToStaticMarkup(createElement(DifficultyCell, { value })),
      ].join("\n");
      expect(html).not.toMatch(/NaN|Infinity/);
      expect(html).toContain("-");
    }
    expect(
      renderToStaticMarkup(createElement(CpcCell, { value: 1.2 })),
    ).toContain("$1.20");
  });
});
