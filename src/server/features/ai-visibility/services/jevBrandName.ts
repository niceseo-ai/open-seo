import { getRequiredEnvValue } from "@/server/lib/runtime-env";
import {
  JEV_DECISIONS_URL,
  type JevDecisionBody,
  type JevNamedAnswer,
} from "@/server/features/ai-visibility/services/brandNameDecision";

export const JEV_TIMEOUT_MS = 15_000;

/**
 * One Jev yes/no call. OpenSEO is a Worker, so this uses the Worker's
 * existing OpenRouter key. It does not shell out to the jev command.
 * The key is never logged.
 */
export async function askJevNamed(
  body: JevDecisionBody,
): Promise<JevNamedAnswer> {
  const apiKey = await getRequiredEnvValue("OPENROUTER_API_KEY");
  // A hung call must never stall the weekly run: give up after 15 seconds and
  // let the caller keep the matcher's answer for this one.
  const response = await fetch(JEV_DECISIONS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(JEV_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`jev_http_${response.status}`);
  }
  const payload: unknown = await response.json();
  const record = isRecord(payload) ? payload : {};
  const answers = isRecord(record.answers) ? record.answers : {};
  const named = isRecord(answers.named) ? answers.named : {};
  const usage = isRecord(record.usage) ? record.usage : {};
  // An explicit 0 is a reported cost; anything unusable is unknown (null),
  // so the caller keeps its estimate. -0 reads as 0.
  const cost = usage.cost;
  const costUsd =
    typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      ? cost + 0
      : null;
  // A reply with no usable probability may still have been billed: hand back
  // its reported cost so the caller settles it, and a null p so it stays
  // undecided.
  const p = named.noul;
  return {
    p: typeof p === "number" && Number.isFinite(p) ? p : null,
    costUsd,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
