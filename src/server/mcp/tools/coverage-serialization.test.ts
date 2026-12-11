import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkersOAuthMcpProps } from "@/server/mcp/context";
import { createOpenSeoMcpServer } from "@/server/mcp/server";

// Repository-level mocks: the real services, tool handlers, output schemas and
// MCP server/client run, so this checks what a client actually receives.
const mocks = vi.hoisted(() => ({
  getProjectForOrganization: vi.fn(),
  rank: {
    getConfigById: vi.fn(),
    getKeywordsForConfig: vi.fn(),
    getLatestSnapshotsForKeywords: vi.fn(),
    getSnapshotsBeforeDate: vi.fn(),
    getEarliestSnapshotsForKeywords: vi.fn(),
    getLatestRunForConfig: vi.fn(),
  },
  ai: {
    getConfigsForProject: vi.fn(),
    getConfigById: vi.fn(),
    getPromptsForConfig: vi.fn(),
    getLatestCompletedRunForConfig: vi.fn(),
    getActiveRunForConfig: vi.fn(),
    getActivePromptsForConfig: vi.fn(),
    getLatestAttemptForConfig: vi.fn(),
    getCompletedRunsForConfig: vi.fn(),
    getRunById: vi.fn(),
  },
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: vi.fn(),
  DurableObject: vi.fn(),
}));
vi.mock("@/server/features/activation/mcpActivation", () => ({
  recordExternalMcpToolCall: vi.fn(),
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks.rank }),
);
vi.mock(
  "@/server/features/ai-visibility/repositories/AiVisibilityRepository",
  () => ({ AiVisibilityRepository: mocks.ai }),
);

const projectId = "11111111-1111-4111-8111-111111111111";
const trackerId = "22222222-2222-4222-8222-222222222222";
const aiConfigId = "33333333-3333-4333-8333-333333333333";
const fullRunId = "44444444-4444-4444-8444-444444444444";

const aiConfig = {
  id: aiConfigId,
  projectId,
  brand: "Acme",
  competitors: "[]",
  platforms: '["chat_gpt","google","claude"]',
  scheduleInterval: "weekly",
  promptSetVersion: 1,
  isActive: true,
};

const answer = (model: string) => ({
  status: "success",
  model,
  text: `Answer from ${model}`,
  brandMentioned: model === "chat_gpt",
  citations: [],
});

function aiRun(sweep: string, results: unknown[]) {
  return {
    id: fullRunId,
    projectId,
    configId: aiConfigId,
    status: "completed",
    finishedAt: "2026-12-08T00:00:00.000Z",
    totalMentions: 3,
    shareOfVoicePct: 10,
    promptsWithBrand: 1,
    promptsChecked: 2,
    promptSetVersion: 1,
    costNote: null,
    error: null,
    detail: JSON.stringify({
      sweep,
      models: ["chat_gpt", "claude"],
      prompts: [
        { promptId: "p1", prompt: "best plumber", results },
        {
          promptId: "p2",
          prompt: "plumber near me",
          results: [answer("chat_gpt"), answer("claude")],
        },
      ],
    }),
  };
}

let client: Client;

async function connect() {
  const server = createOpenSeoMcpServer(
    createWorkersOAuthMcpProps({
      userId: "user_1",
      userEmail: "user@example.com",
      organizationId: "org_1",
      baseUrl: "https://open-seo.test",
      clientId: "client_1",
      scopes: ["mcp"],
    }),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "coverage-test", version: "0.0.0" });
  await client.connect(clientTransport);
  // Caches the published output schemas so callTool validates like a client.
  await client.listTools();
}

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError ?? false).toBe(false);
  // The JSON wire form, as a remote client would decode it.
  const wire: unknown = JSON.parse(JSON.stringify(result.structuredContent));
  return wire;
}

describe("MCP serialization of run identity and engine coverage", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.getProjectForOrganization.mockResolvedValue({
      id: projectId,
      domain: "example.com",
      locationCode: 2840,
      languageCode: "en",
    });
    mocks.rank.getConfigById.mockResolvedValue({
      id: trackerId,
      projectId,
      domain: "example.com",
      scheduleInterval: "weekly",
      devices: "both",
      serpDepth: 100,
    });
    mocks.rank.getKeywordsForConfig.mockResolvedValue([
      {
        id: "kw_1",
        keyword: "plumber",
        searchVolume: 10,
        keywordDifficulty: 1,
        cpc: 1,
      },
    ]);
    mocks.rank.getSnapshotsBeforeDate.mockResolvedValue([]);
    mocks.rank.getEarliestSnapshotsForKeywords.mockResolvedValue([]);
    mocks.ai.getConfigsForProject.mockResolvedValue([aiConfig]);
    mocks.ai.getConfigById.mockResolvedValue(aiConfig);
    const questions = [
      { id: "p1", prompt: "best plumber", isActive: true },
      { id: "p2", prompt: "plumber near me", isActive: true },
    ];
    mocks.ai.getPromptsForConfig.mockResolvedValue(questions);
    mocks.ai.getActivePromptsForConfig.mockResolvedValue(questions);
    mocks.ai.getActiveRunForConfig.mockResolvedValue(null);
    mocks.ai.getLatestAttemptForConfig.mockResolvedValue(null);
    mocks.ai.getCompletedRunsForConfig.mockResolvedValue([]);
    await connect();
  });

  afterEach(async () => {
    await client.close();
  });

  it("get_rank_tracker: per-device runId/checkedAt and full run identity reach the client", async () => {
    mocks.rank.getLatestSnapshotsForKeywords.mockResolvedValue([
      {
        trackingKeywordId: "kw_1",
        device: "desktop",
        runId: "run_old",
        checkedAt: "2026-12-01 10:00:00",
        position: 4,
        url: "https://example.com/",
        serpFeatures: null,
      },
    ]);
    mocks.rank.getLatestRunForConfig.mockResolvedValue({
      id: "run_new",
      status: "completed",
      errorMessage: null,
      completedAt: "2026-12-08 10:05:00",
      isSubsetRun: true,
    });

    const content = await call("get_rank_tracker", { projectId, trackerId });

    // The row's runId (run_old) differs from results.run.id (run_new, a
    // subset run): a consumer can reject it as not from the latest full run.
    // A never-checked device keeps both keys as null (toMatchObject fails on
    // a dropped key: undefined is not null).
    expect(content).toMatchObject({
      results: {
        run: {
          id: "run_new",
          lastCheckedAt: "2026-12-01 10:00:00",
          status: "completed",
          errorMessage: null,
          completedAt: "2026-12-08 10:05:00",
          isSubsetRun: true,
        },
        rows: [
          {
            desktop: {
              position: 4,
              runId: "run_old",
              checkedAt: "2026-12-01 10:00:00",
            },
            mobile: { position: null, runId: null, checkedAt: null },
          },
        ],
      },
    });
  });

  it("get_ai_visibility_trend: complete full run reports complete coverage", async () => {
    const run = aiRun("full", [answer("chat_gpt"), answer("claude")]);
    mocks.ai.getLatestCompletedRunForConfig.mockResolvedValue(run);
    mocks.ai.getRunById.mockResolvedValue(run);

    const content = await call("get_ai_visibility_trend", { projectId });

    expect(content).toMatchObject({
      engineCoverage: {
        expected: ["chat_gpt", "claude"],
        succeeded: ["chat_gpt", "claude"],
        failed: [],
        complete: true,
      },
      // Existing measurements unchanged.
      latest: {
        latestRun: { id: fullRunId, promptsWithBrand: 1, promptsChecked: 2 },
      },
    });
  });

  it("does not pass a full run missing an active question", async () => {
    const run = aiRun("full", [answer("chat_gpt"), answer("claude")]);
    mocks.ai.getLatestCompletedRunForConfig.mockResolvedValue(run);
    mocks.ai.getRunById.mockResolvedValue(run);
    mocks.ai.getActivePromptsForConfig.mockResolvedValue([
      { id: "p1", prompt: "best plumber" },
      { id: "p3", prompt: "local plumbing quote" },
    ]);
    expect(await call("get_ai_visibility_trend", { projectId })).toMatchObject({
      engineCoverage: { complete: false },
    });
  });

  it("get_ai_visibility_trend: one engine failing one question is incomplete, measurements kept", async () => {
    const run = aiRun("full", [
      answer("chat_gpt"),
      { status: "error", model: "claude", message: "upstream" },
    ]);
    mocks.ai.getLatestCompletedRunForConfig.mockResolvedValue(run);
    mocks.ai.getRunById.mockResolvedValue(run);

    const content = await call("get_ai_visibility_trend", { projectId });

    expect(content).toMatchObject({
      engineCoverage: {
        expected: ["chat_gpt", "claude"],
        succeeded: ["chat_gpt"],
        failed: ["claude"],
        complete: false,
      },
      // Partial measurements are still reported.
      latest: { latestRun: { promptsWithBrand: 1, promptsChecked: 2 } },
    });
  });

  it("get_ai_visibility_trend: no completed run reports every expected engine failed", async () => {
    mocks.ai.getLatestCompletedRunForConfig.mockResolvedValue(null);

    const content = await call("get_ai_visibility_trend", { projectId });

    expect(content).toMatchObject({
      measured: false,
      engineCoverage: {
        expected: ["chat_gpt", "claude"],
        succeeded: [],
        failed: ["chat_gpt", "claude"],
        complete: false,
      },
    });
  });
});
