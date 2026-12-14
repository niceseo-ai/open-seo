/**
 * DB-only page SEO fields for HomeGrown OTTO (scan → fixgen).
 * Never calls DataForSEO — reads the latest completed site-audit pages only.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { auditPages } from "@/db/schema";
import { AuditRepository } from "@/server/features/audit/repositories/AuditRepository";
import { normalizeProjectDomain } from "@/server/features/projects/projectDomain";
import { ProjectRepository } from "@/server/features/projects/repositories/ProjectRepository";

export type AgencyOttoPage = {
  url: string;
  path: string;
  httpStatus: number | null;
  title: string | null;
  titleLength: number | null;
  description: string | null;
  descriptionLength: number | null;
  canonical: string | null;
  ogTitle: string | null;
  ogDescription: string | null;
  h1Count: number;
  wordCount: number;
  imagesMissingAlt: number;
  checksFlagged: string[];
};

export type AgencyOttoPageInputs = {
  domain: string;
  projectId: string | null;
  projectName: string | null;
  auditId: string | null;
  capturedAt: string | null;
  source: "openseo_audit_pages";
  homepage: AgencyOttoPage | null;
  /**
   * Why `homepage` is null, so a missing homepage reads as a finding rather
   * than a blank cell. "ok" whenever homepage is non-null.
   */
  homepageReason: HomepageReason;
  pages: AgencyOttoPage[];
};

export type HomepageReason =
  | "ok"
  | "no_pages_crawled"
  | "no_pages_on_project_domain"
  | "root_not_in_audit";

function domainsMatch(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  const left = normalizeProjectDomain(a);
  const right = normalizeProjectDomain(b);
  return left != null && left === right;
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname || "/";
  } catch {
    return "/";
  }
}

function flagChecks(page: {
  title: string | null;
  metaDescription: string | null;
  canonicalUrl: string | null;
  h1Count: number;
  wordCount: number;
  imagesMissingAlt: number;
}): string[] {
  const flags: string[] = [];
  const title = page.title?.trim() ?? "";
  const description = page.metaDescription?.trim() ?? "";
  if (!title) flags.push("title_missing");
  else if (title.length > 60) flags.push("title_too_long");
  else if (title.length < 30) flags.push("title_too_short");
  if (!description) flags.push("description_missing");
  else if (description.length > 160) flags.push("description_too_long");
  else if (description.length < 70) flags.push("description_too_short");
  if (!page.canonicalUrl) flags.push("canonical_missing");
  if (page.h1Count === 0) flags.push("h1_missing");
  else if (page.h1Count > 1) flags.push("h1_multiple");
  if (page.wordCount > 0 && page.wordCount < 300) flags.push("thin_content");
  if (page.imagesMissingAlt > 0) flags.push("images_missing_alt");
  return flags;
}

function toOttoPage(row: {
  url: string;
  statusCode: number | null;
  title: string | null;
  metaDescription: string | null;
  canonicalUrl: string | null;
  ogTitle: string | null;
  ogDescription: string | null;
  h1Count: number;
  wordCount: number;
  imagesMissingAlt: number;
}): AgencyOttoPage {
  const title = row.title;
  const description = row.metaDescription;
  return {
    url: row.url,
    path: pathOf(row.url),
    httpStatus: row.statusCode,
    title,
    titleLength: title?.length ?? null,
    description,
    descriptionLength: description?.length ?? null,
    canonical: row.canonicalUrl,
    ogTitle: row.ogTitle,
    ogDescription: row.ogDescription,
    h1Count: row.h1Count,
    wordCount: row.wordCount,
    imagesMissingAlt: row.imagesMissingAlt,
    checksFlagged: flagChecks(row),
  };
}

async function findProject(organizationId: string | null, domain: string) {
  return ProjectRepository.resolveProjectByDomain({ domain, organizationId });
}

/**
 * Port written on a URL, including a default port the URL parser would strip.
 * `https://client.com:443/` and `https://client.com:8443/` both count: the
 * crawler stores the string it fetched, while `normalizeProjectDomain` keeps
 * only the hostname.
 */
function explicitPort(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let input = trimmed;
  if (input.startsWith("//")) input = `https:${input}`;
  else if (!/^[a-z][a-z\d+.-]*:\/\//i.test(input)) input = `https://${input}`;

  try {
    const url = new URL(input);
    if (url.port) return url.port;
    // `URL.port` is empty for a scheme's default port, but the crawler can
    // still have stored `:443` or `:80` in the page URL.
    const authority =
      input.slice(input.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
    const host = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    return host.match(/:(\d+)$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

function collectExplicitPorts(
  ...raws: Array<string | null | undefined>
): string[] {
  const ports: string[] = [];
  const seen = new Set<string>();
  for (const raw of raws) {
    const port = explicitPort(raw);
    if (!port || seen.has(port)) continue;
    seen.add(port);
    ports.push(port);
  }
  return ports;
}

/**
 * Every spelling of a domain's root that a crawler might have stored.
 *
 * The homepage cannot be found by paging the audit: pages are ordered by
 * `crawlDepth ASC`, only the root carries a depth (every other row is null),
 * and SQLite sorts nulls first — so the root sits behind every other page and
 * falls outside the row limit on any site with more than a couple of pages.
 * It is fetched by URL instead.
 *
 * Spellings include the portless host plus any port on the caller's domain or
 * the audit start URL. Default ports are always included too, because a crawl
 * can store `:443` or `:80` even when the project domain was saved without one.
 * Portless `https://host/` stays first so a later sort prefers that canonical
 * root when several aliases were crawled.
 */
function rootUrlVariants(
  domain: string,
  extraPorts: readonly string[] = [],
): string[] {
  const bare = normalizeProjectDomain(domain);
  if (!bare) return [];
  const hosts = [bare, `www.${bare}`, `${bare}.`, `www.${bare}.`];
  const schemes = [
    { scheme: "https", defaultPort: "443" },
    { scheme: "http", defaultPort: "80" },
  ] as const;
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (url: string) => {
    if (seen.has(url)) return;
    seen.add(url);
    out.push(url);
  };

  for (const { scheme } of schemes) {
    for (const host of hosts) {
      push(`${scheme}://${host}/`);
      push(`${scheme}://${host}`);
    }
  }

  for (const { scheme, defaultPort } of schemes) {
    const ports: string[] = [defaultPort];
    for (const port of extraPorts) {
      if (port !== defaultPort && !ports.includes(port)) ports.push(port);
    }
    for (const host of hosts) {
      for (const port of ports) {
        push(`${scheme}://${host}:${port}/`);
        push(`${scheme}://${host}:${port}`);
      }
    }
  }
  return out;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function isRootPath(path: string): boolean {
  return path === "/" || path === "";
}

/**
 * The homepage is the crawled root page of the project's OWN domain.
 *
 * This used to fall back to `pages[0]` when no root page was found. Pages are
 * ordered by crawl depth then URL ascending, so that fallback silently returned
 * the alphabetically-first page and labelled it the homepage — "/about",
 * "/blog", "/_serverless/...". Every downstream title, description and H1 check
 * then scored the wrong page, and nothing in the output said so. It also never
 * checked the host, so an audit that had crawled a different domain entirely
 * was accepted without complaint.
 *
 * Both failures are now explicit: a homepage is returned only when it is the
 * root of the project's own domain, and otherwise the caller gets null plus a
 * reason. A missing homepage is a finding, not something to paper over.
 */
function pickHomepage(
  pages: AgencyOttoPage[],
  startUrl: string | null,
  domain: string,
): { homepage: AgencyOttoPage | null; reason: HomepageReason } {
  if (pages.length === 0) {
    return { homepage: null, reason: "no_pages_crawled" };
  }

  const onDomain = pages.filter((page) =>
    domainsMatch(hostOf(page.url), domain),
  );
  if (onDomain.length === 0) {
    return { homepage: null, reason: "no_pages_on_project_domain" };
  }

  // Honour an explicit audit start URL, but only on the project's own domain.
  if (startUrl && domainsMatch(hostOf(startUrl), domain)) {
    const startPath = pathOf(startUrl);
    const match = onDomain.find((page) => page.path === startPath);
    if (match) return { homepage: match, reason: "ok" };
  }

  const root = onDomain.find((page) => isRootPath(page.path));
  return root
    ? { homepage: root, reason: "ok" }
    : { homepage: null, reason: "root_not_in_audit" };
}

export async function getAgencyOttoPageInputs(input: {
  domain: string;
  // The caller's organization. `null` is the unscoped Hermes export and is
  // only reachable through getAgencyOttoPageInputsGlobal; "" is refused.
  organizationId: string | null;
  limit?: number;
}): Promise<AgencyOttoPageInputs> {
  const domain = normalizeProjectDomain(input.domain) ?? "";
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const empty: AgencyOttoPageInputs = {
    domain,
    projectId: null,
    projectName: null,
    auditId: null,
    capturedAt: null,
    source: "openseo_audit_pages",
    homepage: null,
    homepageReason: "no_pages_crawled",
    pages: [],
  };

  const project = await findProject(input.organizationId, domain);
  if (!project) return empty;

  const audit = await AuditRepository.getLatestAuditForProject(project.id);
  if (!audit) {
    return {
      ...empty,
      projectId: project.id,
      projectName: project.name,
    };
  }

  const rows = await db
    .select({
      url: auditPages.url,
      statusCode: auditPages.statusCode,
      title: auditPages.title,
      metaDescription: auditPages.metaDescription,
      canonicalUrl: auditPages.canonicalUrl,
      ogTitle: auditPages.ogTitle,
      ogDescription: auditPages.ogDescription,
      h1Count: auditPages.h1Count,
      wordCount: auditPages.wordCount,
      imagesMissingAlt: auditPages.imagesMissingAlt,
      crawlDepth: auditPages.crawlDepth,
    })
    .from(auditPages)
    .where(
      and(eq(auditPages.auditId, audit.id), eq(auditPages.fetchClass, "ok")),
    )
    .orderBy(asc(auditPages.crawlDepth), asc(auditPages.url))
    .limit(limit);

  const pages = rows.map(toOttoPage);

  const variants = rootUrlVariants(
    domain,
    collectExplicitPorts(input.domain, audit.startUrl),
  );
  const rootRank = new Map(variants.map((url, index) => [url, index]));
  // The lookup is unordered. A cap smaller than the spelling list can drop
  // `https://host/` and leave a dotted or http alias as the homepage.
  const rootRows = (
    await db
      .select({
        url: auditPages.url,
        statusCode: auditPages.statusCode,
        title: auditPages.title,
        metaDescription: auditPages.metaDescription,
        canonicalUrl: auditPages.canonicalUrl,
        ogTitle: auditPages.ogTitle,
        ogDescription: auditPages.ogDescription,
        h1Count: auditPages.h1Count,
        wordCount: auditPages.wordCount,
        imagesMissingAlt: auditPages.imagesMissingAlt,
      })
      .from(auditPages)
      .where(
        and(
          eq(auditPages.auditId, audit.id),
          eq(auditPages.fetchClass, "ok"),
          inArray(auditPages.url, variants),
        ),
      )
      .limit(variants.length)
  ).toSorted(
    (a, b) =>
      (rootRank.get(a.url) ?? Number.MAX_SAFE_INTEGER) -
      (rootRank.get(b.url) ?? Number.MAX_SAFE_INTEGER),
  );

  const picked = pickHomepage(
    [...rootRows.map(toOttoPage), ...pages],
    audit.startUrl,
    domain,
  );
  return {
    domain,
    projectId: project.id,
    projectName: project.name,
    auditId: audit.id,
    capturedAt: audit.completedAt ?? audit.startedAt ?? null,
    source: "openseo_audit_pages",
    homepage: picked.homepage,
    homepageReason: picked.reason,
    pages,
  };
}

export async function getAgencyOttoPageInputsGlobal(domain: string) {
  return getAgencyOttoPageInputs({ domain, organizationId: null });
}
