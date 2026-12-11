import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getAiVisibilityTrendTool } from "./get-ai-visibility-trend";
import { extractPromptResults } from "@/server/features/ai-visibility/services/aiVisibilityPromptResults";
import { runAiVisibilityCheckTool } from "./run-ai-visibility-check";
import { makeToolContext, textContent } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  getProjectForOrganization: vi.fn(),
  getLatestResults: vi.fn(),
  getTrend: vi.fn(),
  getPromptResults: vi.fn(),
  getEngineCoverage: vi.fn(),
  runAiVisibilityCheck: vi.fn(),
  enqueueManualAiVisibilityCheck: vi.fn(),
  captureServerEvent: vi.fn(),
  waitUntil: vi.fn((promise: Promise<unknown>) => void promise.catch(() => {})),
}));

vi.mock(
  "@/server/features/ai-visibility/services/manualAiVisibilityQueue",
  () => ({
    enqueueManualAiVisibilityCheck: mocks.enqueueManualAiVisibilityCheck,
  }),
);
vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: mocks.waitUntil,
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock("@/server/features/ai-visibility/services/aiVisibilityResults", () => ({
  getLatestResults: mocks.getLatestResults,
  getTrend: mocks.getTrend,
  getPromptResults: mocks.getPromptResults,
  getEngineCoverage: mocks.getEngineCoverage,
}));
vi.mock(
  "@/server/features/ai-visibility/services/runAiVisibilityCheck",
  () => ({
    runAiVisibilityCheck: mocks.runAiVisibilityCheck,
  }),
);
vi.mock("@/server/lib/posthog", () => ({
  captureServerEvent: mocks.captureServerEvent,
}));

const projectId = "11111111-1111-4111-8111-111111111111";
const configId = "22222222-2222-4222-8222-222222222222";
const toolContext = makeToolContext();

describe("ai visibility MCP tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProjectForOrganization.mockResolvedValue({
      id: projectId,
      domain: "example.com",
      locationCode: 2840,
      languageCode: "en",
    });
    mocks.captureServerEvent.mockResolvedValue(undefined);
    mocks.getEngineCoverage.mockResolvedValue({
      expected: ["chat_gpt"],
      succeeded: ["chat_gpt"],
      failed: [],
      complete: true,
    });
  });

  it("trend tool never calls the run path", async () => {
    mocks.getLatestResults.mockResolvedValue({
      measured: false,
      source: "dataforseo_llm_mentions",
      fetchedAt: null,
      config: null,
      latestRun: null,
    });
    mocks.getTrend.mockResolvedValue({
      measured: false,
      source: "dataforseo_llm_mentions",
      configId: null,
      promptSetVersion: null,
      runs: [],
    });

    const parsed = z.object(getAiVisibilityTrendTool.config.inputSchema).parse({
      projectId,
    });
    await getAiVisibilityTrendTool.handler(parsed, toolContext);

    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
    expect(mocks.getLatestResults).toHaveBeenCalledTimes(1);
    expect(mocks.getTrend).toHaveBeenCalledTimes(1);
  });

  it("default call output is byte-identical to the pre-NIC-885 output", async () => {
    mocks.getLatestResults.mockResolvedValue({
      measured: true,
      source: "dataforseo_llm_mentions",
      fetchedAt: "2026-09-20T00:00:00.000Z",
      config: { id: configId, brand: "Acme" },
      latestRun: {
        id: "run_1",
        totalMentions: 4,
        partialMentions: false,
        shareOfVoicePct: 25,
        promptsWithBrand: 1,
        promptsChecked: 2,
      },
    });
    mocks.getTrend.mockResolvedValue({
      measured: true,
      source: "dataforseo_llm_mentions",
      configId,
      promptSetVersion: 1,
      runs: [{ id: "run_1" }],
    });

    const inputSchema = z.object(getAiVisibilityTrendTool.config.inputSchema);
    const result = await getAiVisibilityTrendTool.handler(
      inputSchema.parse({ projectId }),
      toolContext,
    );
    const explicitFalse = await getAiVisibilityTrendTool.handler(
      inputSchema.parse({ projectId, includePromptResults: false }),
      toolContext,
    );

    expect(mocks.getPromptResults).not.toHaveBeenCalled();
    expect(JSON.stringify(explicitFalse)).toBe(JSON.stringify(result));
    // Captured from the tool before includePromptResults existed; the only
    // later change is the added top-level engineCoverage key.
    expect(mocks.getEngineCoverage).toHaveBeenCalledWith(
      projectId,
      undefined,
      "run_1",
    );
    expect(JSON.stringify(result)).toMatchInlineSnapshot(
      `"{"content":[{"type":"text","text":"Tracked AI visibility for Acme\\nFetched at: 2026-09-20T00:00:00.000Z\\nTotal mentions: 4\\nShare of voice: 25%\\nPrompts with brand: 1 / 2\\nTrend runs: 1\\n\\nHermes AI observations: missing; 0 saved ChatGPT answers; measured unknown; run unknown. External observations unavailable: agency feed is not configured."}],"structuredContent":{"measured":true,"source":"dataforseo_llm_mentions","latest":{"measured":true,"source":"dataforseo_llm_mentions","fetchedAt":"2026-09-20T00:00:00.000Z","config":{"id":"22222222-2222-4222-8222-222222222222","brand":"Acme"},"latestRun":{"id":"run_1","totalMentions":4,"partialMentions":false,"shareOfVoicePct":25,"promptsWithBrand":1,"promptsChecked":2}},"trend":{"measured":true,"source":"dataforseo_llm_mentions","configId":"22222222-2222-4222-8222-222222222222","promptSetVersion":1,"runs":[{"id":"run_1"}]},"engineCoverage":{"expected":["chat_gpt"],"succeeded":["chat_gpt"],"failed":[],"complete":true},"externalObservations":{"source":"Hermes AI visibility","status":"missing","measuredAt":null,"stale":null,"runStatus":null,"answers":[],"googleScanPresent":false,"comparisonsSupported":false,"note":"No Hermes AI visibility data was provided. Captured answers and Google brand-scan results are unavailable from this feed."},"meta":{"projectId":"11111111-1111-4111-8111-111111111111","url":"https://open-seo.test/p/11111111-1111-4111-8111-111111111111/ai-visibility"}},"_meta":{"projectId":"11111111-1111-4111-8111-111111111111","url":"https://open-seo.test/p/11111111-1111-4111-8111-111111111111/ai-visibility"}}"`,
    );
  });

  it("returns stored answers and citations in both text and structured content on request", async () => {
    mocks.getLatestResults.mockResolvedValue({
      measured: false,
      config: null,
      latestRun: null,
    });
    mocks.getTrend.mockResolvedValue({ measured: false, runs: [] });
    const promptResults = extractPromptResults(
      JSON.stringify({
        prompts: [
          {
            promptId: "p1",
            prompt: "best plumber",
            results: [
              {
                status: "success",
                model: "chatgpt",
                brandMentioned: true,
                text: "Acme and Another Plumbing are named.",
                citations: [
                  { url: "https://example.com/source", domain: "example.com" },
                ],
              },
            ],
          },
        ],
      }),
      { runId: "run_1", completedAt: null, promptSetVersion: 1 },
    );
    mocks.getPromptResults.mockResolvedValue(promptResults);

    const runId = "33333333-3333-4333-8333-333333333333";
    const parsed = z.object(getAiVisibilityTrendTool.config.inputSchema).parse({
      projectId,
      configId,
      runId,
      includePromptResults: true,
    });
    const result = await getAiVisibilityTrendTool.handler(parsed, toolContext);

    expect(mocks.getPromptResults).toHaveBeenCalledWith(
      projectId,
      configId,
      runId,
    );
    expect(result.structuredContent).toMatchObject({ promptResults });
    // Coverage is computed for the same run as the promptResults.
    expect(mocks.getEngineCoverage).toHaveBeenCalledWith(
      projectId,
      configId,
      "run_1",
    );
    expect(textContent(result)).toContain(
      "Prompt results (run run_1):\n- best plumber: named by chatgpt",
    );
    expect(textContent(result)).toContain(
      "Acme and Another Plumbing are named.",
    );
    expect(textContent(result)).toContain("https://example.com/source");
    expect(mocks.runAiVisibilityCheck).not.toHaveBeenCalled();
    expect(mocks.enqueueManualAiVisibilityCheck).not.toHaveBeenCalled();
  });

  it("run tool starts a check", async () => {
    mocks.enqueueManualAiVisibilityCheck.mockResolvedValue({
      ok: true,
      runId: "run_1",
    });

    const parsed = z.object(runAiVisibilityCheckTool.config.inputSchema).parse({
      projectId,
      configId,
    });
    const result = await runAiVisibilityCheckTool.handler(parsed, toolContext);

    expect(mocks.enqueueManualAiVisibilityCheck).toHaveBeenCalledTimes(1);
    expect(textContent(result)).toContain("run_1");
  });
});
