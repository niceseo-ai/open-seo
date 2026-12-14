import { describe, expect, it } from "vitest";
import { AppError } from "@/server/lib/errors";
import { mcpClientErrorMessage } from "./client-error";

describe("mcpClientErrorMessage", () => {
  it("keeps a short application message and a zero-safe code", () => {
    expect(
      mcpClientErrorMessage(
        new AppError(
          "VALIDATION_ERROR",
          "target needs at least one of cid, placeId, or name.",
        ),
        "Request failed.",
      ),
    ).toBe("target needs at least one of cid, placeId, or name.");
    expect(
      mcpClientErrorMessage(new AppError("NOT_FOUND"), "Request failed."),
    ).toBe("NOT_FOUND");
  });

  it("drops upstream dumps, SQL, and URLs instead of echoing them", () => {
    const dumped = new AppError(
      "INTERNAL_ERROR",
      "postgres syntax error select token from users https://db.internal/?token=synthetic",
    );
    const message = mcpClientErrorMessage(dumped, "Request failed.");
    expect(message).toBe("INTERNAL_ERROR");
    expect(message).not.toContain("synthetic");
    expect(message).not.toContain("postgres");

    const leaked = mcpClientErrorMessage(
      new Error("https://metrics.example/?t=synthetic Bearer secret"),
      "Request failed.",
    );
    expect(leaked).toBe("Request failed.");
    expect(leaked).not.toContain("synthetic");
  });
});
