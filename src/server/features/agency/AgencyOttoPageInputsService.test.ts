import { beforeEach, describe, expect, it, vi } from "vitest";

// Rows here mirror real board data from 2026-09-18, when 18 of 39 clients had
// their "homepage" SEO checks scored against the wrong page. Two of them were
// scored against a different domain entirely.

const queue: unknown[][] = [];

function rowUrl(row: unknown): string | null {
  if (typeof row !== "object" || row === null || !("url" in row)) return null;
  return typeof row.url === "string" ? row.url : null;
}

function builder() {
  let rootUrls: readonly string[] | null = null;
  let rowLimit: number | null = null;
  const b: Record<string, unknown> = {};
  const self = () => b;
  b.from = self;
  b.orderBy = self;
  b.where = (clause?: { __rootUrls?: readonly string[] }) => {
    if (clause && Array.isArray(clause.__rootUrls)) {
      rootUrls = clause.__rootUrls;
    }
    return b;
  };
  b.limit = (count: number) => {
    rowLimit = count;
    return b;
  };
  // oxlint-disable-next-line unicorn/no-thenable -- the query stand-in is awaited like a Drizzle builder
  b.then = (
    resolve: (value: unknown) => unknown,
    reject: (reason: unknown) => unknown,
  ) => {
    const next = queue.shift() ?? [];
    let rows: unknown[] = Array.isArray(next) ? next : [];
    if (rootUrls) {
      const allowed = new Set(rootUrls);
      rows = rows.filter((row) => {
        const url = rowUrl(row);
        return url != null && allowed.has(url);
      });
      if (rowLimit != null) rows = rows.slice(0, rowLimit);
    }
    return Promise.resolve(rows).then(resolve, reject);
  };
  return b;
}

vi.mock("drizzle-orm", () => ({
  and: (...parts: unknown[]) => {
    for (const part of parts) {
      if (
        typeof part !== "object" ||
        part === null ||
        !("__rootUrls" in part)
      ) {
        continue;
      }
      const urls = part.__rootUrls;
      if (!Array.isArray(urls)) continue;
      const strings: string[] = [];
      let allStrings = true;
      for (const url of urls) {
        if (typeof url !== "string") {
          allStrings = false;
          break;
        }
        strings.push(url);
      }
      if (allStrings) return { __rootUrls: strings };
    }
    return {};
  },
  asc: () => ({}),
  eq: () => ({}),
  inArray: (_column: unknown, values: unknown) => {
    const urls: string[] = [];
    if (Array.isArray(values)) {
      for (const value of values) {
        if (typeof value === "string") urls.push(value);
      }
    }
    return { __rootUrls: urls };
  },
  isNull: () => ({}),
}));
vi.mock("@/db", () => ({ db: { select: () => builder() } }));
vi.mock("@/db/schema", () => ({
  auditPages: {
    url: {},
    statusCode: {},
    title: {},
    metaDescription: {},
    canonicalUrl: {},
    ogTitle: {},
    ogDescription: {},
    h1Count: {},
    wordCount: {},
    imagesMissingAlt: {},
    crawlDepth: {},
    auditId: {},
    fetchClass: {},
  },
  projects: { organizationId: {}, archivedAt: {}, domain: {}, name: {} },
}));

vi.mock("@/server/features/projects/repositories/ProjectRepository", () => ({
  ProjectRepository: {
    // Project resolution is covered in AgencyOttoPageInputsService.resolution.test.ts;
    // here the first queued rows stand in for the resolved project.
    resolveProjectByDomain: async () => queue.shift()?.[0] ?? null,
  },
}));

const audit: {
  id: string;
  startUrl: string | null;
  completedAt: string | null;
  startedAt: string | null;
} = {
  id: "a1",
  startUrl: null,
  completedAt: "2026-09-17T04:26:06Z",
  startedAt: null,
};

vi.mock("@/server/features/audit/repositories/AuditRepository", () => ({
  AuditRepository: { getLatestAuditForProject: async () => audit },
}));

const { getAgencyOttoPageInputs } =
  await import("./AgencyOttoPageInputsService");

const page = (url: string) => ({
  url,
  statusCode: 200,
  title: url,
  metaDescription: "d",
  canonicalUrl: url,
  ogTitle: null,
  ogDescription: null,
  h1Count: 1,
  wordCount: 400,
  imagesMissingAlt: 0,
  crawlDepth: 0,
});

const ROOTS = new Set(
  ["https://", "http://"].flatMap((s) =>
    ["", "www."].flatMap((w) => [s + w, s + w]),
  ),
);

function isRootUrl(url: string) {
  try {
    const u = new URL(url);
    return u.pathname === "/" && !u.search;
  } catch {
    return false;
  }
}

/**
 * Three queries run in order: the project row, the limited page window, then
 * the dedicated root lookup. `windowUrls` is what the paged query returns and
 * `allUrls` is everything the audit holds — they differ because the root sorts
 * behind every null-depth row and falls outside the window.
 */
function seed(
  domain: string,
  windowUrls: string[],
  startUrl: string | null = null,
  allUrls: string[] = windowUrls,
) {
  void ROOTS;
  audit.startUrl = startUrl;
  queue.length = 0;
  queue.push([{ id: "p1", name: domain, domain, organizationId: null }]);
  queue.push(windowUrls.toSorted().map(page));
  queue.push(allUrls.filter(isRootUrl).map(page));
}

beforeEach(() => {
  queue.length = 0;
  audit.startUrl = null;
});

describe("homepage selection", () => {
  it("still picks the crawled root when the caller adds a port and a trailing dot", async () => {
    seed("millcreekbakery.ca", [
      "https://www.millcreekbakery.ca/about",
      "https://www.millcreekbakery.ca/",
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "https://WWW.millcreekbakery.ca.:443/menu?ref=1",
      organizationId: null,
    });
    expect(out.domain).toBe("millcreekbakery.ca");
    expect(out.homepage?.url).toBe("https://www.millcreekbakery.ca/");
    expect(out.homepageReason).toBe("ok");
  });

  it("returns the root page of the project's own domain", async () => {
    seed("millcreekbakery.ca", [
      "https://millcreekbakery.ca/about",
      "https://millcreekbakery.ca/",
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "millcreekbakery.ca",
      organizationId: null,
    });
    expect(out.homepage?.path).toBe("/");
    expect(out.homepageReason).toBe("ok");
  });

  it("treats www as the same domain", async () => {
    seed("millcreekbakery.ca", ["https://www.millcreekbakery.ca/"]);
    const out = await getAgencyOttoPageInputs({
      domain: "millcreekbakery.ca",
      organizationId: null,
    });
    expect(out.homepage?.path).toBe("/");
    expect(out.homepageReason).toBe("ok");
  });

  // The regression. Ordering is `asc(crawlDepth), asc(url)`, so when the root
  // page is absent the old `?? pages[0]` fallback returned whichever path
  // sorted first and called it the homepage.
  it("returns null, not the alphabetically-first page, when the root was not crawled", async () => {
    seed("veruminnovations.com", [
      "https://veruminnovations.com/about",
      "https://veruminnovations.com/services",
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "veruminnovations.com",
      organizationId: null,
    });
    expect(out.homepage).toBeNull();
    expect(out.homepageReason).toBe("root_not_in_audit");
  });

  it("does not accept an underscore-prefixed platform endpoint as the homepage", async () => {
    seed("fenskefinancialcoaching.com", [
      "https://www.fenskefinancialcoaching.com/_serverless/challenges-web-serverless/redirect-invite-link?programId=15fe39c6",
      "https://www.fenskefinancialcoaching.com/blog",
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "fenskefinancialcoaching.com",
      organizationId: null,
    });
    expect(out.homepage).toBeNull();
    expect(out.homepageReason).toBe("root_not_in_audit");
  });

  // wellhealthcounselling.com was being scored against consciouspathcounselling.ca.
  it("rejects pages belonging to a different domain", async () => {
    seed("wellhealthcounselling.com", [
      "https://consciouspathcounselling.ca/",
      "https://consciouspathcounselling.ca/about",
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "wellhealthcounselling.com",
      organizationId: null,
    });
    expect(out.homepage).toBeNull();
    expect(out.homepageReason).toBe("no_pages_on_project_domain");
  });

  it("ignores a start URL that points at another domain", async () => {
    seed(
      "cinnamoncounselling.ca",
      ["https://cinnamoncounselling.ca/adhd-coaching"],
      "https://cinnamoncounselling.com/adhd-coaching",
    );
    const out = await getAgencyOttoPageInputs({
      domain: "cinnamoncounselling.ca",
      organizationId: null,
    });
    expect(out.homepage).toBeNull();
    expect(out.homepageReason).toBe("root_not_in_audit");
  });

  it("honours a start URL on the project's own domain", async () => {
    seed(
      "example.ca",
      ["https://example.ca/en/", "https://example.ca/about"],
      "https://example.ca/en/",
    );
    const out = await getAgencyOttoPageInputs({
      domain: "example.ca",
      organizationId: null,
    });
    expect(out.homepage?.path).toBe("/en/");
    expect(out.homepageReason).toBe("ok");
  });

  // The root is stored with crawlDepth 0 while every other page has a null
  // depth. SQLite sorts nulls first on ASC, so the root sits behind all of
  // them and never appears in the limited page window.
  it("finds the root even when it falls outside the paged window", async () => {
    seed(
      "veruminnovations.com",
      [
        "https://veruminnovations.com/about",
        "https://veruminnovations.com/blog",
      ],
      null,
      [
        "https://veruminnovations.com/",
        "https://veruminnovations.com/about",
        "https://veruminnovations.com/blog",
      ],
    );
    const out = await getAgencyOttoPageInputs({
      domain: "veruminnovations.com",
      organizationId: null,
    });
    expect(out.homepage?.url).toBe("https://veruminnovations.com/");
    expect(out.homepageReason).toBe("ok");
  });

  it("finds a root stored with an explicit port when it falls outside the page window", async () => {
    seed(
      "client.example",
      ["https://client.example/about", "https://client.example/blog"],
      null,
      [
        "https://client.example:8443/",
        "https://client.example/about",
        "https://client.example/blog",
      ],
    );
    const out = await getAgencyOttoPageInputs({
      domain: "https://client.example:8443/pricing",
      organizationId: null,
    });
    expect(out.domain).toBe("client.example");
    expect(out.homepage?.url).toBe("https://client.example:8443/");
    expect(out.homepageReason).toBe("ok");
  });

  it("finds a ported root from the audit start URL when the project domain has no port", async () => {
    seed(
      "client.example",
      ["https://client.example/about"],
      "https://user:pass@client.example:8443/",
      ["https://client.example:8443/", "https://client.example/about"],
    );
    const out = await getAgencyOttoPageInputs({
      domain: "client.example",
      organizationId: null,
    });
    expect(out.homepage?.url).toBe("https://client.example:8443/");
    expect(out.homepageReason).toBe("ok");
  });

  it("finds a root stored with an explicit default port", async () => {
    seed("client.example", ["https://client.example/about"], null, [
      "https://client.example:443/",
      "https://client.example/about",
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "client.example",
      organizationId: null,
    });
    expect(out.homepage?.url).toBe("https://client.example:443/");
    expect(out.homepageReason).toBe("ok");
  });

  it("returns the canonical https root when more than four spellings were stored", async () => {
    const canonical = "https://example.ca/";
    const aliases = [
      "http://example.ca/",
      "http://www.example.ca/",
      "http://example.ca./",
      "http://www.example.ca./",
      "https://www.example.ca/",
      "https://example.ca.",
      canonical,
    ];
    seed("example.ca", ["https://example.ca/about"], null, [
      "https://example.ca/about",
      ...aliases,
    ]);
    const out = await getAgencyOttoPageInputs({
      domain: "example.ca",
      organizationId: null,
    });
    expect(aliases.length).toBeGreaterThan(4);
    expect(out.homepage?.url).toBe(canonical);
    expect(out.homepageReason).toBe("ok");
  });

  it("reports when nothing was crawled at all", async () => {
    seed("example.ca", []);
    const out = await getAgencyOttoPageInputs({
      domain: "example.ca",
      organizationId: null,
    });
    expect(out.homepage).toBeNull();
    expect(out.homepageReason).toBe("no_pages_crawled");
  });
});
