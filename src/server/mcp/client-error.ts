import { asAppError, toClientError } from "@/server/lib/errors";
import type { ErrorCode } from "@/shared/error-codes";

// Only these codes have messages we wrote for the caller. Everything else,
// including INTERNAL_ERROR, UPSTREAM_UNAVAILABLE, and DATAFORSEO_AUTH_FAILED,
// is replaced by the code. AUTH_CONFIG_MISSING is the exception handled by
// toClientError (static setup guidance).
const CLIENT_MESSAGE_ERROR_CODES = new Set<ErrorCode>([
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "FORBIDDEN",
  "CONFLICT",
  "PAYMENT_REQUIRED",
  "INSUFFICIENT_CREDITS",
  "BACKLINKS_BILLING_ISSUE",
  "AI_SEARCH_BILLING_ISSUE",
  "AUDIT_CAPACITY_REACHED",
  "AUDIT_PAGE_LIMIT_EXCEEDED",
  "AUDIT_ALREADY_RUNNING",
  "CRAWL_TARGET_BLOCKED",
  "RATE_LIMITED",
]);

// Defense in depth for allowlisted messages. Reject stacks, SQL, driver
// names, credentials, and any URL-like scheme.
const UNSAFE_APP_MESSAGE_PATTERNS = [
  /[\r\n]/,
  /\bselect\b[\s\S]*?\bfrom\b/i,
  /\b(insert\s+into|update\s+\S+\s+set|delete\s+from|drop\s+table)\b/i,
  /postgres|sqlite|d1_error|drizzle|relation\s+"|syntax error/i,
  /bearer|basic\s+[a-z0-9+/=]{8,}|authorization\s*[:=]|cookie\s*[:=]|api[_-]?key|password\s*[:=]|token\s*[:=]|secret/i,
  /[a-z][a-z0-9+.-]*:\/\//i,
];

// Paid DataForSEO ids are `google:<id>`, `extended:<id>`, or a bare id.
const SAFE_TASK_ID = /^(?:(?:google|extended):)?[A-Za-z0-9_-]{1,120}$/;

function isSafeAppMessage(message: string): boolean {
  if (message.length === 0 || message.length > 300) return false;
  return !UNSAFE_APP_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

function resumeHint(details: Record<string, string> | undefined): string {
  const taskId = details?.resumableTaskId;
  if (taskId == null || !SAFE_TASK_ID.test(taskId)) return "";
  if (UNSAFE_APP_MESSAGE_PATTERNS.some((pattern) => pattern.test(taskId))) {
    return "";
  }
  return ` The queued task is still collectable — call again with taskId "${taskId}" at no extra cost.`;
}

/** Text that is safe to put in an MCP tool payload or a rethrown client error. */
export function mcpClientErrorMessage(
  error: unknown,
  fallback: string,
): string {
  const appError = asAppError(error);
  if (!appError) return fallback;

  const hint = resumeHint(appError.details);
  const exposed = toClientError(appError).message;
  // AUTH_CONFIG_MISSING keeps toClientError's "CODE: guidance" text, which
  // intentionally includes a setup URL.
  if (exposed !== appError.code) return `${exposed}${hint}`;
  if (
    CLIENT_MESSAGE_ERROR_CODES.has(appError.code) &&
    appError.message !== appError.code &&
    isSafeAppMessage(appError.message)
  ) {
    return `${appError.message}${hint}`;
  }
  return `${appError.code}${hint}`;
}
