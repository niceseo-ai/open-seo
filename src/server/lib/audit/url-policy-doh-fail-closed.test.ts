import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppError } from "@/server/lib/errors";
import { normalizeAndValidateStartUrl } from "@/server/lib/audit/url-policy";

const blocked = {
  code: "CRAWL_TARGET_BLOCKED",
} satisfies Partial<AppError>;

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/dns-json" },
    }),
  );
}

function stubDoh(respond: (recordType: "A" | "AAAA") => Promise<Response>) {
  vi.mocked(fetch).mockImplementation((input) => {
    const url = String(input instanceof Request ? input.url : input);
    return respond(url.includes("type=AAAA") ? "AAAA" : "A");
  });
}

function address(recordType: "A" | "AAAA") {
  return recordType === "AAAA"
    ? { type: 28, data: "2606:4700:4700::1111" }
    : { type: 1, data: "93.184.216.34" };
}

describe("normalizeAndValidateStartUrl DoH fail-closed", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails closed when DoH aborts or times out", async () => {
    vi.mocked(fetch).mockRejectedValue(
      new DOMException("The operation was aborted", "AbortError"),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("fails closed on HTTP 500", async () => {
    stubDoh(() => Promise.resolve(new Response("upstream", { status: 500 })));
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it.each([2, 3, 5])("fails closed when DNS Status is %s", async (status) => {
    stubDoh(() => jsonResponse({ Status: status, Answer: [] }));
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("fails closed on malformed DoH JSON", async () => {
    stubDoh(() =>
      Promise.resolve(
        new Response("not-json", {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        }),
      ),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("fails closed when Answer is missing or empty for both families", async () => {
    stubDoh(() => jsonResponse({ Status: 0 }));
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);

    stubDoh(() => jsonResponse({ Status: 0, Answer: [] }));
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("fails closed when the answer has no A or AAAA records", async () => {
    stubDoh(() =>
      jsonResponse({
        Status: 0,
        Answer: [{ type: 5, data: "cdn.example." }],
      }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("fails closed on a CNAME to metadata.google.internal even with a public address", async () => {
    stubDoh((recordType) =>
      jsonResponse({
        Status: 0,
        Answer: [
          { type: 5, data: "metadata.google.internal." },
          address(recordType),
        ],
      }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it.each([
    ["localhost.", "localhost"],
    ["printer.local.", "*.local"],
    ["db.internal.", "*.internal"],
    ["10.0.0.5", "private literal"],
  ])("fails closed on a CNAME to %s (%s)", async (target) => {
    stubDoh(() =>
      jsonResponse({
        Status: 0,
        Answer: [
          { type: 5, data: target },
          { type: 1, data: "93.184.216.34" },
        ],
      }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("allows a hostname when both A and AAAA are public", async () => {
    stubDoh((recordType) =>
      jsonResponse({ Status: 0, Answer: [address(recordType)] }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/path"),
    ).resolves.toBe("https://example.com/path");
  });

  it("allows a public address accompanied by a benign CNAME", async () => {
    stubDoh((recordType) =>
      jsonResponse({
        Status: 0,
        Answer: [{ type: 5, data: "example.com." }, address(recordType)],
      }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://www.example.com/"),
    ).resolves.toBe("https://www.example.com/");
  });
});
