import { describe, expect, it } from "vitest";

import { SignInRequiredError } from "#/client/errors";
import { shapeInspection } from "#/client/shape";
import { indexingBlocker } from "#/tools/inspection";
import {
  CLIENT_ENV,
  connect,
  googleError,
  jsonResponse,
  on,
  WRITE_ENV,
  type Call,
} from "#test/helpers";

const INSPECT = "/v1/urlInspection/index:inspect";

const inspection = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  inspectionResult: {
    inspectionResultLink: "https://search.google.com/search-console/inspect?resource_id=x&id=y",
    indexStatusResult: {
      verdict: "PASS",
      coverageState: "Submitted and indexed",
      robotsTxtState: "ALLOWED",
      indexingState: "INDEXING_ALLOWED",
      lastCrawlTime: "2026-11-10T08:00:00Z",
      pageFetchState: "SUCCESSFUL",
      googleCanonical: "https://www.example.com/a",
      userCanonical: "https://www.example.com/a",
      sitemap: ["https://www.example.com/sitemap.xml"],
      referringUrls: Array.from({ length: 14 }, (_, i) => `https://www.example.com/r${i}`),
      crawledAs: "MOBILE",
      ...over,
    },
    mobileUsabilityResult: { verdict: "PASS", issues: [] },
    ...extra,
  },
});

describe("shapeInspection", () => {
  it("flattens the index status and caps referring URLs", () => {
    const s = shapeInspection(inspection(), "https://www.example.com/a");
    expect(s).toMatchObject({
      url: "https://www.example.com/a",
      verdict: "PASS",
      coverage_state: "Submitted and indexed",
      indexing_state: "INDEXING_ALLOWED",
      robots_txt_state: "ALLOWED",
      page_fetch_state: "SUCCESSFUL",
      last_crawl_time: "2026-11-10T08:00:00Z",
      crawled_as: "MOBILE",
      canonical_mismatch: false,
      sitemaps: ["https://www.example.com/sitemap.xml"],
      referring_urls_total: 14,
      inspection_link: expect.stringContaining("search.google.com"),
    });
    expect(s.referring_urls).toHaveLength(10);
    // Deprecated upstream; dropped.
    expect(JSON.stringify(s)).not.toContain("mobile");
  });

  it("flags a canonical Google chose over the declared one", () => {
    const s = shapeInspection(
      inspection({
        verdict: "NEUTRAL",
        coverageState: "Duplicate, Google chose different canonical than user",
        googleCanonical: "https://www.example.com/b",
      }),
      "https://www.example.com/a",
    );
    expect(s.canonical_mismatch).toBe(true);
    expect(s.google_canonical).toBe("https://www.example.com/b");
    expect(s.user_canonical).toBe("https://www.example.com/a");
  });

  it("drops _UNSPECIFIED enums and summarizes rich results", () => {
    const s = shapeInspection(
      inspection(
        { crawledAs: "CRAWLING_USER_AGENT_UNSPECIFIED", userCanonical: undefined },
        {
          richResultsResult: {
            verdict: "PARTIAL",
            detectedItems: [
              {
                richResultType: "Product snippets",
                items: [
                  {
                    name: "Shoe",
                    issues: [{ issueMessage: 'Missing field "review"', severity: "WARNING" }],
                  },
                  { name: "Boot", issues: [{ issueMessage: "Invalid price", severity: "ERROR" }] },
                ],
              },
              { richResultType: "Breadcrumbs", items: [{ name: "b" }] },
            ],
          },
        },
      ),
      "https://www.example.com/a",
    );
    expect(s.crawled_as).toBeUndefined();
    expect(s.canonical_mismatch).toBe(false);
    expect(s.rich_results).toEqual({
      verdict: "PARTIAL",
      types: [
        { type: "Product snippets", items: 2, errors: 1, warnings: 1 },
        { type: "Breadcrumbs", items: 1, errors: 0, warnings: 0 },
      ],
      issues: ['warning: Missing field "review"', "error: Invalid price"],
    });
  });
});

const neutral = () => jsonResponse(inspection({ verdict: "NEUTRAL" }));

describe("gsc_inspect_url", () => {
  it("posts the URL and the resolved property, and stamps both on the answer", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [on("POST", INSPECT, (c) => (sent.push(c), jsonResponse(inspection())))],
    });
    const res = await h.call("gsc_inspect_url", {
      site: "https://www.example.com",
      url: "https://www.example.com/a",
      language_code: "fr",
    });
    expect(res.isToolError).toBe(false);
    expect(sent[0]?.body).toEqual({
      inspectionUrl: "https://www.example.com/a",
      siteUrl: "https://www.example.com/",
      languageCode: "fr",
    });
    expect(res.site).toBe("https://www.example.com/");
    expect((res.inspection as Record<string, unknown>).verdict).toBe("PASS");
  });

  it("refuses a URL outside the property without spending quota", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_inspect_url", {
      site: "https://www.example.com/",
      url: "http://www.example.com/a",
    });
    expect(res.isToolError).toBe(true);
    expect(String(res.remedy)).toContain("scheme");
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("states its daily quota", async () => {
    const tool = await (await connect(CLIENT_ENV)).tool("gsc_inspect_url");
    expect(tool?.description).toContain("2,000");
  });

  // An agent once hunted for a request-indexing tool, then clicked the button in Safari.
  it("says no tool can request indexing", async () => {
    const h = await connect(CLIENT_ENV);
    for (const name of ["gsc_inspect_url", "gsc_inspect_urls"]) {
      expect((await h.tool(name))?.description).toMatch(/cannot request indexing/i);
    }
  });

  it("adds no request_indexing hint to an indexed (PASS) page", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [on("POST", INSPECT, () => jsonResponse(inspection()))],
    });
    const res = await h.call("gsc_inspect_url", {
      site: "sc-domain:example.com",
      url: "https://www.example.com/a",
    });
    expect(res.request_indexing).toBeUndefined();
  });

  it("names the button and the sitemap route on a page that is not indexed", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, () =>
          jsonResponse(
            inspection({ verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed" }),
          ),
        ),
      ],
    });
    const res = await h.call("gsc_inspect_url", {
      site: "sc-domain:example.com",
      url: "https://www.example.com/new",
    });
    expect(res.isToolError).toBe(false);
    const hint = res.request_indexing as { note: string; fix_first?: string };
    expect(hint.note).toContain("No API can request indexing");
    expect(hint.note).toContain("inspection_link");
    expect(hint.fix_first).toBeUndefined();
    expect((res.inspection as Record<string, unknown>).inspection_link).toContain(
      "search.google.com/search-console/inspect",
    );
  });

  // Review 2026-11-18: a read-only install has no gsc_submit_sitemap to call.
  it("words the sitemap route for the install: the user without writes, the tool with them", async () => {
    const args = { site: "sc-domain:example.com", url: "https://www.example.com/new" };
    const readOnly = await connect(CLIENT_ENV, { routes: [on("POST", INSPECT, neutral)] });
    const ro = (await readOnly.call("gsc_inspect_url", args)).request_indexing as { note: string };
    expect(ro.note).toContain("ask the user");
    expect(ro.note).toContain("GSC_ALLOW_WRITES");
    expect((await readOnly.tool("gsc_inspect_url"))?.description).toContain("GSC_ALLOW_WRITES");

    const writes = await connect(WRITE_ENV, { routes: [on("POST", INSPECT, neutral)] });
    const rw = (await writes.call("gsc_inspect_url", args)).request_indexing as { note: string };
    expect(rw.note).toContain("with gsc_submit_sitemap");
    expect(rw.note).not.toContain("ask the user");
  });

  it("gives the hint to a result with no verdict (VERDICT_UNSPECIFIED is dropped)", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, () =>
          jsonResponse(inspection({ verdict: "VERDICT_UNSPECIFIED", coverageState: undefined })),
        ),
      ],
    });
    const res = await h.call("gsc_inspect_url", {
      site: "sc-domain:example.com",
      url: "https://www.example.com/unknown",
    });
    expect((res.inspection as Record<string, unknown>).verdict).toBeUndefined();
    expect(res.request_indexing).toBeDefined();
  });

  it("says what to fix first when the last crawl saw a noindex", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, () =>
          jsonResponse(inspection({ verdict: "NEUTRAL", indexingState: "BLOCKED_BY_META_TAG" })),
        ),
      ],
    });
    const res = await h.call("gsc_inspect_url", {
      site: "sc-domain:example.com",
      url: "https://www.example.com/a",
    });
    const hint = res.request_indexing as { fix_first?: string };
    expect(hint.fix_first).toContain("BLOCKED_BY_META_TAG");
    expect(hint.fix_first).toContain("already fixed");
  });
});

describe("indexingBlocker", () => {
  it.each([
    [{ indexing_state: "BLOCKED_BY_ROBOTS_TXT" }, "BLOCKED_BY_ROBOTS_TXT"],
    [{ indexing_state: "BLOCKED_BY_HTTP_HEADER" }, "noindex"],
    [{ robots_txt_state: "DISALLOWED" }, "robots.txt"],
    [{ page_fetch_state: "NOT_FOUND" }, "NOT_FOUND"],
    [{ canonical_mismatch: true }, "canonical"],
    [{ canonical_note: "No canonical declared; ..." }, "canonical"],
  ])("names %j", (r, expected) => {
    expect(indexingBlocker(r)).toContain(expected);
  });

  it("finds nothing on a page Google may simply not have reached yet", () => {
    expect(
      indexingBlocker({
        indexing_state: "INDEXING_ALLOWED",
        robots_txt_state: "ALLOWED",
        page_fetch_state: "SUCCESSFUL",
        canonical_mismatch: false,
      }),
    ).toBeUndefined();
    expect(indexingBlocker({})).toBeUndefined();
  });
});

describe("gsc_inspect_urls", () => {
  it("returns per-URL results and errors, in order, and counts the quota", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, (c) => {
          const url = (c.body as { inspectionUrl: string }).inspectionUrl;
          if (url.endsWith("/broken")) return googleError(400, "invalidArgument", "bad url");
          return jsonResponse(
            inspection(
              url.endsWith("/dup") ? { googleCanonical: "https://www.example.com/a" } : {},
            ),
          );
        }),
      ],
    });
    const res = await h.call("gsc_inspect_urls", {
      site: "sc-domain:example.com",
      urls: [
        "https://www.example.com/a",
        "https://www.example.com/broken",
        "https://elsewhere.org/x",
        "https://www.example.com/dup",
        "https://www.example.com/a",
      ],
    });
    expect(res.isToolError).toBe(false);
    const results = res.results as Record<string, unknown>[];
    expect(results.map((r) => r.url)).toEqual([
      "https://www.example.com/a",
      "https://www.example.com/broken",
      "https://elsewhere.org/x",
      "https://www.example.com/dup",
    ]);
    expect(results[0]?.verdict).toBe("PASS");
    expect(results[1]).toMatchObject({ status: 400, reason: "invalidArgument" });
    expect(String(results[2]?.error)).toContain("no quota spent");
    expect(results[3]?.canonical_mismatch).toBe(false);
    expect(res.quota_used).toBe(3);
    expect(res.summary).toEqual({ pass: 2, error: 2, canonical_mismatches: 0 });
    expect(res.request_indexing).toBeUndefined();
  });

  it("lists the inspected URLs that are not PASS once, with one note for the batch", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, (c) => {
          const url = (c.body as { inspectionUrl: string }).inspectionUrl;
          if (url.endsWith("/broken")) return googleError(400, "invalidArgument", "bad url");
          return jsonResponse(
            inspection(
              url.endsWith("/a")
                ? {}
                : url.endsWith("/b")
                  ? { verdict: "FAIL" }
                  : url.endsWith("/gone")
                    ? { verdict: "FAIL", pageFetchState: "NOT_FOUND" }
                    : { verdict: "NEUTRAL" },
            ),
          );
        }),
      ],
    });
    const res = await h.call("gsc_inspect_urls", {
      site: "sc-domain:example.com",
      urls: [
        "https://www.example.com/a",
        "https://www.example.com/b",
        "https://www.example.com/c",
        "https://www.example.com/gone",
        "https://www.example.com/broken",
        "https://elsewhere.org/x",
      ],
    });
    const hint = res.request_indexing as {
      note: string;
      urls: string[];
      fix_first?: { url: string; reason: string }[];
      fix_first_rule?: string;
    };
    // Errors, out-of-property and skipped results say nothing about the page itself.
    expect(hint.urls).toEqual(["https://www.example.com/b", "https://www.example.com/c"]);
    expect(hint.fix_first).toEqual([
      { url: "https://www.example.com/gone", reason: expect.stringContaining("NOT_FOUND") },
    ]);
    expect(hint.fix_first_rule).toContain("already fixed");
    expect(hint.note).toContain("No API can request indexing");
    const results = res.results as Record<string, unknown>[];
    expect(results.some((r) => "request_indexing" in r)).toBe(false);
  });

  it("stops spending calls after a quota error", async () => {
    let inspected = 0;
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, () => {
          inspected += 1;
          return googleError(429, "RATE_LIMIT_EXCEEDED", "Quota exceeded");
        }),
      ],
    });
    const urls = Array.from({ length: 10 }, (_, i) => `https://www.example.com/p${i}`);
    const res = await h.call("gsc_inspect_urls", { site: "https://www.example.com/", urls });
    const results = res.results as Record<string, unknown>[];
    // The first wave (concurrency 3) is in flight, each retried; nothing after it starts.
    // A 429 is refused before any inspection happens, so it spends nothing.
    expect(res.quota_used).toBe(0);
    expect(results.filter((r) => r.skipped === true)).toHaveLength(7);
    expect(String(results[0]?.remedy)).toContain("2,000");
    expect(inspected).toBe(3 * 4); // 1 try + 3 retries each
  });

  it("refuses more than 20 URLs at the schema layer", async () => {
    const urls = Array.from({ length: 21 }, (_, i) => `https://www.example.com/p${i}`);
    const res = await (
      await connect(CLIENT_ENV)
    ).call("gsc_inspect_urls", {
      site: "example.com",
      urls,
    });
    expect(res.isToolError).toBe(true);
  });

  it("stops at once when the login is dead, spending nothing (review 2026-11-18)", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [on("POST", INSPECT, () => jsonResponse(inspection()))],
      tokenProvider: {
        getToken: async () => {
          throw new SignInRequiredError("invalid_grant");
        },
        invalidate: () => {},
        refreshable: false,
        describe: () => ({ signedIn: true, scopes: [], obtainedAt: 0 }),
      },
    });
    // sites.list needs the token too, so the call fails before any inspection.
    const res = await h.call("gsc_inspect_urls", {
      site: "sc-domain:example.com",
      urls: ["https://www.example.com/a", "https://www.example.com/b"],
    });
    expect(res.isToolError).toBe(true);
    expect(String(res.remedy)).toContain("gsc_auth_login");
    expect(h.calls).toHaveLength(0);
  });

  it("skips the rest after a sign-in failure mid-batch and reports no quota spent", async () => {
    let tokens = 0;
    const h = await connect(CLIENT_ENV, {
      routes: [on("POST", INSPECT, () => jsonResponse(inspection()))],
      tokenProvider: {
        // The first token serves sites.list; every later one fails, as after a revocation.
        getToken: async () => {
          tokens += 1;
          if (tokens > 1) throw new SignInRequiredError("invalid_grant");
          return "t";
        },
        invalidate: () => {},
        refreshable: false,
        describe: () => ({ signedIn: true, scopes: [], obtainedAt: 0 }),
      },
    });
    const urls = Array.from({ length: 8 }, (_, i) => `https://www.example.com/p${i}`);
    const res = await h.call("gsc_inspect_urls", { site: "sc-domain:example.com", urls });
    const results = res.results as Record<string, unknown>[];
    expect(res.quota_used).toBe(0);
    expect(results.filter((r) => r.skipped === true).length).toBe(8 - 3);
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("buckets a result with no verdict as unknown, not error", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", INSPECT, () => jsonResponse(inspection({ verdict: "VERDICT_UNSPECIFIED" }))),
      ],
    });
    const res = await h.call("gsc_inspect_urls", {
      site: "sc-domain:example.com",
      urls: ["https://www.example.com/a"],
    });
    expect(res.summary).toEqual({ unknown: 1, canonical_mismatches: 0 });
    expect(res.quota_used).toBe(1);
  });
});
