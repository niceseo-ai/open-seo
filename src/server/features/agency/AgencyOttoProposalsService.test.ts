vi.mock("./repositories/ProposalRejectionsRepository", () => ({
  ProposalRejectionsRepository: { findByIds: vi.fn(async () => []) },
}));
import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory stand-in for the Workers KV namespace.
const store = vi.hoisted(() => new Map<string, string>());
// Counts reads and how many overlap, so tests can see batched parallel reads.
const reads = vi.hoisted(() => ({ calls: 0, inFlight: 0, maxInFlight: 0 }));
vi.mock("cloudflare:workers", () => ({
  env: {
    KV: {
      get: async (key: string) => {
        reads.calls += 1;
        reads.inFlight += 1;
        reads.maxInFlight = Math.max(reads.maxInFlight, reads.inFlight);
        await new Promise((resolve) => setTimeout(resolve, 0));
        reads.inFlight -= 1;
        return store.get(key) ?? null;
      },
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
    },
  },
}));

import {
  enqueueHomegrownOttoProposal,
  listHomegrownOttoProposals,
} from "./AgencyOttoProposalsService";

describe("HomeGrown OTTO proposals — ownership", () => {
  beforeEach(() => {
    store.clear();
  });

  it("stores the owning organization and project on a proposal", async () => {
    const proposal = await enqueueHomegrownOttoProposal({
      domain: "https://www.client.com/",
      organizationId: "org_a",
      projectId: "proj_a",
      fixes: { title: "New title" },
    });
    expect(proposal.domain).toBe("client.com");
    expect(proposal.organizationId).toBe("org_a");
    expect(proposal.projectId).toBe("proj_a");
  });

  it("org-scoped listing hides another organization's rows on the same domain", async () => {
    await enqueueHomegrownOttoProposal({
      domain: "client.com",
      organizationId: "org_a",
      projectId: "proj_a",
      fixes: { title: "A" },
    });
    await enqueueHomegrownOttoProposal({
      domain: "client.com",
      organizationId: "org_b",
      projectId: "proj_b",
      fixes: { title: "B" },
    });

    const forA = await listHomegrownOttoProposals({
      domain: "client.com",
      visibleToOrganizationId: "org_a",
    });
    expect(forA.map((p) => p.organizationId)).toEqual(["org_a"]);

    const forB = await listHomegrownOttoProposals({
      domain: "client.com",
      visibleToOrganizationId: "org_b",
    });
    expect(forB.map((p) => p.organizationId)).toEqual(["org_b"]);
  });

  it("keeps legacy unowned rows visible to the org that proved the domain is its project", async () => {
    // Legacy row: written before ownership existed.
    await enqueueHomegrownOttoProposal({
      domain: "client.com",
      organizationId: null,
      fixes: { description: "legacy" },
    });
    const rows = await listHomegrownOttoProposals({
      domain: "client.com",
      visibleToOrganizationId: "org_a",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.organizationId).toBeNull();
  });

  it("refuses an empty organization id as the scope (it is not 'unscoped')", async () => {
    await enqueueHomegrownOttoProposal({
      domain: "client.com",
      organizationId: "org_a",
      projectId: "proj_a",
      fixes: { title: "A" },
    });
    await expect(
      listHomegrownOttoProposals({
        domain: "client.com",
        visibleToOrganizationId: "",
      }),
    ).rejects.toThrow(/non-empty/);
  });

  it("refuses an org-scoped listing without a domain (the domain is the proof)", async () => {
    await expect(
      listHomegrownOttoProposals({ visibleToOrganizationId: "org_a" }),
    ).rejects.toThrow(/requires domain/);
  });

  it("unscoped listing (Hermes bearer path) still sees every row", async () => {
    await enqueueHomegrownOttoProposal({
      domain: "client.com",
      organizationId: "org_a",
      projectId: "proj_a",
      fixes: { title: "A" },
    });
    await enqueueHomegrownOttoProposal({
      domain: "other.com",
      organizationId: "org_b",
      projectId: "proj_b",
      fixes: { title: "B" },
    });
    const all = await listHomegrownOttoProposals({});
    expect(all).toHaveLength(2);
  });
});

describe("HomeGrown OTTO proposals — batched reads", () => {
  const statuses = ["pending", "pulled", "rejected"] as const;

  // 60 rows in the index, newest first, statuses cycling; row 7 is missing, row 9 is corrupt.
  function seed() {
    const ids = Array.from(
      { length: 60 },
      (_, i) => `id-${String(i).padStart(2, "0")}`,
    );
    ids.forEach((id, i) => {
      if (i === 7) return;
      store.set(
        `homegrown-otto:proposal:${id}`,
        i === 9
          ? "{not json"
          : JSON.stringify({
              id,
              domain: "client.com",
              status: statuses[i % 3],
              fixes: { title: id },
            }),
      );
    });
    store.set("homegrown-otto:proposal-index", JSON.stringify(ids));
    return ids;
  }

  beforeEach(() => {
    store.clear();
    Object.assign(reads, { calls: 0, inFlight: 0, maxInFlight: 0 });
  });

  it("keeps index order and status filtering across batches", async () => {
    const ids = seed();
    for (const status of statuses) {
      const expected = ids.filter(
        (_, i) => i !== 7 && i !== 9 && statuses[i % 3] === status,
      );
      const got = await listHomegrownOttoProposals({ status, limit: 200 });
      expect(got.map((p) => p.id)).toEqual(expected);
    }
  });

  it("reads in parallel batches of at most 25", async () => {
    seed();
    await listHomegrownOttoProposals({ status: "rejected", limit: 200 });
    expect(reads.maxInFlight).toBeGreaterThan(1);
    expect(reads.maxInFlight).toBeLessThanOrEqual(25);
    expect(reads.calls).toBe(1 + 60); // index + every row
  });

  it("stops reading once the limit is met", async () => {
    seed();
    const got = await listHomegrownOttoProposals({
      status: "pending",
      limit: 2,
    });
    expect(got.map((p) => p.id)).toEqual(["id-00", "id-03"]);
    expect(reads.calls).toBe(1 + 25); // index + one batch
  });
});

describe("client-owned heading protection", () => {
  beforeEach(() => store.clear());

  it.each([
    "cinnamoncounselling.com",
    "cinnamoncounselling.ca",
    "https://WWW.CINNAMONCOUNSELLING.COM/page",
    "www.cinnamoncounselling.ca:443",
    "cinnamoncounselling.ca.",
  ])(
    "refuses a protected heading/title before any write for %s",
    async (domain) => {
      store.set("unrelated", "preserve");
      await expect(
        enqueueHomegrownOttoProposal({
          domain,
          organizationId: "org_a",
          path: "/inner",
          fixes: {
            h1: "Synthetic heading",
            title: "Synthetic title",
            description: "Synthetic description",
          },
        }),
      ).rejects.toThrow("client_owned_heading_title");
      expect([...store.entries()]).toEqual([["unrelated", "preserve"]]);
    },
  );

  it.each(["h1", "title"])(
    "rejects %s alone on the homepage",
    async (field) => {
      await expect(
        enqueueHomegrownOttoProposal({
          domain: "cinnamoncounselling.ca",
          organizationId: "org_a",
          fixes: { [field]: "Synthetic text" },
        }),
      ).rejects.toThrow("client_owned_heading_title");
      expect(store.size).toBe(0);
    },
  );

  it.each(["Title", "H1", " title "])(
    "refuses a case or space variant of a protected field (%s) before any write",
    async (field) => {
      await expect(
        enqueueHomegrownOttoProposal({
          domain: "https://www.cinnamoncounselling.ca:443/",
          organizationId: "org_a",
          fixes: { [field]: "Synthetic text" },
        }),
      ).rejects.toThrow("client_owned_heading_title");
      expect(store.size).toBe(0);
    },
  );

  it("stores one canonical key and refuses two spellings of the same field", async () => {
    const row = await enqueueHomegrownOttoProposal({
      domain: "other.example",
      organizationId: "org_a",
      fixes: { Description: "Synthetic description", OG_Title: "Social" },
    });
    expect(row.domain).toBe("other.example");
    expect(row.fixes).toEqual({
      description: "Synthetic description",
      og_title: "Social",
    });

    await expect(
      enqueueHomegrownOttoProposal({
        domain: "other.example",
        organizationId: "org_a",
        fixes: { Title: "One", title: "Two" },
      }),
    ).rejects.toThrow("duplicate_fix_field");
  });

  it("stores a port, trailing dot, or userinfo URL as the host the URL opens", async () => {
    const row = await enqueueHomegrownOttoProposal({
      domain: "https://user:pass@www.Client.com.:8443/pricing?ref=1",
      organizationId: "org_a",
      fixes: { description: "Synthetic description" },
    });
    expect(row.domain).toBe("client.com");
    const listed = await listHomegrownOttoProposals({
      domain: "client.com",
    });
    expect(listed.map((proposal) => proposal.id)).toEqual([row.id]);
  });

  it("lists a legacy trailing-dot row when the caller asks for the bare host", async () => {
    store.set("homegrown-otto:proposal-index", JSON.stringify(["dotted"]));
    store.set(
      "homegrown-otto:proposal:dotted",
      JSON.stringify({
        id: "dotted",
        domain: "client.com.",
        organizationId: "org_a",
        status: "pending",
        path: "/",
        fixes: { description: "kept" },
      }),
    );
    const rows = await listHomegrownOttoProposals({
      domain: "https://www.client.com:443/pricing",
    });
    expect(rows.map((proposal) => proposal.id)).toEqual(["dotted"]);
    expect(rows[0]?.domain).toBe("client.com.");
  });

  it("preserves permitted fields and exact host boundaries", async () => {
    const description = await enqueueHomegrownOttoProposal({
      domain: "cinnamoncounselling.com",
      organizationId: "org_a",
      fixes: {
        description: "Synthetic description",
        og_title: "Synthetic social title",
      },
    });
    expect(description.fixes).toEqual({
      description: "Synthetic description",
      og_title: "Synthetic social title",
    });
    for (const domain of [
      "other.example",
      "cinnamoncounselling.ca.other.example",
      "other.cinnamoncounselling.ca",
    ]) {
      const row = await enqueueHomegrownOttoProposal({
        domain,
        organizationId: "org_a",
        fixes: { title: "Synthetic title" },
      });
      expect(row.fixes.title).toBe("Synthetic title");
    }
  });

  it("keeps historical proposals readable for explicit rejection", async () => {
    store.set("homegrown-otto:proposal-index", JSON.stringify(["historical"]));
    store.set(
      "homegrown-otto:proposal:historical",
      JSON.stringify({
        id: "historical",
        domain: "cinnamoncounselling.ca",
        organizationId: "org_a",
        status: "pending",
        path: "/",
        fixes: { h1: "Historical synthetic heading" },
      }),
    );
    const before = [...store.entries()];
    const rows = await listHomegrownOttoProposals({
      domain: "cinnamoncounselling.ca",
      visibleToOrganizationId: "org_a",
    });
    expect(rows.map((row) => row.id)).toEqual(["historical"]);
    expect([...store.entries()]).toEqual(before);
  });
});
