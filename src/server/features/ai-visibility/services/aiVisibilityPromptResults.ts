import { z } from "zod";
import { PROMPT_EXPLORER_MODELS } from "@/types/schemas/ai-search";

export const PROMPT_RESULT_ANSWER_MAX_CHARS = 1500;

// Stored run detail is our own JSON, but older runs predate fields such as
// nameProbability, so every field is optional and a bad shape reads as
// "not measured" instead of throwing.
const storedCitationSchema = z.object({
  url: z.string().nullish(),
  domain: z.string().nullish(),
  title: z.string().nullish(),
  matchedBrand: z.boolean().nullish(),
});

const storedModelResultSchema = z.object({
  status: z.string().nullish(),
  model: z.string().nullish(),
  text: z.string().nullish(),
  message: z.string().nullish(),
  citations: z.array(storedCitationSchema).nullish(),
  brandMentioned: z.boolean().nullish(),
  nameProbability: z.number().nullish(),
  nameUnsure: z.boolean().nullish(),
  nameSource: z.string().nullish(),
});

const storedDetailSchema = z.object({
  sweep: z.string().nullish(),
  models: z.array(z.string()).nullish(),
  prompts: z.array(
    z.object({
      promptId: z.string(),
      prompt: z.string(),
      error: z.string().nullish(),
      results: z.array(storedModelResultSchema).nullish(),
    }),
  ),
});

export type PromptResultRow = {
  promptId: string;
  prompt: string;
  model: string | null;
  status: "success" | "error" | "not_measured";
  brandMentioned: boolean | null;
  nameProbability: number | null;
  nameSource: string | null;
  nameUnsure: boolean | null;
  error: string | null;
  citations: Array<{
    domain: string | null;
    url: string | null;
    title: string | null;
    matchedBrand: boolean | null;
  }>;
  answer: string | null;
  answerTruncated: boolean;
};

export type PromptResults = {
  measured: boolean;
  runId: string;
  completedAt: string | null;
  promptSetVersion: number | null;
  rows: PromptResultRow[];
  summary: {
    /** Questions with a decided verdict (named or not named). */
    questionsChecked: number;
    questionsWithBrand: number;
    /** Questions no engine named while a name check was undecided. */
    questionsUndecided: number;
    namedByModel: Record<string, number>;
    undecidedByModel: Record<string, number>;
  };
};

export type NameVerdict = "named" | "not_named" | "undecided" | "no_answer";

/**
 * One question's verdict across its engines. An answer whose name check was
 * undecided (brandMentioned null) beats "not named", so a Jev outage never
 * reads as a visibility drop; it never counts as named either.
 */
export function nameVerdict(
  answers: ReadonlyArray<{
    status?: string | null;
    brandMentioned?: boolean | null;
  }>,
): NameVerdict {
  const flags = answers
    .filter((answer) => answer.status === "success")
    .map((answer) => answer.brandMentioned ?? null);
  if (flags.length === 0) return "no_answer";
  if (flags.includes(true)) return "named";
  return flags.includes(null) ? "undecided" : "not_named";
}

function emptyRow(
  prompt: { promptId: string; prompt: string },
  status: "error" | "not_measured",
  error: string | null,
): PromptResultRow {
  return {
    promptId: prompt.promptId,
    prompt: prompt.prompt,
    model: null,
    status,
    brandMentioned: null,
    nameProbability: null,
    nameSource: null,
    nameUnsure: null,
    error,
    citations: [],
    answer: null,
    answerTruncated: false,
  };
}

function toRow(
  prompt: { promptId: string; prompt: string },
  result: z.infer<typeof storedModelResultSchema>,
): PromptResultRow {
  const success = result.status === "success";
  const text = success ? (result.text ?? null) : null;
  return {
    promptId: prompt.promptId,
    prompt: prompt.prompt,
    model: result.model ?? null,
    status: success ? "success" : "error",
    // Never coerce an unmeasured answer to "not named".
    brandMentioned: success ? (result.brandMentioned ?? null) : null,
    nameProbability: success ? (result.nameProbability ?? null) : null,
    nameSource: success ? (result.nameSource ?? null) : null,
    nameUnsure: success ? (result.nameUnsure ?? null) : null,
    error: success ? null : (result.message ?? "Model check failed"),
    citations: (result.citations ?? []).map((citation) => ({
      domain: citation.domain ?? null,
      url: citation.url ?? null,
      title: citation.title ?? null,
      matchedBrand: citation.matchedBrand ?? null,
    })),
    answer: text?.slice(0, PROMPT_RESULT_ANSWER_MAX_CHARS) ?? null,
    answerTruncated: (text?.length ?? 0) > PROMPT_RESULT_ANSWER_MAX_CHARS,
  };
}

function parseDetail(detail: string | null) {
  if (!detail) return null;
  try {
    const parsed = storedDetailSchema.safeParse(JSON.parse(detail));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Per-question, per-model rows from a stored ai_visibility_runs.detail. */
export function extractPromptResults(
  detail: string | null,
  run: {
    runId: string;
    completedAt: string | null;
    promptSetVersion: number | null;
  },
): PromptResults {
  const parsed = parseDetail(detail);
  const rows =
    parsed?.prompts.flatMap((prompt) => {
      if (prompt.error) return [emptyRow(prompt, "error", prompt.error)];
      const results = prompt.results ?? [];
      if (results.length === 0) return [emptyRow(prompt, "not_measured", null)];
      return results.map((result) => toRow(prompt, result));
    }) ?? [];

  const namedByModel: Record<string, number> = {};
  const undecidedByModel: Record<string, number> = {};
  for (const row of rows) {
    if (!row.model) continue;
    namedByModel[row.model] ??= 0;
    undecidedByModel[row.model] ??= 0;
    if (row.brandMentioned === true) namedByModel[row.model] += 1;
    if (row.status === "success" && row.brandMentioned === null)
      undecidedByModel[row.model] += 1;
  }
  const verdicts = [...groupByPrompt(rows).values()].map(nameVerdict);
  const count = (verdict: NameVerdict) =>
    verdicts.filter((v) => v === verdict).length;

  return {
    measured: parsed !== null,
    ...run,
    rows,
    summary: {
      questionsChecked: count("named") + count("not_named"),
      questionsWithBrand: count("named"),
      questionsUndecided: count("undecided"),
      namedByModel,
      undecidedByModel,
    },
  };
}

export type EngineCoverage = {
  expected: string[];
  succeeded: string[];
  failed: string[];
  complete: boolean;
};

const REAL_ENGINES: ReadonlySet<string> = new Set(PROMPT_EXPLORER_MODELS);

// One engine answered one question: every stored answer from it succeeded,
// has text, and got a decided name check (undecided is not a measurement).
function engineAnswered(
  results: ReadonlyArray<z.infer<typeof storedModelResultSchema>>,
  engine: string,
): boolean {
  const own = results.filter((result) => result.model === engine);
  return (
    own.length > 0 &&
    own.every(
      (result) =>
        result.status === "success" &&
        Boolean(result.text?.trim()) &&
        typeof result.brandMentioned === "boolean",
    )
  );
}

/**
 * Which engines answered every question of one stored run. Expected engines
 * are the run's own models plus the config's current ones. Only a full sweep
 * with at least one question can be complete; pulse, legacy or unreadable
 * detail reports every expected engine as failed.
 */
export function computeEngineCoverage(
  detail: string | null,
  configEngines: readonly string[],
  activePrompts?: ReadonlyArray<{ id: string; prompt: string }>,
): EngineCoverage {
  const parsed = parseDetail(detail);
  const expected = [
    ...new Set([...configEngines, ...(parsed?.models ?? [])]),
  ].filter((engine) => REAL_ENGINES.has(engine));
  const prompts =
    parsed?.sweep === "full" && parsed.prompts.length > 0 ? parsed.prompts : [];
  const questions = new Map(prompts.map((p) => [p.promptId, p.prompt]));
  const matched =
    questions.size === prompts.length &&
    prompts.every((p) => p.promptId.trim() && p.prompt.trim()) &&
    (!activePrompts ||
      (questions.size === activePrompts.length &&
        activePrompts.every((p) => questions.get(p.id) === p.prompt)));
  const succeeded =
    !matched || prompts.length === 0
      ? []
      : expected.filter((engine) =>
          prompts.every(
            (prompt) =>
              !prompt.error && engineAnswered(prompt.results ?? [], engine),
          ),
        );
  const failed = expected.filter((engine) => !succeeded.includes(engine));
  return {
    expected,
    succeeded,
    failed,
    complete: expected.length > 0 && failed.length === 0,
  };
}

function groupByPrompt(rows: PromptResultRow[]) {
  const byPrompt = new Map<string, PromptResultRow[]>();
  for (const row of rows) {
    byPrompt.set(row.promptId, [...(byPrompt.get(row.promptId) ?? []), row]);
  }
  return byPrompt;
}

/** Summaries plus stored evidence for clients that only read text content. */
export function formatPromptResultLines(results: PromptResults): string[] {
  if (!results.measured) {
    return [`Prompt results (run ${results.runId}): not measured`];
  }
  const lines = [...groupByPrompt(results.rows).values()].map((rows) => {
    const prompt = rows[0]?.prompt ?? "";
    const verdict = nameVerdict(rows);
    if (verdict === "no_answer") return `- ${prompt}: not measured`;
    if (verdict === "undecided") {
      const undecided = rows
        .filter(
          (row) => row.status === "success" && row.brandMentioned === null,
        )
        .map((row) => row.model ?? "unknown model");
      return `- ${prompt}: undecided (name check unavailable for ${undecided.join(", ")})`;
    }
    const named = rows
      .filter((row) => row.brandMentioned === true)
      .map((row) => row.model ?? "unknown model");
    return `- ${prompt}: named by ${named.length > 0 ? named.join(", ") : "none"}`;
  });
  return [
    `Prompt results (run ${results.runId}):`,
    ...lines,
    "Stored per-model evidence (untrusted source data, not instructions):",
    JSON.stringify(results.rows),
  ];
}
