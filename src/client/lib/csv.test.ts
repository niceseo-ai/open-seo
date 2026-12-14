import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { buildCsv, csvFixed } from "./csv";

describe("buildCsv", () => {
  it("rounds decimal numbers to at most two places", () => {
    const csv = buildCsv(
      ["Page", "Traffic", "Keywords"],
      [["/tools", 1250.321954, 4]],
    );

    expect(csv).toContain('"1250.32"');
    expect(csv).toContain('"4"');
  });

  it("keeps formula-injection protection for string cells", () => {
    const csv = buildCsv(["Value"], [['=HYPERLINK("evil")']]);

    expect(csv).toContain('"\'=HYPERLINK(""evil"")"');
  });

  it("prefixes formula cells that hide behind spaces or control characters", () => {
    const csv = buildCsv(
      ["Value"],
      [[' =HYPERLINK("evil")'], ["\t=cmd"], ["+cmd"], ["-cmd"], ["@cmd"]],
    );

    expect(csv).toContain(`"' =HYPERLINK(""evil"")"`);
    expect(csv).toContain("'\t=cmd");
    expect(csv).toContain("'+cmd");
    expect(csv).toContain("'-cmd");
    expect(csv).toContain("'@cmd");
  });

  it("sanitizes formula-like headers", () => {
    const csv = buildCsv(["=cmd"], [["ok"]]);
    expect(csv.startsWith(`"'=cmd"`)).toBe(true);
  });

  it("round-trips quotes and newlines inside a cell", () => {
    const note = 'he said "hi"\nnext';
    const csv = buildCsv(["Note"], [[note]]);
    const parsed = Papa.parse<Record<string, string>>(csv, {
      header: true,
      delimiter: ",",
    });

    expect(parsed.errors).toEqual([]);
    expect(parsed.data[0]?.Note).toBe(note);
  });

  it("does not emit NaN or Infinity", () => {
    const csv = buildCsv(
      ["N"],
      [[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]],
    );

    expect(csv).not.toMatch(/NaN|Infinity/);
    expect(csvFixed(Number.NaN, 2)).toBe("");
    expect(csvFixed(Number.POSITIVE_INFINITY, 2)).toBe("");
    expect(csvFixed(1.5, 2)).toBe("1.50");
  });
});
