import { describe, expect, it } from "vitest";
import { aiVisibilityRequestFingerprint } from "./manualAiVisibilityQueueContract";

// Moved from manualAiVisibilityQueue.test.ts to keep that file under max-lines.
const snapshot = {
  config: {
    id: "config1",
    projectId: "project1",
    brand: "Acme",
    competitors: "[]",
    platforms: '["chat_gpt"]',
    promptSetVersion: 1,
    isActive: true,
    scheduleInterval: "manual",
  },
  project: {
    id: "project1",
    domain: "example.test",
    locationCode: 2124,
    languageCode: "en",
  },
  prompts: [{ id: "prompt1", prompt: "best local service" }],
};

describe("aiVisibilityRequestFingerprint", () => {
  it("binds the lookup mode and treats an omitted setting as false", async () => {
    const fingerprint = (skipBrandLookup: boolean) =>
      aiVisibilityRequestFingerprint({
        ...snapshot,
        config: { ...snapshot.config, skipBrandLookup },
      });
    const original = await aiVisibilityRequestFingerprint(snapshot);
    expect(await fingerprint(false)).toBe(original);
    expect(await fingerprint(true)).not.toBe(original);
  });

  it.each(["id", "projectId"])("binds the config %s", async (field) => {
    const before = await aiVisibilityRequestFingerprint(snapshot);
    const after = await aiVisibilityRequestFingerprint({
      ...snapshot,
      config: { ...snapshot.config, [field]: "other" },
    });
    expect(after).not.toBe(before);
  });
});
