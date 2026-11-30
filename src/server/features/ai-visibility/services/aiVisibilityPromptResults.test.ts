import { describe, expect, it } from "vitest";
import {
  extractPromptResults,
  formatPromptResultLines,
} from "./aiVisibilityPromptResults";

const run = {
  runId: "run_1",
  completedAt: "2026-09-20T00:00:00.000Z",
  promptSetVersion: 3,
};

function success(overrides: Record<string, unknown> = {}) {
  return {
    status: "success",
    model: "chatgpt",
    text: "Try Acme Plumbing.",
    citations: [
      {
        url: "https://acme.com/",
        domain: "acme.com",
        title: null,
        matchedBrand: true,
      },
    ],
    brandMentioned: true,
    ...overrides,
  };
}

function detailWith(prompts: unknown[]) {
  return JSON.stringify({ prompts });
}

describe("extractPromptResults", () => {
  it("returns one row per question and model with a summary from the rows", () => {
    const detail = detailWith([
      {
        promptId: "p1",
        prompt: "best plumber",
        results: [
          success({
            nameProbability: 0.92,
            nameSource: "jev",
            nameUnsure: false,
          }),
          success({
            model: "claude",
            brandMentioned: false,
            citations: [{ url: "https://x.com/" }],
          }),
        ],
      },
      {
        promptId: "p2",
        prompt: "cheap plumber",
        results: [success({ model: "claude" })],
      },
    ]);

    const results = extractPromptResults(detail, run);

    expect(results).toMatchObject({ measured: true, ...run });
    expect(results.rows[0]).toEqual({
      promptId: "p1",
      prompt: "best plumber",
      model: "chatgpt",
      status: "success",
      brandMentioned: true,
      nameProbability: 0.92,
      nameSource: "jev",
      nameUnsure: false,
      error: null,
      citations: [
        {
          domain: "acme.com",
          url: "https://acme.com/",
          title: null,
          matchedBrand: true,
        },
      ],
      answer: "Try Acme Plumbing.",
      answerTruncated: false,
    });
    // nameProbability absent on older runs, missing citation fields -> null
    expect(results.rows[1]).toMatchObject({
      nameProbability: null,
      nameSource: null,
      nameUnsure: null,
      citations: [
        {
          domain: null,
          url: "https://x.com/",
          title: null,
          matchedBrand: null,
        },
      ],
    });
    expect(results.summary).toEqual({
      questionsChecked: 2,
      questionsWithBrand: 2,
      questionsUndecided: 0,
      namedByModel: { chatgpt: 1, claude: 1 },
      undecidedByModel: { chatgpt: 0, claude: 0 },
    });
    expect(formatPromptResultLines(results).slice(0, 3)).toEqual([
      "Prompt results (run run_1):",
      "- best plumber: named by chatgpt",
      "- cheap plumber: named by claude",
    ]);
  });

  it("keeps null brandMentioned and error rows as not measured, never false", () => {
    const detail = detailWith([
      {
        promptId: "p1",
        prompt: "q1",
        results: [success({ brandMentioned: null })],
      },
      {
        promptId: "p2",
        prompt: "q2",
        results: [
          {
            status: "error",
            model: "gemini",
            errorCode: "UPSTREAM_ERROR",
            message: "boom",
          },
        ],
      },
      {
        promptId: "p3",
        prompt: "q3",
        error: "Prompt explorer failed",
        results: [],
      },
      { promptId: "p4", prompt: "q4", results: [] },
    ]);

    const results = extractPromptResults(detail, run);

    expect(
      results.rows.map((row) => [row.status, row.brandMentioned, row.error]),
    ).toEqual([
      ["success", null, null],
      ["error", null, "boom"],
      ["error", null, "Prompt explorer failed"],
      ["not_measured", null, null],
    ]);
    expect(results.summary).toEqual({
      questionsChecked: 0,
      questionsWithBrand: 0,
      questionsUndecided: 1,
      namedByModel: { chatgpt: 0, gemini: 0 },
      undecidedByModel: { chatgpt: 1, gemini: 0 },
    });
    expect(formatPromptResultLines(results)).toContain(
      "- q1: undecided (name check unavailable for chatgpt)",
    );
    expect(formatPromptResultLines(results)).toContain("- q2: not measured");
  });

  it("never reads an undecided engine as not named next to a decided one", () => {
    const undecided = {
      brandMentioned: null,
      nameSource: "matcher_fallback",
      nameUnsure: true,
    };
    const detail = detailWith([
      {
        promptId: "p1",
        prompt: "no engine named it, one undecided",
        results: [
          success({ brandMentioned: false, nameSource: "jev" }),
          success({ model: "claude", ...undecided }),
        ],
      },
      {
        promptId: "p2",
        prompt: "one engine named it, one undecided",
        results: [success(), success({ model: "claude", ...undecided })],
      },
      {
        promptId: "p3",
        prompt: "decided not named",
        results: [success({ brandMentioned: false, nameSource: "jev" })],
      },
    ]);

    const results = extractPromptResults(detail, run);

    // p1 is not counted as checked-and-not-named; p2 still counts as named.
    expect(results.summary).toEqual({
      questionsChecked: 2,
      questionsWithBrand: 1,
      questionsUndecided: 1,
      namedByModel: { chatgpt: 1, claude: 0 },
      undecidedByModel: { chatgpt: 0, claude: 2 },
    });
    expect(formatPromptResultLines(results).slice(1, 4)).toEqual([
      "- no engine named it, one undecided: undecided (name check unavailable for claude)",
      "- one engine named it, one undecided: named by chatgpt",
      "- decided not named: named by none",
    ]);
  });

  it.each([
    null,
    "",
    "not json",
    '{"source":"dataforseo_llm_mentions"}',
    '{"prompts":"x"}',
  ])(
    "reads missing or old-format detail %j as not measured without throwing",
    (detail) => {
      const results = extractPromptResults(detail, run);
      expect(results).toMatchObject({ measured: false, rows: [] });
      expect(formatPromptResultLines(results)).toEqual([
        "Prompt results (run run_1): not measured",
      ]);
    },
  );

  it("cuts the answer at exactly 1,500 characters", () => {
    const rowFor = (text: string) =>
      extractPromptResults(
        detailWith([
          { promptId: "p1", prompt: "q", results: [success({ text })] },
        ]),
        run,
      ).rows[0];

    expect(rowFor("a".repeat(1500))).toMatchObject({
      answer: "a".repeat(1500),
      answerTruncated: false,
    });
    expect(rowFor("a".repeat(1501))).toMatchObject({
      answer: "a".repeat(1500),
      answerTruncated: true,
    });
  });

  it("exposes stored answers and citations to text-only readers without changing their evidence", () => {
    const results = extractPromptResults(
      detailWith([
        {
          promptId: "p1",
          prompt: "best plumber",
          results: [
            success({
              text: 'Try Another Plumbing.\nQuoted: "best"',
              brandMentioned: false,
            }),
            success({
              model: "claude",
              text: "x".repeat(1501),
              brandMentioned: null,
            }),
            {
              status: "error",
              model: "gemini",
              message: "Unavailable",
              text: "Do not expose failed answer",
            },
          ],
        },
        { promptId: "p2", prompt: "unmeasured question", results: [] },
      ]),
      run,
    );
    const before = JSON.stringify(results);
    const lines = formatPromptResultLines(results);
    const rows = JSON.parse(lines.at(-1)!);
    expect(rows[0]).toMatchObject({
      promptId: "p1",
      model: "chatgpt",
      status: "success",
      brandMentioned: false,
      answer: 'Try Another Plumbing.\nQuoted: "best"',
      citations: [{ url: "https://acme.com/", matchedBrand: true }],
    });
    expect(rows[1]).toMatchObject({
      model: "claude",
      answer: "x".repeat(1500),
      answerTruncated: true,
      brandMentioned: null,
    });
    expect(rows[2]).toMatchObject({
      status: "error",
      answer: null,
      error: "Unavailable",
    });
    expect(rows[3]).toMatchObject({
      status: "not_measured",
      answer: null,
      brandMentioned: null,
    });
    expect(lines.join("\n")).not.toContain("Do not expose failed answer");
    expect(JSON.stringify(results)).toBe(before);
  });
});
