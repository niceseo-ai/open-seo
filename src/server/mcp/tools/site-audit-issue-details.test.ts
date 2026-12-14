import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getAuditIssuesTool, getAuditPagesTool } from "./site-audit-tools";
import { makeToolContext } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  getProjectForOrganization: vi.fn(),
  getAuditForProject: vi.fn(),
  getIssuesForAudit: vi.fn(),
  getPagesForAudit: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/server/features/audit/services/AuditService", () => ({
  AuditService: {},
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock("@/server/features/audit/repositories/AuditRepository", () => ({
  AuditRepository: {
    getAuditForProject: mocks.getAuditForProject,
    getIssuesForAudit: mocks.getIssuesForAudit,
    getPagesForAudit: mocks.getPagesForAudit,
  },
}));

const projectId = "11111111-1111-4111-8111-111111111111";
const auditId = "22222222-2222-4222-8222-222222222222";
const toolContext = makeToolContext();

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getProjectForOrganization.mockResolvedValue({ id: projectId });
  mocks.getAuditForProject.mockResolvedValue({
    id: auditId,
    startUrl: "https://example.test/",
  });
});

describe("audit issue details", () => {
  it("returns the other issues when one details blob is not JSON", async () => {
    mocks.getIssuesForAudit.mockResolvedValue([
      {
        severity: "critical",
        issueType: "broken-internal-link",
        pageUrl: "https://example.test/a",
        detailsJson: "{not-json token=synthetic",
      },
      {
        severity: "critical",
        issueType: "server-error",
        pageUrl: "https://example.test/b",
        detailsJson: JSON.stringify({ status: 500 }),
      },
    ]);

    const result = await getAuditIssuesTool.handler(
      { projectId, auditId },
      toolContext,
    );

    expect(JSON.stringify(result)).not.toContain("synthetic");
    expect(result.structuredContent).toMatchObject({
      issues: [
        expect.objectContaining({
          issueType: "broken-internal-link",
          details: null,
        }),
        expect.objectContaining({
          issueType: "server-error",
          details: { status: 500 },
        }),
      ],
    });
  });
});

describe("audit page status codes", () => {
  it("accepts status 0 and rejects a huge status code", async () => {
    const schema = z.object(getAuditPagesTool.config.inputSchema);
    expect(schema.safeParse({ projectId, statusCode: 0 }).success).toBe(true);
    expect(schema.safeParse({ projectId, statusCode: 1e20 }).success).toBe(
      false,
    );

    await expect(
      getAuditPagesTool.handler(
        { projectId, auditId, statusCode: 1e20 },
        toolContext,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.getPagesForAudit).not.toHaveBeenCalled();
  });
});
