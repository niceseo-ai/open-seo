import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeEngineCoverage } from "./aiVisibilityPromptResults";
import { getEngineCoverage } from "./aiVisibilityResults";

const mocks = vi.hoisted(() => ({
  getConfigsForProject: vi.fn(),
  getConfigById: vi.fn(),
  getActivePromptsForConfig: vi.fn(),
  getLatestCompletedRunForConfig: vi.fn(),
  getRunById: vi.fn(),
}));

vi.mock(
  "@/server/features/ai-visibility/repositories/AiVisibilityRepository",
  () => ({ AiVisibilityRepository: mocks }),
);

const ENGINES = ["chat_gpt", "claude"];

function ok(model: string) {
  return {
    status: "success",
    model,
    text: "Try Acme Plumbing.",
    brandMentioned: model === "chat_gpt",
  };
}

function detail(
  p1: unknown[],
  extra: Record<string, unknown> = {},
  p2: unknown[] = [ok("chat_gpt"), ok("claude")],
) {
  return JSON.stringify({
    sweep: "full",
    models: ENGINES,
    prompts: [
      { promptId: "p1", prompt: "best plumber", results: p1 },
      { promptId: "p2", prompt: "plumber near me", results: p2 },
    ],
    ...extra,
  });
}

describe("computeEngineCoverage", () => {
  it("is complete when every expected engine answered every question", () => {
    expect(
      computeEngineCoverage(detail([ok("chat_gpt"), ok("claude")]), ENGINES),
    ).toEqual({
      expected: ["chat_gpt", "claude"],
      succeeded: ["chat_gpt", "claude"],
      failed: [],
      complete: true,
    });
  });

  it("counts a decided low-confidence grade as an answered question", () => {
    const grade = {
      ...ok("claude"),
      nameSource: "jev",
      nameProbability: 0.72,
      nameUnsure: true,
      brandMentioned: true,
    };
    expect(
      computeEngineCoverage(detail([ok("chat_gpt"), grade]), ENGINES),
    ).toEqual({
      expected: ["chat_gpt", "claude"],
      succeeded: ["chat_gpt", "claude"],
      failed: [],
      complete: true,
    });
  });

  it.each([
    ["an error answer", [{ status: "error", model: "claude", message: "x" }]],
    ["an absent engine", []],
    [
      "an undecided fallback",
      [
        {
          ...ok("claude"),
          nameSource: "matcher_fallback",
          nameUnsure: true,
          brandMentioned: null,
        },
      ],
    ],
    ["a blank answer", [{ ...ok("claude"), text: "   " }]],
    ["a missing answer text", [{ ...ok("claude"), text: null }]],
    ["an undecided name check", [{ ...ok("claude"), brandMentioned: null }]],
    [
      "a duplicate failed answer",
      [ok("claude"), { status: "error", model: "claude" }],
    ],
  ])("fails only claude for %s on one question", (_label, claude) => {
    expect(
      computeEngineCoverage(detail([ok("chat_gpt"), ...claude]), ENGINES),
    ).toEqual({
      expected: ["chat_gpt", "claude"],
      succeeded: ["chat_gpt"],
      failed: ["claude"],
      complete: false,
    });
  });

  it("fails every engine for a question-level error", () => {
    const stored = JSON.stringify({
      sweep: "full",
      models: ENGINES,
      prompts: [
        { promptId: "p1", prompt: "q", error: "explorer down", results: [] },
        { promptId: "p2", prompt: "q2", results: [ok("chat_gpt")] },
      ],
    });
    expect(computeEngineCoverage(stored, ENGINES)).toEqual({
      expected: ["chat_gpt", "claude"],
      succeeded: [],
      failed: ["chat_gpt", "claude"],
      complete: false,
    });
  });

  it.each([
    [
      "a pulse sweep",
      detail([ok("chat_gpt"), ok("claude")], { sweep: "pulse" }),
    ],
    [
      "a legacy run without sweep",
      detail([ok("chat_gpt"), ok("claude")], { sweep: undefined }),
    ],
    [
      "a full run with no questions",
      JSON.stringify({ sweep: "full", models: ENGINES, prompts: [] }),
    ],
    ["unreadable detail", "{not json"],
    ["no run", null],
  ])("is never complete for %s", (_label, stored) => {
    expect(computeEngineCoverage(stored, ENGINES)).toEqual({
      expected: ["chat_gpt", "claude"],
      succeeded: [],
      failed: ["chat_gpt", "claude"],
      complete: false,
    });
  });

  it("expects config engines the run did not ask and ignores non-engines", () => {
    const stored = detail([ok("chat_gpt"), ok("claude"), ok("made_up")]);
    expect(
      computeEngineCoverage(stored, ["chat_gpt", "claude", "gemini", "google"]),
    ).toEqual({
      expected: ["chat_gpt", "claude", "gemini"],
      succeeded: ["chat_gpt", "claude"],
      failed: ["gemini"],
      complete: false,
    });
  });

  it("is never complete with no real expected engine", () => {
    const stored = JSON.stringify({
      sweep: "full",
      models: [],
      prompts: [{ promptId: "p1", prompt: "q", results: [] }],
    });
    expect(computeEngineCoverage(stored, ["google"])).toEqual({
      expected: [],
      succeeded: [],
      failed: [],
      complete: false,
    });
  });
});

describe("getEngineCoverage", () => {
  const config = {
    id: "config_1",
    projectId: "project_1",
    brand: "Acme",
    isActive: true,
    promptSetVersion: 1,
    platforms: '["chat_gpt","google"]',
  };
  const fullRun = {
    id: "run_9",
    projectId: "project_1",
    configId: "config_1",
    status: "completed",
    promptsChecked: 1,
    promptSetVersion: 1,
    detail: JSON.stringify({
      sweep: "full",
      models: ["chat_gpt"],
      prompts: [{ promptId: "p1", prompt: "q", results: [ok("chat_gpt")] }],
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigsForProject.mockResolvedValue([config]);
    mocks.getConfigById.mockResolvedValue(config);
    mocks.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "q" },
    ]);
  });

  it("keeps a no-run response empty when a check finishes during the read", async () => {
    mocks.getLatestCompletedRunForConfig.mockResolvedValue(fullRun);
    expect(
      (await getEngineCoverage("project_1", undefined, null)).complete,
    ).toBe(false);
    expect(mocks.getLatestCompletedRunForConfig).not.toHaveBeenCalled();
  });

  it.each([
    { promptSetVersion: 2 },
    { promptsChecked: 0 },
    { error: "partial" },
  ])("rejects inconsistent metadata %j", async (override) => {
    mocks.getRunById.mockResolvedValue({ ...fullRun, ...override });
    expect(await getEngineCoverage("project_1", undefined, "run_9")).toEqual({
      expected: ["chat_gpt"],
      succeeded: [],
      failed: ["chat_gpt"],
      complete: false,
    });
  });

  it("rejects duplicate question ids even if all engines answered", () => {
    const p = { promptId: "p1", prompt: "q", results: [ok("chat_gpt")] };
    expect(
      computeEngineCoverage(
        JSON.stringify({ sweep: "full", prompts: [p, p] }),
        ["chat_gpt"],
      ).complete,
    ).toBe(false);
  });

  it("reads the pinned run and its own config's engines", async () => {
    mocks.getRunById.mockResolvedValue(fullRun);

    await expect(
      getEngineCoverage("project_1", undefined, "run_9"),
    ).resolves.toEqual({
      expected: ["chat_gpt"],
      succeeded: ["chat_gpt"],
      failed: [],
      complete: true,
    });
    expect(mocks.getConfigById).toHaveBeenCalledWith({
      configId: "config_1",
      projectId: "project_1",
    });
  });

  it("fails a config engine the run never asked", async () => {
    mocks.getLatestCompletedRunForConfig.mockResolvedValue(fullRun);
    mocks.getConfigById.mockResolvedValue({
      ...config,
      platforms: '["chat_gpt","perplexity"]',
    });

    await expect(getEngineCoverage("project_1")).resolves.toEqual({
      expected: ["chat_gpt", "perplexity"],
      succeeded: ["chat_gpt"],
      failed: ["perplexity"],
      complete: false,
    });
  });

  it("reports expected engines as failed when nothing completed", async () => {
    mocks.getLatestCompletedRunForConfig.mockResolvedValue(null);

    await expect(getEngineCoverage("project_1")).resolves.toEqual({
      expected: ["chat_gpt"],
      succeeded: [],
      failed: ["chat_gpt"],
      complete: false,
    });
  });

  it.each([
    ["another project", { projectId: "project_2" }],
    ["an unfinished run", { status: "running" }],
  ])("refuses a run from %s", async (_label, override) => {
    mocks.getRunById.mockResolvedValue({ ...fullRun, ...override });

    await expect(
      getEngineCoverage("project_1", undefined, "run_9"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
