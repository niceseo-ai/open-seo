import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/lib/errors";
import { getSerpResultsTool } from "./get-serp-results";
import { researchKeywordsTool } from "./research-keywords";
import { makeToolContext } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  getProjectForOrganization: vi.fn(),
  research: vi.fn(),
  serpLive: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock("@/server/features/keywords/services/KeywordResearchService", () => ({
  KeywordResearchService: { research: mocks.research },
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: () => ({
    serp: { live: mocks.serpLive },
  }),
}));

const toolContext = makeToolContext();

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getProjectForOrganization.mockResolvedValue({
    id: "project_1",
    locationCode: 2840,
    languageCode: "en",
  });
});

describe("upstream error redaction", () => {
  it("keeps a short keyword-research failure and hides a dumped URL", async () => {
    mocks.research
      .mockRejectedValueOnce(
        new AppError("VALIDATION_ERROR", "location code is not supported."),
      )
      .mockRejectedValueOnce(
        new Error("https://api.dataforseo.com/?token=synthetic"),
      );

    const result = await researchKeywordsTool.handler(
      {
        projectId: "project_1",
        seeds: [{ seed: "safe" }, { seed: "leaked" }],
      },
      toolContext,
    );

    expect(JSON.stringify(result)).toContain("location code is not supported.");
    expect(JSON.stringify(result)).toContain("Keyword research failed.");
    expect(JSON.stringify(result)).not.toContain("synthetic");
    expect(JSON.stringify(result)).not.toContain("dataforseo.com");
  });

  it("hides a SERP client error that contains a credential", async () => {
    mocks.serpLive.mockRejectedValue(
      new Error("Authorization: Bearer synthetic"),
    );
    const result = await getSerpResultsTool.handler(
      { projectId: "project_1", queries: [{ keyword: "seo tools" }] },
      toolContext,
    );
    expect(JSON.stringify(result)).toContain("SERP request failed.");
    expect(JSON.stringify(result)).not.toContain("synthetic");
    expect(JSON.stringify(result)).not.toContain("Bearer");
  });
});
