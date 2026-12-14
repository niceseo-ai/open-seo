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

  it("strips internal, upstream, and auth failures to the code", () => {
    expect(
      mcpClientErrorMessage(
        new AppError(
          "INTERNAL_ERROR",
          "DataForSEO task missing billing metadata for the paid task",
        ),
        "Request failed.",
      ),
    ).toBe("INTERNAL_ERROR");
    expect(
      mcpClientErrorMessage(
        new AppError("UPSTREAM_UNAVAILABLE", "gateway timed out"),
        "Request failed.",
      ),
    ).toBe("UPSTREAM_UNAVAILABLE");
    expect(
      mcpClientErrorMessage(
        new AppError("DATAFORSEO_AUTH_FAILED", "login rejected"),
        "Request failed.",
      ),
    ).toBe("DATAFORSEO_AUTH_FAILED");
  });

  it("rejects SQL, tokens, sqlite, and basic auth inside allowlisted messages", () => {
    const leaked = [
      "select id, email from users",
      "token=synthetic-value",
      "client_secret leaked",
      "SQLITE_ERROR: no such table",
      "Basic dG9rZW4xMjM=",
    ];
    for (const message of leaked) {
      const exposed = mcpClientErrorMessage(
        new AppError("VALIDATION_ERROR", message),
        "Request failed.",
      );
      expect(exposed).toBe("VALIDATION_ERROR");
      expect(exposed).not.toContain("synthetic");
      expect(exposed).not.toContain("email");
      expect(exposed).not.toContain("SQLITE");
      expect(exposed).not.toContain("dG9r");
    }
  });

  it("returns the code from a plain Error whose message is an error code", () => {
    expect(
      mcpClientErrorMessage(new Error("NOT_FOUND"), "Request failed."),
    ).toBe("NOT_FOUND");
  });

  it("appends a safe resume hint without the upstream text", () => {
    const message = mcpClientErrorMessage(
      new AppError(
        "UPSTREAM_UNAVAILABLE",
        "https://api.example/task?token=synthetic",
        { resumableTaskId: "google:task-1" },
      ),
      "Request failed.",
    );
    expect(message).toBe(
      'UPSTREAM_UNAVAILABLE The queued task is still collectable — call again with taskId "google:task-1" at no extra cost.',
    );
    expect(message).not.toContain("synthetic");
    expect(message).not.toContain("https://");

    const internal = mcpClientErrorMessage(
      new AppError(
        "INTERNAL_ERROR",
        "DataForSEO task missing billing metadata",
        {
          resumableTaskId: "google:task-1",
        },
      ),
      "Request failed.",
    );
    expect(internal).toContain('taskId "google:task-1"');
    expect(internal).not.toContain("billing");
  });

  it("drops a resume id that is not a safe task id", () => {
    const message = mcpClientErrorMessage(
      new AppError("INTERNAL_ERROR", "boom", {
        resumableTaskId: "https://evil.example/task",
      }),
      "Request failed.",
    );
    expect(message).toBe("INTERNAL_ERROR");
    expect(message).not.toContain("evil");
  });
});
