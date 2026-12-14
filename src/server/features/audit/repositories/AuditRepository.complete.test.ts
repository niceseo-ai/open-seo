import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

const mocks = vi.hoisted(() => {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = vi.fn(() => ({ where }));
  const update = vi.fn(() => ({ set }));
  return { where, set, update };
});

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/db/runBatch", () => ({ executeInBatches: vi.fn() }));
vi.mock("@/db", () => ({
  db: {
    update: mocks.update,
  },
}));

import { audits } from "@/db/schema";
import { AuditRepository } from "@/server/features/audit/repositories/AuditRepository";

describe("AuditRepository.completeAudit", () => {
  beforeEach(() => {
    mocks.where.mockClear();
    mocks.set.mockClear();
    mocks.update.mockClear();
  });

  it("will not mark a failed audit completed", async () => {
    await AuditRepository.completeAudit("audit-1", "wf-1", {
      pagesCrawled: 3,
      pagesTotal: 3,
    });

    expect(mocks.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "completed",
        currentPhase: "completed",
        pagesCrawled: 3,
        pagesTotal: 3,
      }),
    );
    expect(mocks.where).toHaveBeenCalledWith(
      and(
        eq(audits.id, "audit-1"),
        eq(audits.workflowInstanceId, "wf-1"),
        eq(audits.status, "running"),
      ),
    );
  });
});
