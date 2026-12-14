import { AppError, toClientError } from "@/server/lib/errors";

// AppError text is written by us and is usually safe to show. Reject anything
// that looks like a stack, a SQL fragment, a URL, or a credential. Plain
// errors from drivers and fetch are never shown.
const UNSAFE_APP_MESSAGE =
  /[\r\n]|bearer|authorization\s*[:=]|api[_-]?key|password\s*[:=]|\bsecret\b|postgres|syntax error|select\s+\S+\s+from|insert\s+into|https?:\/\//i;

function isSafeAppMessage(message: string): boolean {
  if (message.length === 0 || message.length > 300) return false;
  return !UNSAFE_APP_MESSAGE.test(message);
}

/** Text that is safe to put in an MCP tool payload or a rethrown client error. */
export function mcpClientErrorMessage(
  error: unknown,
  fallback: string,
): string {
  if (error instanceof AppError) {
    const exposed = toClientError(error).message;
    if (exposed !== error.code) return exposed;
    if (error.message !== error.code && isSafeAppMessage(error.message)) {
      return error.message;
    }
    return error.code;
  }
  return fallback;
}
