import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, triggerSamLoopsForDomain } = vi.hoisted(() => ({
  mockEnv: {} as {
    AGENCY_SCORE_EXPORT_TOKEN?: string;
    AGENCY_INTERNAL_WRITE_TOKEN?: string;
  },
  triggerSamLoopsForDomain: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: mockEnv,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => ({}),
}));

vi.mock("@/server/features/sam-loops/services/SamLoopService", () => ({
  SamLoopService: {
    triggerSamLoopsForDomain: (...args: unknown[]) =>
      triggerSamLoopsForDomain(...args),
  },
}));

import { handlePost } from "./trigger-sam-loops";

// Every request here is a POST, so TOKEN is the write token.
const TOKEN = "test-write-token";
const EXPORT_TOKEN = "test-export-token";
const BASE = "http://localhost/api/internal/trigger-sam-loops";

function post(
  body?: unknown,
  headers?: HeadersInit,
  rawBody?: string,
): Request {
  return new Request(BASE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...Object.fromEntries(new Headers(headers)),
    },
    body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
}

beforeEach(() => {
  mockEnv.AGENCY_SCORE_EXPORT_TOKEN = EXPORT_TOKEN;
  mockEnv.AGENCY_INTERNAL_WRITE_TOKEN = TOKEN;
  triggerSamLoopsForDomain.mockResolvedValue({
    ok: true,
    projectId: "project_niceseo",
    projectName: "Default",
    domain: "niceseo.ai",
    seeded: 0,
    results: [
      {
        loopId: "loop_1",
        loopName: "Site health",
        skillName: "site-health",
        result: { ok: true, runId: "run_1" },
      },
    ],
  });
});

describe("trigger-sam-loops handlePost", () => {
  it("returns 503 when the write token is unset", async () => {
    delete mockEnv.AGENCY_INTERNAL_WRITE_TOKEN;
    const res = await handlePost(
      post({ domain: "niceseo.ai" }, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "agency_internal_write_disabled",
    });
    expect(triggerSamLoopsForDomain).not.toHaveBeenCalled();
  });

  it("returns 401 for the read-only export token and starts no paid loop", async () => {
    const res = await handlePost(
      post(
        { domain: "niceseo.ai" },
        { authorization: `Bearer ${EXPORT_TOKEN}` },
      ),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(triggerSamLoopsForDomain).not.toHaveBeenCalled();
  });

  it("returns 401 when bearer is missing", async () => {
    const res = await handlePost(post({ domain: "niceseo.ai" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns 401 when bearer is wrong", async () => {
    const res = await handlePost(
      post({ domain: "niceseo.ai" }, { authorization: "Bearer not-the-token" }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(triggerSamLoopsForDomain).not.toHaveBeenCalled();
  });

  it("returns 400 when domain is missing", async () => {
    const res = await handlePost(
      post({}, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "domain_required" });
    expect(triggerSamLoopsForDomain).not.toHaveBeenCalled();
  });

  it("starts loops for the domain", async () => {
    const res = await handlePost(
      post(
        { domain: "niceseo.ai", names: ["site-health"] },
        { authorization: `Bearer ${TOKEN}` },
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      projectId: "project_niceseo",
    });
    expect(triggerSamLoopsForDomain).toHaveBeenCalledWith({
      domain: "niceseo.ai",
      names: ["site-health"],
    });
  });

  it("returns 404 when the domain has no project", async () => {
    triggerSamLoopsForDomain.mockResolvedValue({
      ok: false,
      reason: "project_not_found",
    });
    const res = await handlePost(
      post({ domain: "niceseo.ai" }, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "project_not_found" });
  });

  it("returns 403 when the domain is not dogfood", async () => {
    triggerSamLoopsForDomain.mockResolvedValue({
      ok: false,
      reason: "domain_not_allowed",
    });
    const res = await handlePost(
      post({ domain: "example.com" }, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "domain_not_allowed",
      hint: "enable loops for this project via POST /api/internal/loops-enabled",
    });
  });

  it("returns 409 when matching projects disagree on the loops flag", async () => {
    triggerSamLoopsForDomain.mockResolvedValue({
      ok: false,
      reason: "ambiguous_project_domain",
      count: 2,
    });
    const res = await handlePost(
      post({ domain: "example.com" }, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({
      error: "ambiguous_project_domain",
      count: 2,
    });
    expect(body).not.toHaveProperty("projectIds");
  });

  it("returns 429 on daily_cap", async () => {
    triggerSamLoopsForDomain.mockResolvedValue({
      ok: false,
      reason: "daily_cap",
    });
    const res = await handlePost(
      post({ domain: "niceseo.ai" }, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "daily_cap" });
  });
});
