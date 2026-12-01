import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {} as Record<string, string | undefined>,
}));

vi.mock("cloudflare:workers", () => ({
  env: mockEnv,
  // Imported by services behind the routes; never reached by these tests.
  DurableObject: vi.fn(),
  WorkerEntrypoint: vi.fn(),
  WorkflowEntrypoint: vi.fn(),
  waitUntil: () => undefined,
}));
// Keep each route's config so the test calls the handlers the router serves.
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (config: unknown) => config,
}));

type Handler = (context: { request: Request }) => Promise<Response> | Response;
type RouteModule = {
  Route?: { server?: { handlers?: Record<string, Handler | undefined> } };
};

// Every file in this folder: a POST route added later is covered without
// anyone remembering to list it here.
const modules = import.meta.glob<RouteModule>(["./*.ts", "!./*.test.ts"]);

const READ = "test-export-token";
const WRITE = "test-write-token";
const SAM_BOX = "test-sam-box-token";

type Row = { route: string; handler: Handler };
const posts: Row[] = [];
const gets: Row[] = [];
for (const [file, load] of Object.entries(modules)) {
  const handlers = (await load()).Route?.server?.handlers ?? {};
  const route = file.replace(/^\.\//, "").replace(/\.ts$/, "");
  if (handlers.POST) posts.push({ route, handler: handlers.POST });
  if (handlers.GET) gets.push({ route, handler: handlers.GET });
}

function call(row: Row, method: string, bearer?: string) {
  return row.handler({
    request: new Request(`http://localhost/api/internal/${row.route}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body:
        method === "POST" ? JSON.stringify({ domain: "example.com" }) : null,
    }),
  });
}

beforeEach(() => {
  mockEnv.AGENCY_SCORE_EXPORT_TOKEN = READ;
  mockEnv.AGENCY_INTERNAL_WRITE_TOKEN = WRITE;
  mockEnv.SAM_LOOP_BOX_TOKEN = SAM_BOX;
});

describe("internal route bearer scopes", () => {
  it("finds every write and spend route", () => {
    expect(posts.map((row) => row.route).toSorted()).toEqual([
      "agency-ops-artifacts",
      "agency-otto-proposals",
      "audits",
      "ga4",
      "gsc",
      "loops-enabled",
      "projects",
      "sam-box-abandon",
      "sam-box-claim",
      "sam-box-result",
      "schedules",
      "tracker",
      "trigger-sam-loops",
    ]);
    expect(gets.length).toBeGreaterThanOrEqual(12);
  });

  it.each(posts)(
    "POST $route refuses the read-only export token",
    async (row) => {
      const res = await call(row, "POST", READ);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    },
  );

  it.each(posts)("POST $route refuses a missing bearer", async (row) => {
    expect((await call(row, "POST")).status).toBe(401);
  });

  it.each(gets)("GET $route refuses the write token", async (row) => {
    const res = await call(row, "GET", WRITE);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });
});
