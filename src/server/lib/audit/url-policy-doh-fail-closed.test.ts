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

  it("allows an IPv6-only name when A is empty NOERROR and AAAA is public", async () => {
    stubDoh((recordType) =>
      recordType === "A"
        ? jsonResponse({ Status: 0, Answer: [] })
        : jsonResponse({
            Status: 0,
            Answer: [{ type: 28, data: "2606:4700:4700::1111" }],
          }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).resolves.toBe("https://example.com/");
  });

  it("allows an IPv6-only name when the A Answer field is omitted", async () => {
    stubDoh((recordType) =>
      recordType === "A"
        ? jsonResponse({ Status: 0 })
        : jsonResponse({
            Status: 0,
            Answer: [{ type: 28, data: "2606:4700:4700::1111" }],
          }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).resolves.toBe("https://example.com/");
  });

  it("allows a canonical IPv4 octet of 0", async () => {
    stubDoh((recordType) =>
      recordType === "A"
        ? jsonResponse({ Status: 0, Answer: [{ type: 1, data: "1.0.0.1" }] })
        : jsonResponse({ Status: 0, Answer: [address("AAAA")] }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).resolves.toBe("https://example.com/");
  });

  it("blocks a private A record even when AAAA is public", async () => {
    stubDoh((recordType) =>
      recordType === "A"
        ? jsonResponse({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1" }] })
        : jsonResponse({ Status: 0, Answer: [address("AAAA")] }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it.each([
    "::ffff:127.0.0.1",
    "METADATA.GOOGLE.INTERNAL.",
    "metadata.google.internal..",
  ])("fails closed on a CNAME to %s", async (target) => {
    stubDoh((recordType) =>
      jsonResponse({
        Status: 0,
        Answer: [{ type: 5, data: target }, address(recordType)],
      }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it("cancels the unread DoH body when the status is not OK", async () => {
    const cancels: Array<ReturnType<typeof vi.spyOn>> = [];
    stubDoh(() => {
      const response = new Response("rate limited", { status: 429 });
      if (response.body) {
        cancels.push(vi.spyOn(response.body, "cancel"));
      }
      return Promise.resolve(response);
    });
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
    expect(cancels).toHaveLength(2);
    for (const cancel of cancels) {
      expect(cancel).toHaveBeenCalled();
    }
  });

  it.each(["999.999.999.999", "256.0.0.1", "0177.0.0.1"])(
    "rejects non-canonical IPv4 %s",
    async (ip) => {
      stubDoh((recordType) =>
        recordType === "A"
          ? jsonResponse({ Status: 0, Answer: [{ type: 1, data: ip }] })
          : jsonResponse({ Status: 0, Answer: [address("AAAA")] }),
      );
      await expect(
        normalizeAndValidateStartUrl("https://example.com/"),
      ).rejects.toMatchObject(blocked);
    },
  );

  it.each([
    ["a string", "corrupt"],
    ["null", null],
  ])("fails closed when Answer is %s", async (_label, answer) => {
    stubDoh((recordType) =>
      recordType === "A"
        ? jsonResponse({ Status: 0, Answer: answer })
        : jsonResponse({ Status: 0, Answer: [address("AAAA")] }),
    );
    await expect(
      normalizeAndValidateStartUrl("https://example.com/"),
    ).rejects.toMatchObject(blocked);
  });

  it.each([
    ["null", null],
    ["a number", 5],
    ["empty", ""],
  ])(
    "fails closed when CNAME data is %s even with a public address",
    async (_label, data) => {
      stubDoh((recordType) =>
        jsonResponse({
          Status: 0,
          Answer: [{ type: 5, data }, address(recordType)],
        }),
      );
      await expect(
        normalizeAndValidateStartUrl("https://example.com/"),
      ).rejects.toMatchObject(blocked);
    },
  );
});
