/**
 * Bare hostname used to find a project and to identity a proposal.
 *
 * The host is whatever the URL actually opens. A port, a trailing dot, a
 * query, or a username must not resolve a different project: cutting at the
 * first colon turned `user:pass@client.com` into the project `user`.
 */
export function normalizeProjectDomain(
  raw: string | null | undefined,
): string | null {
  if (raw == null) return null;
  let input = raw.trim().toLowerCase();
  if (!input) return null;
  if (input.startsWith("//")) input = `https:${input}`;
  else if (!/^[a-z][a-z\d+.-]*:\/\//.test(input)) input = `https://${input}`;

  let hostname: string;
  try {
    hostname = new URL(input).hostname;
  } catch {
    return null;
  }
  if (hostname.startsWith("www.")) hostname = hostname.slice(4);
  hostname = hostname.replace(/\.+$/, "");
  return hostname || null;
}
