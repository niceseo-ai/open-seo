import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {} as {
    AGENCY_SCORE_EXPORT_TOKEN?: string;
    AGENCY_INTERNAL_WRITE_TOKEN?: string;
  },
}));

vi.mock("cloudflare:workers", () => ({ env: mockEnv }));

import { requireInternalBearer } from "./internal-bearer";

const READ = "test-export-token";
const WRITE = "test-write-token";

function request(authorization?: string): Request {
  return new Request("http://localhost/api/internal/x", {
    headers: authorization === undefined ? {} : { authorization },
  });
}

async function expectDenied(
  denied: Response | null,
  status: number,
  error: string,
) {
  expect(denied).not.toBeNull();
  expect(denied?.status).toBe(status);
  expect(await denied?.json()).toEqual({ error });
  expect(denied?.headers.get("cache-control")).toBe("no-store");
}

beforeEach(() => {
  mockEnv.AGENCY_SCORE_EXPORT_TOKEN = READ;
  mockEnv.AGENCY_INTERNAL_WRITE_TOKEN = WRITE;
});

describe("requireInternalBearer read scope", () => {
  it("accepts the export token", () => {
    expect(requireInternalBearer(request(`Bearer ${READ}`), "read")).toBeNull();
  });

  it("accepts a lowercase scheme and surrounding whitespace", () => {
    mockEnv.AGENCY_SCORE_EXPORT_TOKEN = `  ${READ}\n`;
    expect(
      requireInternalBearer(request(`  bearer   ${READ}  `), "read"),
    ).toBeNull();
  });

  it("refuses the write token: each credential has one scope", async () => {
    await expectDenied(
      requireInternalBearer(request(`Bearer ${WRITE}`), "read"),
      401,
      "unauthorized",
    );
  });

  it.each([
    ["missing header", undefined],
    ["empty bearer", "Bearer "],
    ["wrong scheme", `Basic ${READ}`],
    ["wrong token", "Bearer nope"],
    ["token prefix", `Bearer ${READ.slice(0, -1)}`],
    ["token with suffix", `Bearer ${READ}x`],
  ])("returns 401 for %s", async (_label, authorization) => {
    await expectDenied(
      requireInternalBearer(request(authorization), "read"),
      401,
      "unauthorized",
    );
  });

  it.each([
    ["unset", undefined],
    ["blank", "   "],
  ])(
    "returns 503 agency_score_export_disabled when the export token is %s",
    async (_label, value) => {
      mockEnv.AGENCY_SCORE_EXPORT_TOKEN = value;
      await expectDenied(
        requireInternalBearer(request(`Bearer ${READ}`), "read"),
        503,
        "agency_score_export_disabled",
      );
    },
  );
});

describe("requireInternalBearer write scope", () => {
  it("accepts the write token", () => {
    expect(
      requireInternalBearer(request(`Bearer ${WRITE}`), "write"),
    ).toBeNull();
  });

  it("refuses the export token on a write (a leaked read token cannot write or spend)", async () => {
    await expectDenied(
      requireInternalBearer(request(`Bearer ${READ}`), "write"),
      401,
      "unauthorized",
    );
  });

  it("returns 401 without a bearer", async () => {
    await expectDenied(
      requireInternalBearer(request(), "write"),
      401,
      "unauthorized",
    );
  });

  it("works without an export token configured", () => {
    delete mockEnv.AGENCY_SCORE_EXPORT_TOKEN;
    expect(
      requireInternalBearer(request(`Bearer ${WRITE}`), "write"),
    ).toBeNull();
  });

  it.each([
    ["unset", undefined],
    ["blank", "  "],
  ])(
    "fails closed with 503 when the write token is %s, even for the export token",
    async (_label, value) => {
      mockEnv.AGENCY_INTERNAL_WRITE_TOKEN = value;
      for (const token of [READ, WRITE]) {
        await expectDenied(
          requireInternalBearer(request(`Bearer ${token}`), "write"),
          503,
          "agency_internal_write_disabled",
        );
      }
    },
  );

  it("fails closed when the write token equals the export token", async () => {
    mockEnv.AGENCY_INTERNAL_WRITE_TOKEN = ` ${READ} `;
    await expectDenied(
      requireInternalBearer(request(`Bearer ${READ}`), "write"),
      503,
      "agency_internal_write_disabled",
    );
    // Reads keep working with the export token.
    expect(requireInternalBearer(request(`Bearer ${READ}`), "read")).toBeNull();
  });
});
